/**
 * structure.ts —— 分子三维结构解析器（四级语义化组装），纯 TS 零依赖。
 *
 * docs/28 的落地实现：把 `.res/.ins` 的离散坐标"渲染"成 AI 可读的语义化三维结构。
 * 四级：Atom(点) → Bond(线) → Fragment(环/官能团/配位) → Complex(金属节点/骨架)。
 * 复用已实现的几何置信引擎：CSoM/CShM（shape-classify）+ Cremer-Pople（pucker）+
 * 内坐标（fragment-metric），输出 StructureSemantics（结构化 JSON + summary + 按需 query）。
 *
 * 哲学（docs/28 GR3D）：不喂坐标数组，而是按 ID 索引的语义引用 + 连续置信度。
 */

import { parseIns, type Cell } from './ins.ts'
import { buildLattice, fracToCart, nearestNeighbors, isSpecialPosition, cellVolume, cartDist } from './geometry.ts'
import { classifyCoordination, classifyRing, classifyCarboxyl, type CoordinationMatch, type RingMatch, type FragmentMatch } from './shape-classify.ts'
import { calcRingPucker, type PuckerResult } from './pucker.ts'
import { CARBOXYL, internalConfidence, type IdealInternal } from './fragment-metric.ts'
import type { CartCoord, FracCoord } from './geometry.ts'
import { analyzeFocus, renderFocusSummary, focusCoordinateList, type FocusEnvironment, type FocusNeighbor, type FocusCoordRow } from './sym-environment.ts'
import { extendBonded, recognizeRingFragment, renderExtendSummary, type BondedFragment, type FragmentRecognition, type Bond } from './extend.ts'
import { assessFocusReliability, assessExtendReliability, type FocusReliability, type ExtendReliability } from './reliability.ts'
import { matchChemicalTemplate, type ChemicalTemplate } from './template-library.ts'
import { identifySubstituents, type SubAtom, type SubBond, type Substituent } from './substituent.ts'
import { renderPanel, suggestEntry, createEmptyLedger, finalizeCoverage, upsertEntry, type AnnotationLedger, type AnnotationEntry, type StatusEvidence, type PanelTotals } from './annotation.ts'
import { structureOverview, type PeriodicityOverview } from './periodicity.ts'
import { covalentRadius, isMetal as isMetalElement } from './elements.ts'

// ---------------------------------------------------------------------------
// 输出类型（docs/28 §3.2）
// ---------------------------------------------------------------------------

export interface StructureSemantics {
  summary: string
  cell: { a: number; b: number; c: number; alpha: number; beta: number; gamma: number; volume: number }
  spaceGroup: string
  /** docs/49 §6.3：周期性全局数据块（HM 空间群/对称操作/每胞成分/不对称单元标注）。 */
  overview: PeriodicityOverview
  atoms: AtomNode[]
  bonds: BondNode[]
  fragments: FragmentNode[]
  complexes: ComplexNode[]
  anomalies: Anomaly[]
  focusHints: string[]
}

export interface AtomNode {
  id: string
  element: string
  /** 分数坐标 */
  frac: { x: number; y: number; z: number }
  /** 直角坐标（Å） */
  cart: { x: number; y: number; z: number }
  sof: number
  uiso: number
  adp: 'aniso' | 'iso'
  /** 特殊位置标号（0=一般位置；否则对称性占率） */
  specialPos: boolean
  part: number
  isQpeak: boolean
}

export interface BondNode {
  a: string   // 原子 id
  b: string
  dist: number
  op: string  // 对称操作（如 "identity" / "1+x,y,z"）
}

export interface FragmentNode {
  fragId: string
  kind: 'ring' | 'carboxyl' | 'fragment'
  type: string       // chair/boat/planar/carboxyl/...
  atoms: string[]
  confidence: number
  /** 环：Cremer-Pople 折叠坐标 */
  pucker?: PuckerResult
  /** 官能团：内坐标偏差 */
  internal?: { bondDev: number; angleDev: number; planeDev: number }
}

export interface ComplexNode {
  complexId: string
  kind: 'coordination' | 'cluster'
  center: string    // 中心原子 id
  ligands: string[]  // 配体原子 id
  /** 配位对称性（CSoM，docs/30） */
  coordination?: CoordinationMatch
  confidence: number
  /** 匹配到的多金属簇模板（docs/37：如 "metal-cluster/Zr6"）——识别"这个多金属片段更像 Zr6 簇" */
  clusterTemplate?: { id: string; name: string; cshm: number; confidence: number }
}

export interface Anomaly {
  kind: 'bond' | 'coordination'
  label: string
  detail: string
  severity: 'suspicious' | 'severe'
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

interface AtomCtx extends CartCoord {
  name: string
  element: string
}

/** 从 .res/.ins 文本构建 StructureSemantics（四级组装）。 */
export function analyzeStructure(resText: string): StructureSemantics {
  const { model } = parseIns(resText)
  const cell = model.cell
  if (!cell) throw new Error('structure: no CELL in input')

  const lat = buildLattice(cell)
  const atoms = model.atoms
  const nonQ = atoms.filter((a) => !a.isQpeak)

  // ---- Atom 层 ----
  const atomIds = new Map<string, string>()  // name → 规范 id（去重）
  const used = new Set<string>()
  const atomNodes: AtomNode[] = []
  const ctxs: AtomCtx[] = []   // 存分数坐标（nearestNeighbors 需 frac，内部会 fracToCart）
  const carts = new Map<string, CartCoord>()  // id → 直角坐标
  for (const a of atoms) {
    let id = a.name
    if (used.has(id)) id = `${id}_${atomNodes.length}`
    used.add(id)
    atomIds.set(a.name, id)
    const cart = fracToCart({ x: a.x, y: a.y, z: a.z }, lat)
    carts.set(id, cart)
    atomNodes.push({
      id, element: a.element, frac: { x: a.x, y: a.y, z: a.z }, cart,
      sof: a.sof, uiso: a.uiso, adp: a.uAniso ? 'aniso' : 'iso',
      specialPos: isSpecialPosition({ x: a.x, y: a.y, z: a.z }),
      part: a.part, isQpeak: a.isQpeak,
    })
    if (!a.isQpeak) ctxs.push({ name: id, element: a.element, x: a.x, y: a.y, z: a.z })
  }

  // ---- Bond 层（nearestNeighbors PBC，用分数坐标）----
  const bonds: BondNode[] = []
  const coordByAtom = new Map<string, string[]>()  // 中心 id → 配体 id（供 Complex 层）
  const named: { name: string; element: string; x: number; y: number; z: number }[] = ctxs.map((c) => ({ name: c.name, element: c.element, x: c.x, y: c.y, z: c.z }))
  const elemById = new Map(named.map((n) => [n.name, n.element]))
  const seenBond = new Set<string>()
  for (const c of ctxs) {
    // 搜索半径按元素给足（非金属 2.7Å 覆盖 C-I 2.61/S-S 2.51），真正的成键判定走 bondLimit
    const cutoff = isMetal(c.element) ? 3.0 : 2.7
    const nb = nearestNeighbors({ name: c.name, element: c.element, x: c.x, y: c.y, z: c.z }, named, cell, { maxCount: 10, cutoff })
    // 过滤无序拆分伪键：两个非同一物理位点的原子距离 < 0.4Å 不可能为真键（如 Cu-BTB 的
    // CU1A-CU1B 相距 0.009Å，是同一 Cu 被 PART 无序拆分成两个位点）。这类伪键会污染
    // 键长异常/配位/金属成簇，必须剔除。
    const ligIds = nb.filter((n) => n.dist >= 0.4 && n.dist <= bondLimit(c.element, elemById.get(n.atom) ?? '')).map((n) => n.atom)
    coordByAtom.set(c.name, ligIds)
    for (const n of nb) {
      if (n.dist < 0.4) continue
      if (n.dist > bondLimit(c.element, elemById.get(n.atom) ?? '')) continue
      const key = `${c.name}|${n.atom}`
      const rkey = `${n.atom}|${c.name}`
      if (seenBond.has(key) || seenBond.has(rkey)) continue
      seenBond.add(key)
      bonds.push({ a: c.name, b: n.atom, dist: n.dist, op: n.op })
    }
  }

  // ---- Fragment 层（环路 + 官能团）----
  const fragments: FragmentNode[] = []
  const fragId = (k: string) => `${k}-${fragments.length + 1}`
  // 环检测：找闭合环（对称性环拓扑检测用 pucker）
  const ringCandidates = findRings(bonds, atomNodes)
  for (const ring of ringCandidates) {
    const pts = ring.map((id) => toCart(atomNodes, id))
    const pucker = calcRingPucker(pts)
    fragments.push({ fragId: fragId('ring'), kind: 'ring', type: pucker.conformation, atoms: ring, confidence: pucker.confidence, pucker })
  }
  // 官能团检测：羧基（C 与 >=2 个 O 成键 → classifyCarboxyl）
  for (const carb of findCarboxyls(bonds, atomNodes)) {
    const r = classifyCarboxyl(carb.c, carb.o1, carb.o2)
    if (r.confidence > 0.4) {
      fragments.push({ fragId: fragId('carboxyl'), kind: 'carboxyl', type: 'carboxyl', atoms: [carb.cid, carb.o1id, carb.o2id], confidence: r.confidence, internal: { bondDev: r.bondDev, angleDev: r.angleDev, planeDev: r.planeDev } })
    }
  }
  // 悬垂官能团/取代基识别（docs/34 §1.4 + §3.2，substituent.ts）：甲基/氨基/硝基/羟基/巯基/卤素/腈/羧基。
  // 把识别的端基加入 Fragment 层，使 LLM 看到"苯环 6 元 + 悬垂 -NH2"而非只有环。
  for (const sub of identifySubstituents(
    atomNodes.filter((a) => !a.isQpeak).map((a) => ({ id: a.id, element: a.element, cart: a.cart, isQpeak: a.isQpeak })),
    bonds.map((b) => ({ a: b.a, b: b.b, dist: b.dist, aromatic: b.a !== b.b && isAromaticBond(b, atomNodes) })),
  )) {
    if (sub.confidence < 0.4) continue   // 低置信度不作为 fragment
    fragments.push({ fragId: fragId('substituent'), kind: 'fragment', type: sub.kind, atoms: sub.atomIds, confidence: sub.confidence })
  }

  // ---- Complex 层（金属-金属成簇 + 配位）。桨轮簇/多核簇：金属-金属距离<3Å 聚成一簇，配体=簇内金属配体合集。----
  const complexes: ComplexNode[] = []
  const metals = atomNodes.filter((a) => isMetal(a.element) && !a.isQpeak)
  // 无序归并：把几乎重合的 PART 拆分位点（Cu-BTB CU1A/CU1B 相距 0.009Å）并成单个物理位点，
  // 否则并查集把 4 个拆分标签聚成假"4-Cu 簇"，且分裂真实 Cu-Cu 轴上被拆分的两个 Cu。
  const mergedMetals = mergeMetalSites(metals, carts)
  // 并查集把金属按 Cu-Cu <3Å 聚成簇（用归并后的位点，避免拆分位点被当作独立金属）
  const clusters = metalClusters(mergedMetals, carts)
  for (const cluster of clusters) {
    const centerIds = cluster.map((m) => m.id)
    // 配体 = 簇内所有归并金属位点的第一配位球（去重，排除簇内金属）。
    // 用「与任一簇内金属距离 < 2.6Å 的非金属原子」作为配体（金属-配体键截断，剔除骨架 C/H 噪声）。
    const allLig = new Map<string, { id: string; dist: number }>()
    for (const cid of centerIds) {
      const cc = carts.get(cid)
      if (!cc) continue
      for (const id of (coordByAtom.get(cid) ?? [])) {
        if (centerIds.includes(id)) continue
        const lc = carts.get(id)
        if (!lc) continue
        const d = cartDist(cc, lc)
        if (d > 2.6) continue
        if (!allLig.has(id) || d < allLig.get(id)!.dist) allLig.set(id, { id, dist: d })
      }
    }
    const ligIds = [...allLig.values()].sort((a, b) => a.dist - b.dist).map((l) => l.id).slice(0, 8)
    if (ligIds.length < 2) continue
    const ligandCarts = ligIds.map((id) => carts.get(id)!).filter((c) => c)
    // 修复 docs/40 §2.2：仅**单核**（cluster.length===1）才用该金属为配位中心算 CSoM 配位对称性；
    // 多核簇（如 Cu₂）用"簇几何中点"当配位中心语义牵强，coordination 置 undefined，只保留簇信息。
    const clusterCenter = averageCart(centerIds.map((id) => carts.get(id)!).filter((c) => c))
    const cm = cluster.length === 1 ? classifyCoordination(clusterCenter, ligandCarts) : undefined
    // 多金属簇完整识别（docs/37 §6 后续）：≥4 个金属时，用簇金属坐标 + 元素匹配金属簇模板
    // （Zr6/Ce12/Zr8），识别"这个多金属片段更像哪个 SBU 簇"。
    const clusterTemplate = identifyMetalCluster(cluster, carts)
    complexes.push({
      complexId: `complex-${complexes.length + 1}`,
      kind: cluster.length > 1 ? 'cluster' : 'coordination',
      center: centerIds.join('+'),
      ligands: ligIds,
      coordination: cm,
      // 置信度：单核取配位对称性 cm.confidence；多核取 clusterTemplate.confidence（簇匹配置信），
      // 避免因 coordination 置 undefined 而让整个 complex 的 confidence 退化为 0。
      confidence: cluster.length === 1 ? (cm?.confidence ?? 0) : (clusterTemplate?.confidence ?? 0),
      ...(clusterTemplate ? { clusterTemplate } : {}),
    })
  }
  // 补充：**聚不出簇但几何上像多金属 SBU 的同元素金属组**（如 Zr6：Zr-Zr ~3.3Å > 3Å 阈值，
  // `metalClusters` 聚不出，但坐标形状可能是八面体 Zr6）。按元素分组后，用模板匹配识别。
  for (const tpl of findMetalGroupTemplates(mergedMetals, carts)) {
    // 去重检查：cluster 的 center 是 "A+B+C" 复合 id；既可能是已有 complex.center 的
    // 整体/前缀，也可能被其它 complex 的 center 包含（此前只单向 includes，检查恒漏——审核 §4.6#17）
    const already = complexes.some((c) => c.center === tpl.center ||
      tpl.center.includes(c.center) || c.center.includes(tpl.center))
    if (already) continue
    complexes.push({
      complexId: `complex-${complexes.length + 1}`,
      kind: 'cluster',
      center: tpl.center,
      ligands: tpl.ligands,
      coordination: tpl.coordination,
      confidence: tpl.confidence,
      clusterTemplate: tpl.clusterTemplate,
    })
  }

  // ---- 键异常（对照理想键长，软判据）----
  const anomalies: Anomaly[] = bondAnomalies(bonds, atomNodes)

  // ---- focusHints ----
  const focusHints = buildFocusHints(fragments, complexes, anomalies)

  // ---- 周期性全局数据块（docs/49 §6.3）：HM 空间群识别等，一次计算随语义对象携带 ----
  const overview = structureOverview(resText)

  const sem: StructureSemantics = {
    summary: '',  // renderSummary 后填
    cell: { a: cell.a, b: cell.b, c: cell.c, alpha: cell.alpha, beta: cell.beta, gamma: cell.gamma, volume: cellVolume(cell) },
    spaceGroup: model.spaceGroup,
    overview,
    atoms: atomNodes,
    bonds,
    fragments,
    complexes,
    anomalies,
    focusHints,
  }
  sem.summary = renderSummary(sem)
  return sem
}

/** 金属-金属成簇（并查集）：金属两两距离 <3Å 视为同一簇（双核/多核金属簇，如桨轮 Cu-Cu）。
 * 输入应为已无序归并的位点（见 mergeMetalSites），避免拆分位点被当作独立金属。 */
function metalClusters(metals: AtomNode[], carts: Map<string, CartCoord>): AtomNode[][] {
  const parent = new Map<string, string>()
  // 可证明终止的并查集：find 沿父链到根（根 self-parent），带路径压缩；不写回 undefined（防死循环）。
  const find = (x: string): string => {
    let r = x
    // 先初始化自身为根（首次访问），并沿链到真正的根
    if (!parent.has(x)) parent.set(x, x)
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!
    // 路径压缩：把沿路径节点全部指向根 r（只写已存在的父，不写 undefined）
    let cur = x
    while (parent.has(cur) && parent.get(cur) !== cur) {
      const nxt = parent.get(cur)!
      if (parent.has(nxt)) parent.set(cur, r)
      cur = nxt
    }
    return r
  }
  const union = (a: string, b: string) => {
    const ra = find(a), rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  for (let i = 0; i < metals.length; i++) {
    for (let j = i + 1; j < metals.length; j++) {
      const ca = carts.get(metals[i].id), cb = carts.get(metals[j].id)
      if (!ca || !cb) continue
      if (cartDist(ca, cb) < 3.0) union(metals[i].id, metals[j].id)
    }
  }
  // 按根分组
  const groups = new Map<string, AtomNode[]>()
  for (const m of metals) {
    const r = find(m.id)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r)!.push(m)
  }
  return [...groups.values()]
}

/** 无序归并（金属位点）：把几乎重合的 PART 拆分位点合并为单个物理位点。
 * 如 Cu-BTB 中 CU1A/CU1B 相距 0.009Å（同一 Cu 被无序拆成两个 PART），CU2A/CU2B 相距 0.033Å。
 * 归并规则：同元素 + 分数坐标最大分差 < maxFrac(默认 0.02) → 同一物理位点，只保留占率最高者。
 * 若不归并，4 个拆分标签会聚成假"4-Cu 簇"（桨轮实为 Cu2），且 Cu-Cu 轴上每个 Cu 被一分为二。
 * @param metals 金属原子节点（需 cart 坐标供判断）
 * @param carts id → 直角坐标
 */
function mergeMetalSites(metals: AtomNode[], carts: Map<string, CartCoord>, maxFrac = 0.02): AtomNode[] {
  const out: AtomNode[] = []
  const consumed = new Set<string>()
  for (const m of metals) {
    if (consumed.has(m.id)) continue
    const cm = carts.get(m.id)
    if (!cm) { out.push(m); consumed.add(m.id); continue }
    let rep = m
    for (const o of metals) {
      if (consumed.has(o.id) || o.id === m.id) continue
      const co = carts.get(o.id)
      if (!co || o.element !== m.element) continue
      // 分数坐标最大分差 < maxFrac → 同一位点（PBC 环面距离：0.992/0.008 跨界同一原子）
      const df = Math.max(fracDistPBC(o.frac.x, m.frac.x), fracDistPBC(o.frac.y, m.frac.y), fracDistPBC(o.frac.z, m.frac.z))
      if (df > maxFrac) continue
      consumed.add(o.id)
      if (o.sof > rep.sof) rep = o
    }
    consumed.add(m.id)
    out.push(rep)
  }
  return out
}

/** 多点的几何平均坐标。 */
function averageCart(pts: CartCoord[]): CartCoord {
  if (!pts.length) return { x: 0, y: 0, z: 0 }
  const N = pts.length
  let x = 0, y = 0, z = 0
  for (const p of pts) { x += p.x / N; y += p.y / N; z += p.z / N }
  return { x, y, z }
}

/** 对**已聚出的多金属簇**（≥4 个同元素金属）做多金属簇模板匹配（docs/37 §6 后续）。
 * 输入：簇内金属 `AtomNode[]`（含 `.element`）。返回匹配到的模板；不匹配或不足则 undefined。
 * 仅对同元素金属簇（Zr6/Ce12/Zr8 都是同元素）做匹配——混合金属簇此时不匹配。 */
function identifyMetalCluster(cluster: AtomNode[], carts: Map<string, CartCoord>): { id: string; name: string; cshm: number; confidence: number } | undefined {
  if (cluster.length < 4) return undefined
  const coords = cluster.map((m) => carts.get(m.id)!).filter((c) => c)
  if (coords.length !== cluster.length) return undefined
  // 全同元素才匹配同元素模板（Zr6/Ce12/Zr8）
  const elem = cluster[0].element
  if (!cluster.every((m) => m.element === elem)) return undefined
  const elements = cluster.map(() => elem)
  const m = matchChemicalTemplate(elements, coords, 'metal-cluster')
  if (!m) return undefined
  return { id: m.template.id, name: m.template.name, cshm: m.cshm, confidence: m.confidence }
}

/** 按同元素金属分组，找几何上匹配多金属簇模板的 SBU 组（覆盖 Zr6 等聚不出的场景）。
 * @returns 每个匹配的 { center, ligands, coordination, confidence, clusterTemplate } 列表 */
function findMetalGroupTemplates(metals: AtomNode[], carts: Map<string, CartCoord>): { center: string; ligands: string[]; coordination: CoordinationMatch | undefined; confidence: number; clusterTemplate: { id: string; name: string; cshm: number; confidence: number } }[] {
  // 按元素分组
  const byElem = new Map<string, AtomNode[]>()
  for (const m of metals) {
    if (!byElem.has(m.element)) byElem.set(m.element, [])
    byElem.get(m.element)!.push(m)
  }
  const out: { center: string; ligands: string[]; coordination: CoordinationMatch | undefined; confidence: number; clusterTemplate: { id: string; name: string; cshm: number; confidence: number } }[] = []
  for (const [elem, group] of byElem) {
    if (group.length < 4) continue
    const coords = group.map((m) => carts.get(m.id)!).filter((c) => c)
    if (coords.length !== group.length) continue
    const elements = group.map(() => elem)
    const m = matchChemicalTemplate(elements, coords, 'metal-cluster')
    if (!m || m.cshm > m.template.threshold) continue
    const center = group.map((g) => g.id).join('+')
    // 修复 docs/40 §2.2：多核金属簇不产出 coordination(CSoM 配位对称性)。原代码用
    // classifyCoordination(clusterCenter, []) 传**空配体**，会得到一个 CN=0/C2 的无意义配位对象
    // 污染 Complex 层；且 clusterCenter 是多核中点，本就不是配位中心。金属簇只报 clusterTemplate。
    out.push({ center, ligands: [], coordination: undefined, confidence: m.confidence, clusterTemplate: { id: m.template.id, name: m.template.name, cshm: m.cshm, confidence: m.confidence } })
  }
  return out
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function toCart(atomNodes: AtomNode[], id: string): CartCoord {
  const a = atomNodes.find((x) => x.id === id)!
  return a.cart
}

function isMetal(element: string): boolean {
  // 统一走 elements.ts 的 118 元素金属全集（原窄白名单缺稀土/Pd/Hf 等，Ce12 模板永不可达）
  return isMetalElement(element)
}

/** 成键距离上限：金属相关对沿用 3.0Å 配位半径；非金属对按共价半径和 + 0.45（3Dmol 阈值）。
 * 固定 1.9Å 会系统性漏掉 C-Br(1.94)/C-I(2.14)/S-S(2.05) 等真实键。 */
function bondLimit(ea: string, eb: string): number {
  if (isMetal(ea) || isMetal(eb)) return 3.0
  return covalentRadius(ea) + covalentRadius(eb) + 0.45
}

/** 简化环检测：对每个带 >=6 配体的原子找六元环；更大环未做（需图遍历，独立后续）。 */
function findRings(bonds: BondNode[], atoms: AtomNode[]): string[][] {
  // 建邻接表
  const adj = new Map<string, string[]>()
  for (const b of bonds) {
    if (!adj.has(b.a)) adj.set(b.a, [])
    if (!adj.has(b.b)) adj.set(b.b, [])
    adj.get(b.a)!.push(b.b)
    adj.get(b.b)!.push(b.a)
  }
  // 找简单六元环（DFS，含长度检查；用 id 字典序避免重复）
  const rings: string[][] = []
  const nodes = [...adj.keys()].sort()
  const seen = new Set<string>()
  for (const start of nodes) {
    const path = [start]
    const visit = (cur: string, prev: string) => {
      if (path.length === 6) {
        const first = path[0]
        if ((adj.get(cur) ?? []).includes(first)) {
          const key = [...path].sort().join(',')
          if (!seen.has(key)) { seen.add(key); rings.push([...path]) }
        }
        return
      }
      for (const n of adj.get(cur) ?? []) {
        if (n === prev || n === start) continue
        if (path.includes(n)) continue
        path.push(n)
        visit(n, cur)
        path.pop()
      }
    }
    visit(start, '')
  }
  return rings
}

function bondAnomalies(bonds: BondNode[], atoms: AtomNode[]): Anomaly[] {
  const anomalies: Anomaly[] = []
  // 标准键长表（Å），key 用字母序 [小,大].join('-') 保证与 stdKey 一致。
  // 偏差 >15% 可疑、>25% 严重。
  const std: Record<string, number> = { 'C-C': 1.54, 'C-N': 1.47, 'C-O': 1.43, 'C-S': 1.81, 'C-H': 1.09, 'C-F': 1.35, 'C-Cl': 1.77, 'C-Br': 1.94, 'C-I': 2.14, 'N-O': 1.41, 'N-N': 1.45, 'O-H': 0.97, 'N-H': 1.01, 'O-O': 1.48, 'S-O': 1.43 }
  // 金属-配体键长（金属键常见，也按字母序 key）
  // stdKey 按字母序生成 key（'Co-O'），此处 'O-Co' 写反导致 Co-O 键长异常永不触发（docs/40 §2.2 低）。改为 'Co-O'。
  const allStd: Record<string, number> = { ...std, 'Cu-N': 2.0, 'Cu-O': 1.97, 'N-Zn': 2.05, 'O-Zn': 2.0, 'Fe-O': 1.95, 'Co-O': 2.0, 'N-Ni': 2.0 }
  for (const b of bonds) {
    const ea = atoms.find((a) => a.id === b.a)?.element
    const eb = atoms.find((a) => a.id === b.b)?.element
    const key = stdKey(ea, eb)
    const s = allStd[key]
    if (!s) continue
    const dev = Math.abs(b.dist - s) / s
    if (dev > 0.15) anomalies.push({ kind: 'bond', label: `${b.a}-${b.b}`, detail: `${b.dist.toFixed(2)}Å vs ideal ${s.toFixed(2)}Å (${(dev * 100).toFixed(0)}%)`, severity: dev > 0.25 ? 'severe' : 'suspicious' })
  }
  return anomalies
}

/** 判断是否芳香键：两端均为 C 且键长 1.30-1.52Å（苯环 C-C ~1.39）。用于 substituent 识别。 */
function isAromaticBond(b: BondNode, atoms: AtomNode[]): boolean {
  const ca = atoms.find((x) => x.id === b.a)
  const cb = atoms.find((x) => x.id === b.b)
  if (!ca || !cb) return false
  if (ca.element !== 'C' || cb.element !== 'C') return false
  return b.dist > 1.30 && b.dist < 1.52
}

/** 标准键长 key：两元素按字母序排列（与 allStd 的 key 一致）。 */
function stdKey(a: string | undefined, b: string | undefined): string {
  if (!a || !b) return ''
  return [a, b].sort().join('-')
}

/** 找羧基候选：C 原子与 >=2 个 O 成键（C=O 双键 + C-O 单键）。返回 C 与两个 O 的坐标/id。 */
export function findCarboxyls(bonds: BondNode[], atoms: AtomNode[]): { c: CartCoord; cid: string; o1: CartCoord; o1id: string; o2: CartCoord; o2id: string }[] {
  const res: { c: CartCoord; cid: string; o1: CartCoord; o1id: string; o2: CartCoord; o2id: string }[] = []
  // 邻接：C → O 列表
  const cToO = new Map<string, { oid: string; ocart: CartCoord }[]>()
  for (const b of bonds) {
    const ca = atoms.find((a) => a.id === b.a)
    const cb = atoms.find((a) => a.id === b.b)
    if (!ca || !cb) continue
    if (ca.element === 'C' && cb.element === 'O') { if (!cToO.has(ca.id)) cToO.set(ca.id, []); cToO.get(ca.id)!.push({ oid: cb.id, ocart: cb.cart }) }
    if (cb.element === 'C' && ca.element === 'O') { if (!cToO.has(cb.id)) cToO.set(cb.id, []); cToO.get(cb.id)!.push({ oid: ca.id, ocart: ca.cart }) }
  }
  for (const [cid, os] of cToO) {
    if (os.length < 2) continue
    const c = atoms.find((a) => a.id === cid)!
    // 取两对最不同的 O（双键+单键）
    res.push({ c: c.cart, cid, o1: os[0].ocart, o1id: os[0].oid, o2: os[1].ocart, o2id: os[1].oid })
  }
  return res
}

function buildFocusHints(fragments: FragmentNode[], complexes: ComplexNode[], anomalies: Anomaly[]): string[] {
  const hints: string[] = []
  for (const f of fragments) {
    if (f.kind === 'ring') hints.push(`${f.type} 环（conf=${f.confidence.toFixed(2)}）`)
    else hints.push(`${f.type} 片段（conf=${f.confidence.toFixed(2)}）`)
  }
  for (const c of complexes) {
    if (c.coordination) hints.push(`${c.center} 配位：${c.coordination.bestPointGroup}（conf=${c.confidence.toFixed(2)}）`)
  }
  for (const a of anomalies) {
    if (a.severity === 'severe') hints.push(`异常键 ${a.label}：${a.detail}`)
  }
  return hints
}

// ---------------------------------------------------------------------------
// summary / query
// ---------------------------------------------------------------------------

/** 紧凑文本摘要（喂 LLM 的高信号层，docs/28 §4.1）。 */
/** 从 `StructureSemantics` 构造统计面板总量（喂 renderPanel）。
 * docs/49 §4.2：空间群给 HM 名（识别失败回退 "LATT n" 文件编码原文）；角度随 cell 下发。 */
export function panelTotalsFromSemantics(sem: StructureSemantics): PanelTotals {
  const ov = sem.overview
  return {
    spaceGroup: ov.spaceGroup ? `${ov.spaceGroup.name} (#${ov.spaceGroup.number}, ${ov.spaceGroup.crystalSystem})` : ov.spaceGroupFallback,
    cell: sem.cell,
    atomCount: sem.atoms.filter((a) => !a.isQpeak).length,
    qpeakCount: sem.atoms.filter((a) => a.isQpeak).length,
    bondCount: sem.bonds.length,
  }
}

/**
 * 渲染全局统计面板（docs/47 取代"全局识别"）。保留 `=== Structure:`/`Atoms:` 头（兼容现有测试），
 * 其余改为 `renderPanel`（只报告"采信/疑似/链接/覆盖/无序"，**不再枚举 findRings→calcRingPucker**，
 * 消除 Cu-BTB 把真苯环误报成 boat/chair 的噪声）。
 * @param sem 全局语义对象（只取总量/元素，不用其 fragments 识别结论）
 * @param ledger 标注账本（AI 已拍板的条目）；缺省用空账本（覆盖率为 0，提示 AI 先做焦点分析再标记）
 */
export function renderSummary(sem: StructureSemantics, ledger?: AnnotationLedger): string {
  const totals = panelTotalsFromSemantics(sem)
  const l = ledger ?? finalizeCoverage(createEmptyLedger(), totals.atomCount)
  return renderPanel(l, totals)
}

/**
 * 全局统计面板（docs/47）：解析 .res → 统计面板文本 + 账本。与 `renderSummary` 的区别是
 * 这里**重新解析**并**按需带账本**，供菜单 `structure_panel`/`structure_summary` 直接使用。
 * @param resText .res/.ins 文本
 * @param ledger 标注账本（缺省空）
 */
export function structurePanel(resText: string, ledger?: AnnotationLedger): { summary: string; panel: string; ledger: AnnotationLedger; totals: PanelTotals } {
  const sem = analyzeStructure(resText)
  const totals = panelTotalsFromSemantics(sem)
  const l = ledger ?? finalizeCoverage(createEmptyLedger(), totals.atomCount)
  const summary = renderPanel(l, totals)
  return { summary, panel: summary, ledger: l, totals }
}

/**
 * 从全局语义对象生成一组"建议待拍板"的标注条目（suggestStatus 建议，AI 再用 mark_fragment 拍板）。
 * 只对这些高价值语义做建议：金属簇（complexes）、羧基（fragments kind carboxyl）、悬垂片段。
 * 默认**不**把 `findRings` 枚举的环纳入（正是噪声来源，由焦点层 structureExtend 认出的真实环才标记）。
 */
export function suggestEntriesFromSemantics(sem: StructureSemantics): AnnotationEntry[] {
  const entries: AnnotationEntry[] = []
  // 金属簇/配位（complexes）
  for (const c of sem.complexes) {
    const ev: StatusEvidence = {
      confidence: c.confidence,
      connectivity: c.kind === 'cluster' ? 'bridging' : undefined,
      flags: c.confidence < 0.6 ? ['incomplete-ligand'] : [],
    }
    const label = c.kind === 'cluster'
      ? `metal cluster ${c.center}${c.clusterTemplate ? ` (${c.clusterTemplate.name} conf=${c.clusterTemplate.confidence.toFixed(2)})` : ''}`
      : `metal coordination ${c.center} (CN=${c.ligands.length}, ${c.coordination?.bestPointGroup ?? '?'})`
    entries.push(suggestEntry(`complex:${c.center}`, c.kind === 'cluster' ? 'focus' : 'focus', label, [c.center, ...c.ligands], ev, { confidence: c.confidence }))
  }
  // 羧基/悬垂片段（fragments，仅羧基与取代基，不取 findRings 环）
  for (const f of sem.fragments) {
    if (f.kind === 'ring') continue   // 环由焦点层 structureExtend 认，避免 findRings 噪声
    const ev: StatusEvidence = { confidence: f.confidence, flags: f.confidence < 0.6 ? ['incomplete-ligand'] : [] }
    entries.push(suggestEntry(`frag:${f.fragId}`, 'fragment', `${f.type} (conf=${f.confidence.toFixed(2)})`, f.atoms, ev, { confidence: f.confidence }))
  }
  return entries
}

/**
 * 从全局语义对象生成一个"建议账本"（suggestStatus 建议，AI 拍板前预填）。供菜单在 AI 尚未标记时
 * 展示候选建议，而非默认空白。
 */
export function suggestLedgerFromSemantics(sem: StructureSemantics): AnnotationLedger {
  const totals = panelTotalsFromSemantics(sem)
  const ledger = createEmptyLedger()
  for (const e of suggestEntriesFromSemantics(sem)) upsertEntry(ledger, e)
  return finalizeCoverage(ledger, totals.atomCount)
}

/** 按需明细查询（docs/28 §4.2）。 */
export function structureQuery(sem: StructureSemantics, field: 'atoms' | 'bonds' | 'fragments' | 'complexes' | 'anomalies' | 'summary'): string {
  if (field === 'summary') return sem.summary
  const arr = sem[field]
  if (Array.isArray(arr)) return JSON.stringify(arr, null, 2)
  return 'unknown field'
}

// ---------------------------------------------------------------------------
// 焦点原子分析（docs/32：AI 选原子 → 对称感知局部环境 + Q 峰解释）
// ---------------------------------------------------------------------------

/** 焦点原子分析结果：对称展开的配位球 + 无序归并 + 近邻 Q 峰解释。 */
export interface FocusAnalysis {
  env: FocusEnvironment
  summary: string
  /** 近邻 Q 峰的分类解释（缺失原子/无序组分/溶剂/噪声），供 LLM 语义推理 */
  qpeakHints: QpeakHint[]
  /** 配位对称性（CSoM，若焦点为金属且配体数≥2） */
  coordination?: CoordinationMatch
  /** 抗噪决策阀门（docs/34 §2.3 / docs/35 接入）：可靠性标记 + 面向 AI 的提示，避免被无序/溶剂干扰 */
  reliability: FocusReliability
  /** **初解容错提示**（仅 `mode:'initial'` 有）：Q 峰候选补全 + 错指认切换建议 + 拓扑不确定性。
   *  初解时帮助 AI 判断"哪块连对、哪块需补/可能指认错"，而非给权威化学归属。 */
  initial?: InitialFocusHint
}

/** 初解容错提示结构（docs/34 §3.3 / P1-2）。 */
export interface InitialFocusHint {
  /** 拓扑连通性与不确定点（供 AI 先定连接再定化学） */
  uncertainties: string[]
  /** Q 峰候选补全：几何合理的近 Q 峰 → 待标定配位原子 + 补上后配位球会怎样 */
  candidateFill: QpeakCandidate[]
  /** 错指认切换建议：键长异常 + 内坐标不符 → 该位点更像 X 而非 Y */
  misassignment?: string
}

export interface QpeakCandidate {
  id: string
  dist: number
  element: string   // 推测元素
  /** 若补上该原子，焦点配位球/片段会变成怎样（前瞻） */
  forward: string
}

export interface QpeakHint {
  id: string
  dist: number
  element: string  // 最可能归属的元素（按与焦点的键长近似推断，仅提示）
  interpretation: string
}

/**
 * 焦点原子分析：AI 指定一个原子，解析器围绕它**按空间群充分对称展开**，输出：
 *   - 第一配位球（金属成键 / 非金属配位，分离截断，剔除无序拆分伪键）
 *   - 簇/骨架球（clusterRadius 内所有原子，含对称等效配体 —— 看清完整桨轮/多核金属簇）
 *   - 近邻 Q 峰及其语义解释（缺失原子 / 无序组分 / 溶剂 / 噪声）
 *   - 配位对称性（若焦点为金属）
 * 数据不完整（高对称 MOF 的最小单元截断）由对称展开补全；无序干扰由归并去除。
 * `clusterRadius` 是"结构完整性 vs 解析速度"的权衡档（docs/32 §6）：默认金属 3.5Å 看清完整
 * 桨轮，调大进入骨架/超分子环境，调小回到第一配位球。
 */
export function structureFocus(resText: string, focusName: string, opts: { cutoffM?: number; coordCutoff?: number; clusterRadius?: number; maxCount?: number; mode?: 'initial' | 'refined'; withCoords?: boolean } = {}): FocusAnalysis {
  const env = analyzeFocus(resText, focusName, opts)
  // 配位对称性（CSoM）：焦点为金属且配体≥2 时评估
  let coordination: CoordinationMatch | undefined
  if (isMetal(env.element) && env.neighbors.length >= 2) {
    const lat = buildLattice(env.cell)
    const ligCarts = env.neighbors.map((n) => fracToCart({ x: n.frac.x, y: n.frac.y, z: n.frac.z }, lat))
    coordination = classifyCoordination(env.cart, ligCarts)
  }
  const qpeakHints = interpretQpeaks(env)
  // 抗噪决策阀门：可靠性标记 + 面向 AI 的提示
  const reliability = assessFocusReliability(env)
  // 初解容错模式：mode='initial' 时补 Q 峰候选补全 + 错指认切换建议 + 拓扑不确定性
  const initial = opts.mode === 'initial' ? buildInitialFocusHints(env) : undefined
  return { env, summary: renderFocusSummary(env, { withCoords: opts.withCoords ?? true }), qpeakHints, coordination, reliability, initial }
}

/** 焦点所涉原子/Q峰坐标数组（分列给出直角坐标 Å + 分数坐标），供 LLM 精确复核/作账本证据。
 * 与 `structureFocus` 的 summary 末尾坐标段一致，但作为独立结构化返回，便于程序取用。
 * @returns 坐标行数组（含焦点自身 dist=0，按距离升序去重）。 */
export interface FocusCoordinates {
  focus: string
  element: string
  cell: { a: number; b: number; c: number; alpha: number; beta: number; gamma: number; volume: number }
  spaceGroup: string
  clusterRadius: number
  /** 焦点所涉原子/Q峰坐标（PBC 最近镜像） */
  rows: FocusCoordRow[]
}

/** 只取焦点所涉原子/Q峰的坐标数组列表（不返回其它分析字段，避免重复跑解析）。
 * @param resText .res/.ins 文本
 * @param focusName 焦点原子名
 * @param opts 同 `structureFocus` 的可选参数（clusterRadius/cutoffM/coordCutoff/maxCount） */
export function structureFocusCoordinates(
  resText: string,
  focusName: string,
  opts: { cutoffM?: number; coordCutoff?: number; clusterRadius?: number; maxCount?: number } = {},
): FocusCoordinates {
  const env = analyzeFocus(resText, focusName, opts)
  const rows = focusCoordinateList(env)
  return {
    focus: env.focus, element: env.element,
    cell: { a: env.cell.a, b: env.cell.b, c: env.cell.c, alpha: env.cell.alpha, beta: env.cell.beta, gamma: env.cell.gamma, volume: cellVolume(env.cell) },
    spaceGroup: env.spaceGroup, clusterRadius: env.clusterRadius, rows,
  }
}

/** 初解容错提示（docs/34 §3.3 / P1-2）：Q 峰候选补全 + 错指认切换建议 + 拓扑不确定性。 */
function buildInitialFocusHints(env: FocusEnvironment): InitialFocusHint {
  const uncertainties: string[] = []
  const candidateFill: QpeakCandidate[] = []
  const isMetalEl = isMetal(env.element)
  const coordReach = (isMetalEl ? 2.6 : 1.9) + 0.6

  // 1) 拓扑不确定性：金属 CN 偏低 / 配位球含远端 Q 峰
  if (isMetalEl && env.cn < 4) uncertainties.push(`metal CN=${env.cn} is low for a typical MOF node — coordination sphere may be incomplete`)
  if (env.qpeaks.length > 0) uncertainties.push(`${env.qpeaks.length} unassigned Q-peak(s) near focus — treat as candidate missing atoms, not real sites`)

  // 2) Q 峰候选补全：几何合理的近 Q 峰 → 待标定配位原子 + 补上后配位球会怎样
  for (const q of env.qpeaks.filter((q) => q.dist <= coordReach)) {
    const el = q.dist < 2.3 ? 'O/N/C' : 'light atom'
    const fwd = `adding ${q.id} (≈${q.element}) at ${q.dist.toFixed(2)}Å would raise CN to ${env.cn + 1}${isMetalEl ? ', consistent with a bridging carboxylate/carboxyl O' : ''}`
    candidateFill.push({ id: q.id, dist: q.dist, element: el, forward: fwd })
  }

  // 3) 错指认切换建议：键长异常 + 内坐标不符 → 该位点更像 X 而非 Y。
  //    用 clusterSphere 里元素与键长不协调的近邻（如"O"但键长更像 C-C 1.5Å）提示。
  const misassignment = detectMisassignment(env)
  return { uncertainties, candidateFill, ...(misassignment ? { misassignment } : {}) }
}

/** 错指认检测：找"元素与键长/几何不协调"的近邻，提示可能是另一元素。 */
function detectMisassignment(env: FocusEnvironment): string | undefined {
  // 用标准键长表：近邻键长 vs 该元素-金属预期键长。若偏差大 → 可能错指认。
  const metalStd: Record<string, number> = { 'Cu-O': 1.97, 'Cu-N': 2.0, 'Zn-O': 2.0, 'Zn-N': 2.05, 'Fe-O': 1.95, 'Co-O': 2.0, 'Ni-N': 2.0 }
  for (const n of env.neighbors) {
    if (n.dist < 1.5 || n.dist > 2.6) continue
    const key = `${env.element}-${n.element}`
    const std = metalStd[key]
    if (std && Math.abs(n.dist - std) / std > 0.2) {
      const alt = n.element === 'O' ? 'C' : n.element === 'C' ? 'O' : undefined
      if (alt) return `${n.id} (${n.element}) @ ${n.dist.toFixed(2)}Å deviates from expected ${env.element}-${n.element} (${std.toFixed(2)}Å) — may actually be ${alt}`
    }
  }
  return undefined
}

/** Q 峰语义解释：按与焦点的距离 + 对成键几何的合理性，归类缺失原子/无序组分/溶剂/噪声。 */
function interpretQpeaks(env: FocusEnvironment): QpeakHint[] {
  return env.qpeaks.map((q) => {
    // 金属-配体键长 ~1.9-2.2Å → 极可能是缺失/无序配位原子；>2.5Å → 溶剂/骨架残余/噪声。
    const isNear = q.dist < 2.4
    const isFar = q.dist > 3.0
    let interpretation: string
    if (isNear && isMetal(env.element)) {
      interpretation = 'likely missing/alternate ligand donor near the metal (check for a displaced atom or unmodelled component)'
    } else if (isNear) {
      interpretation = 'likely a minor atom close to the focus (possibly a light-atom site or an unmodelled substituent)'
    } else if (isFar) {
      interpretation = 'likely solvent residual / diffuse density (SQUEEZE candidate) or noise'
    } else {
      interpretation = 'likely a partially-occupied atom/alternate site (check disorder or partial occupancy)'
    }
    // 元素提示（仅按键长粗判）：<2.3Å 近金属多为 O/N/C；>2.5Å 多为溶剂区轻原子。
    const el = q.dist < 2.3 ? 'O/N/C' : 'H/C (solvent)'
    return { id: q.id, dist: q.dist, element: el, interpretation }
  })
}

// ---------------------------------------------------------------------------
// 延拓操作（docs/32 的扩展：成键性/连通性感知的焦点延拓，见 extend.ts）
// ---------------------------------------------------------------------------

/** 延拓结果：键连通片段 + 片段识别（CSoM 量化）+ 文本摘要。 */
export interface StructureExtend {
  focus: string
  element: string
  /** 键连通的化学片段（Ben 环等，bondKind 制导） */
  fragment: BondedFragment
  /** 片段识别（环/芳香性 + CSoM(C6) + 平面性） */
  recognition: FragmentRecognition
  /** 片段内外键（供上层绘制/注释） */
  bonds: Bond[]
  summary: string
  /** 抗噪决策阀门（docs/34 §2.3）：连接语义（悬垂端/桥连端/环）+ 可靠性标记 + 面向 AI 提示 */
  reliability: ExtendReliability
  /** **初解容错提示**（仅 `mode:'initial'`）：延拓片段拓扑连通性 + Q 峰候选补全，供初解判断 */
  initial?: InitialExtendHint
  /** **悬垂官能团/取代基**（docs/39 接入焦点延拓）：延拓片段内的悬垂端基（甲基/氨基/硝基/羟基/巯基/卤素/腈/羧基） */
  substituents: Substituent[]
}

/** 初解容错提示（延拓）：拓扑连通性 + 是否有未标定原子/悬垂端。 */
export interface InitialExtendHint {
  /** 该片段对外连接语义（悬垂/桥连/环）与拓扑角 */
  topology: string
  /** 不确定点（截断边缘 / 未标定原子 / 疑似继续延伸） */
  uncertainties: string[]
}

/**
 * 焦点原子延拓（docs/32 新增）：AI 选定焦点原子后，**沿成键性/连通性逐层扩展**，
 * 还原焦点所属的完整化学片段（如苯环 6 个 C），并用 CSoM 量化其对称性/芳香性。
 *
 * 与 `structureFocus`（第一配位球 + 簇球，半径制）互补：`structureFocus` 回答"焦点周围
 * 直接连了什么"（配位/成键），本函数回答"焦点是哪一大块连通片段的一部分"（还原完整环/
 * 配体轮廓），且只沿真键走、成环即停，不无向膨胀。
 *
 * @param resText .res/.ins 文本
 * @param focusName 焦点原子名
 * @param opts.maxDepth BFS 最大层数（默认 6）
 * @param opts.bondKind 'covalent'（默认，仅主族共价骨架，还原苯环/配体）| 'all'（沿所有键）
 */
export function structureExtend(
  resText: string,
  focusName: string,
  opts: { maxDepth?: number; bondKind?: 'covalent' | 'all'; mode?: 'initial' | 'refined'; withCoords?: boolean } = {},
): StructureExtend {
  const fragment = extendBonded(resText, focusName, opts)
  const recognition = recognizeRingFragment(fragment)
  const reliability = assessExtendReliability(fragment)
  // 悬垂官能团/取代基（docs/39 接入焦点延拓）：对延拓片段的原子/键做端基识别，
  // 让 AI 在"焦点是哪一块片段"基础上额外看到"片段上的悬垂官能团（甲基/氨基/…）"。
  const substituents = identifySubstituents(
    fragment.atoms.filter((a) => !a.isQpeak).map((a) => ({ id: a.id, element: a.element, cart: a.cart, isQpeak: a.isQpeak })),
    fragment.bonds,
  ).filter((s) => s.confidence >= 0.4)
  const base = {
    focus: fragment.focus,
    element: fragment.element,
    fragment,
    recognition,
    bonds: fragment.bonds,
    summary: renderExtendSummary(fragment, recognition, { withCoords: opts.withCoords ?? true }),
    reliability,
    substituents,
  }
  // 初解容错模式：mode='initial' 时补拓扑连通性 + 不确定点（截断边缘/未标定原子）
  if (opts.mode === 'initial') {
    const uncertainties: string[] = []
    if (fragment.truncated) uncertainties.push(`fragment truncated at depth ${fragment.maxDepth} with ${fragment.externalBonds} external bond(s) — ligand may continue`)
    if (fragment.atoms.some((a) => a.isQpeak)) uncertainties.push('fragment contains unassigned Q-peak(s) — not yet modelled')
    return { ...base, initial: {
      topology: `connectivity=${reliability.connectivity}, externalBonds=${fragment.externalBonds}`,
      uncertainties,
    } }
  }
  return base
}

/** 焦点延拓片段的坐标行（PBC 最近镜像），供 LLM 精确复核/作账本证据。 */
export interface ExtendCoordRow {
  id: string
  element: string
  frac: FracCoord
  cart: CartCoord
  isQpeak: boolean
}

/** 只取焦点延拓片段的原子坐标数组列表（健连通的化学片段 + 悬垂 Q 峰）。
 * 复用 `extendBonded`（已按 PBC 最近镜像算好每原子的 frac/cart），`bondKind` 制导路径。
 * @param resText .res/.ins 文本
 * @param focusName 焦点原子名
 * @param opts 同 `structureExtend` 的 maxDepth/bondKind */
export function structureExtendCoordinates(
  resText: string,
  focusName: string,
  opts: { maxDepth?: number; bondKind?: 'covalent' | 'all' } = {},
): { focus: string; element: string; rows: ExtendCoordRow[] } {
  const fragment = extendBonded(resText, focusName, opts)
  const rows: ExtendCoordRow[] = fragment.atoms.map((a) => ({ id: a.id, element: a.element, frac: a.frac, cart: a.cart, isQpeak: a.isQpeak }))
  return { focus: fragment.focus, element: fragment.element, rows }
}

/** 分数坐标单分量环面距离：|a-b| mod 1 后取 min(d, 1-d)。 */
function fracDistPBC(a: number, b: number): number {
  const d = Math.abs(a - b) % 1
  return Math.min(d, 1 - d)
}
