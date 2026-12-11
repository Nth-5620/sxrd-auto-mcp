/**
 * extend.ts —— 成键性/连通性感知的焦点原子延拓（纯 TS 零依赖）。
 *
 * 动机（docs/32 的缺陷 + 用户需求）：`analyzeFocus`/`clusterSphere` 用**纯半径球**
 * （金属 3.5Å / 非金属 3.2Å）包围焦点原子。对配位金属（第一配位球 + 桨轮簇）半径球
 * 够用，但对**平面环状片段**（如苯环）失效——焦点 C 到对位 C 约 2.8Å，还原整环要
 * 覆盖 ~5Å，而半径球放大到 6Å 会把一票骨架原子、次要接触**无向地**灌进来，既慢又
 * 干扰识别。用户要的是：**基于成键性、连通性的方向性延拓**——沿共价键逐层 BFS，
 * 只走真键、成环即停，还原完整苯环轮廓，而非无向膨胀。
 *
 * 本模块提供两类延拓，与 `clusterSphere`（半径球）互补：
 *   1. `extendBonded`：沿**共价键图**（共价半径×DEFAULT_BOND_FACTOR 判键）从焦点原子
 *      BFS 逐层扩展（`maxDepth` 控制层数）。得到"焦点所属的连通化学片段"——对苯环即
 *      完整苯环 6 个 C（不含无关骨架），且**只含纯键连通的原子**，不混入次要接触。
 *   2. `detectRings` / `describeRing`：从成键图找闭合环（含/不含焦点），识别芳香性
 *      （共面 + 等键长 + 6 元），输出"片段识别"。
 *
 * 识别片段用 **CSoM（连续对称操作度量，docs/30）**：恢复完整苯环后，用 `csomCN`（C6）
 * + `planeRMSD`（平面性）量化环的对称性/共面完成度，输出连续置信度——这是对
 * `shape-classify`（配位对称性）在**环状片段**上的补充。
 *
 * 哲学（docs/28 GR3D / docs/32）：AI 选焦点原子 → 沿键连通性还原其完整化学片段
 * （而非全靠半径），输出"成环即停"的拓扑摘要，供 LLM 做片段/配体识别语义推理。
 */

import { buildLattice, fracToCart, cartDist, covalentRadius, DEFAULT_BOND_FACTOR, type CartCoord, type Lattice, type FracCoord } from './geometry.ts'
import { isMetal as isMetalElement } from './elements.ts'
import type { Cell } from './ins.ts'
import { parseIns } from './ins.ts'
import { deriveSpaceGroupFromRes, type SpaceGroup } from './symm.ts'
import { csomCN, type Vec3 } from './csom.ts'
import { planeRMSD } from './geometry-metrics.ts'

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 成键图节点：id + 元素 + 分数坐标 + 直角坐标（PBC 最小镜像下距焦点的实际位置）。 */
export interface BondedNode {
  id: string
  element: string
  /** 该原子在 PBC 最小镜像下的分数坐标（供锚定/后续对称查询） */
  frac: FracCoord
  /** 该原子在 PBC 最小镜像下的直角坐标（Å） */
  cart: CartCoord
  isQpeak: boolean
}

export interface Bond {
  a: string
  b: string
  dist: number
  /** 该键是否被推理为芳香键（等键长 + 两端 sp² 碳） */
  aromatic: boolean
}

/** 环检测结果：闭合成环的原子 id 序列（按连接顺序）。 */
export interface Ring {
  atomIds: string[]
  size: number
}

/** 延拓得到的连通片段。 */
export interface BondedFragment {
  focus: string
  element: string
  /** 成键图节点（键连通的原子，含焦点自身）。 */
  atoms: BondedNode[]
  /** 片段内键。 */
  bonds: Bond[]
  /** 片段内环（成环即停，通常 ≤ 完整苯环）。 */
  rings: Ring[]
  /** 延拓停止时的最大层数（BFS 深度，0 = 仅焦点）。 */
  maxDepth: number
  /** 片段是否被 `maxDepth` 截断（true 表示仍可能连出更多原子，只是被深度限制）。 */
  truncated: boolean
  /** 片段边界原子数（在 maxDepth 层且有未展开邻居）——供上层判断是否需继续延拓。 */
  frontierCount: number
  /** **对外连接键总数**（片段边界原子到集合外邻居的键），区别于 frontierCount（原子数）。
   *  一个边界原子连多个外部片段时算多个键。是 docs/35 §4.2"连接位点向量"的精确计数：
   *  1 个对外连接 = 悬垂取代基；≥2 个 = 桥连构筑块。 */
  externalBonds: number
}

// 判键截断：原子最小镜像距离。元素已知用共价半径×因子；未知/金属给更宽 slack。
function bondCutoff(aEl: string, bEl: string): number {
  const ra = covalentRadius(aEl)
  const rb = covalentRadius(bEl)
  const base = ra + rb
  // 未知元素（如 Q 峰）给保守 0.8Å slack，避免把无键噪声连进来。
  return (ra > 0 && rb > 0) ? base * DEFAULT_BOND_FACTOR : 1.5
}

/** 主族共价骨架元素：苯环/有机配体骨架沿此类元素间的真键还原。 */
const MAIN_GROUP = new Set(['C', 'N', 'O', 'H', 'S', 'P', 'F', 'Cl', 'Br', 'I', 'B'])

/** 是否沿某条键走。`covalent` 模式只在主族-主族共价骨架内连通（遇金属/Ga 等停），
 * 这正是还原苯环/配体骨架的默认行为——MOF 里金属只是环的挂点，不把整框架连进来。
 * `all` 模式沿所有键（含金属-配体，用于配位簇识别。 */
function traversable(aEl: string, bEl: string, mode: 'covalent' | 'all'): boolean {
  if (mode === 'all') return true
  return MAIN_GROUP.has(aEl) && MAIN_GROUP.has(bEl)
}

// ---------------------------------------------------------------------------
// 从 .res 构建成键图（对称展开到完整晶胞，去重到 [0,1) 后按 PBC 取最近镜像）
// ---------------------------------------------------------------------------

interface SgAtom {
  name: string
  element: string
  x: number
  y: number
  z: number
  isQpeak: boolean
}

/**
 * 提取不对称单元原子并对称展开。与 sym-environment 一致：先无序归并去拆分幻键。
 * 这里简化为"按名去重 + 保元素"，Q 峰单独标记。
 */
function collectAsymAtoms(resText: string): { atoms: SgAtom[]; cell: Cell; sg: SpaceGroup } {
  const { model } = parseIns(resText)
  const cell = model.cell
  if (!cell) throw new Error('extend: no CELL in .res/.ins')
  const sg = deriveSpaceGroupFromRes(resText)
  if (!sg) throw new Error('extend: no space group derivable from LATT/SYMM')
  const atoms: SgAtom[] = []
  for (const a of model.atoms) {
    // 去重拆分位点：同元素 + 分数坐标最大分差 < 0.02 → 并成单一位点（与 mergeDisorderSites 一致）。
    // 分差按 PBC 环面距离计算：0.992 与 0.008 是同一拆分位点跨胞边界，直接作差会判成两位点。
    const dup = atoms.find((d) => d.element === a.element &&
      fracDistPBC(d.x, a.x) < 0.02 && fracDistPBC(d.y, a.y) < 0.02 && fracDistPBC(d.z, a.z) < 0.02)
    if (dup) {
      // 只保留占率更高（sof 更大）的代表——atomic 元素占率代表主组分
      if (a.sof > dup.sof) { dup.x = a.x; dup.y = a.y; dup.z = a.z; dup.name = a.name }
      continue
    }
    atoms.push({ name: a.name, element: a.element, x: a.x, y: a.y, z: a.z, isQpeak: !!a.isQpeak })
  }
  return { atoms, cell, sg }
}

/** 分数坐标单分量环面距离：|a-b| mod 1 后取 min(d, 1-d)。 */
function fracDistPBC(a: number, b: number): number {
  const d = Math.abs(a - b) % 1
  return Math.min(d, 1 - d)
}

/**
 * 构建成键图：**不对称单元原子（name 唯一）+ PBC 网格判键**。
 *
 * 为何不用 `expandSymmetry`：对称展开会给同一个 name（如 Cu-BTB 的 C007）生成十几个
 * 不同坐标的镜像，若以 name 作节点 id 会互相覆盖、撕开环的几何（实测苯环 planeRmsd
 * 从应≈0 变成≈1Å，与 C6 对称 0.01 矛盾）。拓扑延拓关心"焦点所在的连通化学片段"，
 * 它本身在不对称单元内命名且真实（6 个 C 环在 Cu-BTB 是 C006-C00B），跨胞键由 PBC
 * 平移（-1..1 镜像）补全即可，无需空间群对称展开。
 *
 * @returns focus + 邻接表 adj（id → {id, dist}[]），节点 id = 原子名（唯一）。
 */
function buildBondedGraph(
  resText: string,
  focusName: string,
  mode: 'covalent' | 'all' = 'covalent',
): { focus: SgAtom; lat: Lattice; nodes: Map<string, BondedNode>; adj: Map<string, { id: string; dist: number }[]>; cell: Cell; sg: SpaceGroup } {
  const { atoms, cell, sg } = collectAsymAtoms(resText)
  const lat = buildLattice(cell)
  const focus = atoms.find((a) => a.name === focusName)
  if (!focus) throw new Error(`extend: focus atom ${focusName} not found`)
  if (focus.isQpeak) {
    // Q 峰不进 nodes（残余密度非真原子），此前会一路走到 nodes.get(id)! 取 undefined 崩溃。
    // 直接给带指引的软错误（runcore-menu 会转成 domainError 返回给 LLM）。
    throw new Error(`extend: focus ${focusName} is a Q peak (unassigned residual density), not a modelled atom — bonded-fragment extension needs a real atom. Assign it an element in the model first, or extend from a nearby modelled atom (see structureFocus qpeakHints).`)
  }

  const nodes = new Map<string, BondedNode>()
  const adj = new Map<string, { id: string; dist: number }[]>()
  for (const a of atoms) {
    if (!a.isQpeak) {  // Q 峰不参与建键（残余密度，非真原子）；但保留为悬空节点供查看
      const cart = fracToCart(a, lat)
      nodes.set(a.name, { id: a.name, element: a.element, frac: { x: a.x, y: a.y, z: a.z }, cart, isQpeak: false })
      adj.set(a.name, [])
    }
  }
  // 每节点缓存放好分数坐标 + 直角坐标；PBC 判键用网格枚举镜像取最小距离。
  const pbcDist = (a: BondedNode, b: BondedNode): number => {
    let best = Infinity
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
      const d = cartDist(a.cart, fracToCart({ x: b.frac.x + i, y: b.frac.y + j, z: b.frac.z + k }, lat))
      if (d < best) best = d
    }
    return best
  }
  const ids = [...nodes.keys()]
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const na = nodes.get(ids[i])!, nb = nodes.get(ids[j])!
      if (!traversable(na.element, nb.element, mode)) continue
      const cut = bondCutoff(na.element, nb.element)
      const d = pbcDist(na, nb)
      if (d <= cut) {
        adj.get(na.id)!.push({ id: nb.id, dist: d })
        adj.get(nb.id)!.push({ id: na.id, dist: d })
      }
    }
  }
  return { focus, lat, nodes, adj, cell, sg }
}

// ---------------------------------------------------------------------------
// 定向 BFS 延拓
// ---------------------------------------------------------------------------

/**
 * 沿**共价键图**从焦点原子逐层扩展（BFS），只走真键、成环即停，不无向膨胀。
 *
 * 与 `clusterSphere`（纯半径球）的差异：
 *   - 半径球把所有 < R 的原子（含无键次要接触）灌进来；本函数只沿**键连通**走。
 *   - `maxDepth` 控层数：depth=1 即第一配位球（真键近邻）；对苯环焦点 C，
 *     depth≈5-6 即可经 C-C 键绕环一圈还原完整苯环；`truncated` 标记是否被截断。
 *
 * 判键用共价半径×DEFAULT_BOND_FACTOR（geometry DEFAULT），苯环 C-C 1.39Å 即满足
 * （C 共价 0.77×1.25=0.96... 实际 C-C 共价键半径和×因子 ≈ 1.9Å，远盖过 1.39）。
 * 金属-配体键（如 Cu-O ~2.0Å）也在 Cu(1.32)+O(0.66)×1.25=2.47Å 内满足。
 *
 * @param resText .res/.ins 文本
 * @param focusName 焦点原子名
 * @param opts.maxDepth BFS 最大层数（默认 6——足够绕出一个苯环）
 * @param opts.bondKind 'covalent'（默认，仅主族共价骨架内连通，苯环/配体骨架还原）|
 *                       'all'（沿所有键，含金属-配体，用于配位簇识别）
 * @returns 键连通的片段（含焦点自身、键、环、截断信息）
 */
export function extendBonded(
  resText: string,
  focusName: string,
  opts: { maxDepth?: number; bondKind?: 'covalent' | 'all' } = {},
): BondedFragment {
  const maxDepth = opts.maxDepth ?? 6
  const bondKind = opts.bondKind ?? 'covalent'
  const { focus, nodes, adj, lat } = buildBondedGraph(resText, focusName, bondKind)
  const focusId = focus.name

  const dist = new Map<string, number>([[focusId, 0]])
  const order: string[] = [focusId]
  // BFS：沿键图逐层扩展。只走真键、成环即停。distance 记录 BFS 层数。
  const queue = [focusId]
  while (queue.length) {
    const cur = queue.shift()!
    const d = dist.get(cur)!
    if (d >= maxDepth) continue
    for (const nb of adj.get(cur) ?? []) {
      if (dist.has(nb.id)) continue
      dist.set(nb.id, d + 1)
      order.push(nb.id)
      queue.push(nb.id)
    }
  }

  const bonds: Bond[] = []
  const seenEdge = new Set<string>()
  // 片段内键：两端都在已扩展集合内，按 PBC 最近距离。
  for (const id of order) {
    for (const nb of adj.get(id) ?? []) {
      if (!dist.has(nb.id)) continue  // 邻居在集合外 → 属 frontier，非片段内键
      const key = id < nb.id ? `${id}|${nb.id}` : `${nb.id}|${id}`
      if (seenEdge.has(key)) continue
      seenEdge.add(key)
      const a = nodes.get(id)!, b = nodes.get(nb.id)!
      const d = pbcShortest(a, b, lat)
      bonds.push({ a: id, b: nb.id, dist: d, aromatic: isAromatic(a.element, b.element, d) })
    }
  }

  const rings = detectRings(order, adj, nodes)

  // 边界原子：depth == maxDepth 且仍有集合外邻居 → 片段被深度截断，可继续延拓。
  let frontierCount = 0
  let externalBonds = 0
  for (const id of order) {
    if ((dist.get(id) ?? 0) < maxDepth) continue
    if (adj.get(id)?.some((nb) => !dist.has(nb.id))) frontierCount++
    // 对外连接键总数 = 边界原子到集合外邻居的键数（一个边界原子可连多个外部片段）
    externalBonds += adj.get(id)?.filter((nb) => !dist.has(nb.id)).length ?? 0
  }

  // 排序 atoms 按 BFS 层序。
  const orderedAtoms: BondedNode[] = order.map((id) => nodes.get(id)!)
  return {
    focus: focusId, element: focus.element, atoms: orderedAtoms, bonds, rings, maxDepth,
    truncated: frontierCount > 0, frontierCount, externalBonds,
  }
}

function pbcShortest(a: BondedNode, b: BondedNode, lat: Lattice): number {
  let best = Infinity
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
    const d = cartDist(a.cart, fracToCart({ x: b.frac.x + i, y: b.frac.y + j, z: b.frac.z + k }, lat))
    if (d < best) best = d
  }
  return best
}

/** 判定芳香键：两端均为 C 且键长 1.33-1.5Å（苯环落在 ~1.39Å）。 */
function isAromatic(aEl: string, bEl: string, dist: number): boolean {
  return aEl === 'C' && bEl === 'C' && dist > 1.30 && dist < 1.52
}

// ---------------------------------------------------------------------------
// 环检测（带/不带焦点）
// ---------------------------------------------------------------------------

/** 从成键图找闭合环（DFS 回溯到起点，长度 3-8，按 id 字典序去重）。
 * 只考虑片段内已扩展原子（order）。 */
function detectRings(order: string[], adj: Map<string, { id: string; dist: number }[]>, nodes: Map<string, BondedNode>): Ring[] {
  const rings: Ring[] = []
  const seen = new Set<string>()
  const inSet = new Set(order)
  const sortedStarts = [...order].sort()
  for (const start of sortedStarts) {
    if (!inSet.has(start)) continue
    const path = [start]
    const visitedLocal = new Set([start])
    const dfs = (cur: string, prev: string) => {
      const nb = (adj.get(cur) ?? []).map((n) => n.id).filter((x) => inSet.has(x))
      for (const n of nb) {
        if (n === prev) continue
        if (n === start) {
          // 成环：长度 ≥3 且路径恰闭合
          if (path.length >= 3) {
            const key = [...path].sort().join(',')
            if (!seen.has(key)) {
              seen.add(key)
              rings.push({ atomIds: [...path], size: path.length })
            }
          }
          continue
        }
        if (visitedLocal.has(n)) continue
        if (path.length >= 8) continue  // 环上限
        path.push(n)
        visitedLocal.add(n)
        dfs(n, cur)
        path.pop()
        visitedLocal.delete(n)
      }
    }
    dfs(start, '')
  }
  // 按大小排序（更小更明确的环优先）
  rings.sort((a, b) => a.size - b.size)
  return rings
}

// ---------------------------------------------------------------------------
// 片段识别量化（CSoM + 平面性）
// ---------------------------------------------------------------------------

export interface FragmentRecognition {
  /** 识别到的片段类型标识（如 "benzene-ring" / "six-membered-ring" / "cluster" / "chain"） */
  kind: string
  /** 参与识别的原子 id（有序） */
  atomIds: string[]
  /** 该片段是否闭合环 */
  closed: boolean
  /** 环的大小（闭环时 = atomIds.length；开链 = 0） */
  ringSize: number
  /** 芳香性置信度 [0,1]（等键长 + 共面性 + 6 元 + C6 对称） */
  aromaticConfidence: number
  /** CSoM C6 对称度量（越小越对称；理想苯环应接近 0） */
  csomC6: number
  /** CSoM 最佳主轴 */
  axis: Vec3
  /** 平面性 rmsd（Å，理想芳香环应 < 0.05） */
  planeRmsd: number
  /** 匹配到的化学模板名（如 "pyridine ring"/"furan ring"/"naphthalene"；全碳苯环="benzene"） */
  templateName?: string
  /** **复杂稠环子结构**（docs/37 §6 后续）：检测到并合环对时的归属（如 "indole"/"porphyrin"/"naphthalene"）。
   *  单环 `kind` 保留主环语义，子结构在 `substructure` 额外报告，供 LLM 识别稠环/大环。 */
  substructure?: string
}

/**
 * 识别焦点所属的闭合环片段：若延拓路径中出现首尾相接的环，按大小取最可能的环
 * （6 元 → 苯环候选），输出 CSoM(C6) + 平面性 + 键长均一性，量化"片段识别"完成度。
 *
 * @param frag extendBonded 的输出
 * @returns 片段识别；若焦点不在任何环上（开链/配位），closed=false，给出链/簇提示
 */
export function recognizeRingFragment(frag: BondedFragment): FragmentRecognition {
  // 从所有闭合环里挑**芳香性分数最高**的（而非最小环）——避免把"C-羧基O-Cu-Cu-O"这类
  // 配位环当成片段环。对 Cu-BTB 6 元全碳苯环的芳香分远高于 5 元配位环。
  let best: { ring: Ring; score: number } | null = null
  // 排序用副本——frag.rings 是调用方数据，原地 sort 会变异调用方（结构未定义行为）
  for (const ring of [...frag.rings].sort((a, b) => a.size - b.size)) {
    const cartPts = ring.atomIds.map((id) => frag.atoms.find((a) => a.id === id)!.cart)
    const isAllC = ring.atomIds.every((id) => frag.atoms.find((a) => a.id === id)!.element === 'C')
    const planeRmsd = planeRMSD(cartPts)
    const csom = csomCN(cartPts, 6)
    // 芳香性核心分：全碳大权重 + 6 元 + 平面 + C6 对称 + 键均一
    const six = ring.size === 6 ? 1 : 0.3 * (ring.size / 6)
    const planar = Math.exp(-planeRmsd / 0.05)
    const c6sym = Math.exp(-csom.value / 0.5)
    const allC = isAllC ? 1 : 0.35
    const edges = ringEdges(frag, ring)
    const lens = edges.map((b) => b.dist)
    const mean = lens.reduce((s, v) => s + v, 0) / (lens.length || 1)
    const sd = Math.sqrt(lens.reduce((s, v) => s + (v - mean) ** 2, 0) / (lens.length || 1))
    const bondUniformity = mean > 0 ? 1 - Math.min(1, sd / (mean * 0.1)) : 0
    const score = 0.3 * six + 0.3 * allC + 0.15 * planar + 0.15 * c6sym + 0.1 * bondUniformity
    if (!best || score > best.score) best = { ring, score }
  }
  const ring = best?.ring
  if (!ring) {
    // 无环：焦点在开链/配位环境。返回链状/簇提示 + 其连通范围。
    const isMetal = isMetalElement(frag.element)
    return {
      kind: isMetal ? 'coordination-cluster' : 'chain',
      atomIds: frag.atoms.map((a) => a.id), closed: false, ringSize: 0,
      aromaticConfidence: 0, csomC6: 0, axis: [0, 0, 1] as Vec3, planeRmsd: 0,
      templateName: undefined,
    }
  }
  // 复用评分循环已算好的最优环几何，避免二次计算/不一致。
  const cartPts = ring.atomIds.map((id) => frag.atoms.find((a) => a.id === id)!.cart)
  const isAllC = ring.atomIds.every((id) => frag.atoms.find((a) => a.id === id)!.element === 'C')
  const planeRmsd = planeRMSD(cartPts)
  const csom = csomCN(cartPts, 6)
  const edges = ringEdges(frag, ring)
  const lens = edges.map((b) => b.dist)
  const mean = lens.reduce((s, v) => s + v, 0) / (lens.length || 1)
  const sd = Math.sqrt(lens.reduce((s, v) => s + (v - mean) ** 2, 0) / (lens.length || 1))
  const bondUniformity = mean > 0 ? 1 - Math.min(1, sd / (mean * 0.1)) : 0
  const six = ring.size === 6 ? 1 : 0.3 * (ring.size / 6)
  const planar = Math.exp(-planeRmsd / 0.05)
  const c6sym = Math.exp(-csom.value / 0.5)
  const aromaticConfidence = Math.max(0, Math.min(1, 0.3 * six + 0.25 * (isAllC ? 1 : 0.3) + 0.2 * planar + 0.15 * c6sym + 0.1 * bondUniformity))
  // 含 N/O/S 杂环识别（docs/35 §4.1）：按环原子元素组成匹配化学模板，给出具体杂环名而非笼统的
  // "6-membered-ring"。全碳 + 平面 + C6 对称 → benzene；否则查模板。
  const templateMatch = identifyRingTemplate(ring, frag)
  let kind: string
  if (ring.size === 6 && isAllC && planeRmsd < 0.2 && csom.value < 1.0) kind = 'benzene-ring'
  else kind = templateMatch ?? `${ring.size}-membered-ring`
  // 复杂稠环子结构（docs/37 §6 后续）：检测与当前环并合的环对 —— 吲哚（5元含N+6元苯并）、
  // 卟啉（≥4 个 5 元环）、萘（两个 6 元全碳并合）等。
  const substructure = identifyFusedRing(ring, frag)
  return {
    kind, atomIds: ring.atomIds, closed: true, ringSize: ring.size,
    aromaticConfidence: Math.round(aromaticConfidence * 100) / 100,
    csomC6: Math.round(csom.value * 10000) / 10000,
    axis: csom.axis, planeRmsd: Math.round(planeRmsd * 1000) / 1000,
    templateName: kind,
    ...(substructure ? { substructure } : {}),
  }
}

/** 复杂稠环子结构识别：找与当前环**并合**（共享 ≥2 个原子）的环对，推断稠环归属。
 *  - 吲哚：5 元含 N 环 + 6 元全碳环并合。
 *  - 萘：两个 6 元全碳环并合（≥2 个共同原子）。
 *  - 卟啉：≥4 个 5 元含 N 环（围成大环）。
 *  返回归属名或 undefined。 */
function identifyFusedRing(ring: Ring, frag: BondedFragment): string | undefined {
  const ringIds = new Set(ring.atomIds)
  const ringElems = ring.atomIds.map((id) => frag.atoms.find((a) => a.id === id)!.element)
  const nCount = ringElems.filter((e) => e === 'N').length
  const allC = ringElems.every((e) => e === 'C')
  // 找与当前环共享 ≥2 原子的其它环（并合）
  const fused = frag.rings.filter((r) => r.atomIds.some((id) => ringIds.has(id)) && sharedCount(r, ringIds) >= 2 && r.atomIds[0] !== ring.atomIds[0])
  if (fused.length === 0) return undefined
  const partner = fused[0]
  const partnerElems = partner.atomIds.map((id) => frag.atoms.find((a) => a.id === id)!.element)
  const partnerAllC = partnerElems.every((e) => e === 'C')
  const partnerNC = partnerElems.filter((e) => e === 'N').length
  const partnerSC = partnerElems.filter((e) => e === 'S').length
  const sInRing = ringElems.filter((e) => e === 'S').length
  // TTF（四硫富瓦烯）：两个 5 元含 S 环并合（中央 C=C），总 ≥3 S。检测：5 元环含 S + partner 5 元含 S。
  if (ring.size === 5 && sInRing >= 1 && partner.size === 5 && partnerSC >= 1) return 'ttf'
  // 卟啉：≥4 个五元含 N 环
  const fiveNCount = frag.rings.filter((r) => r.size === 5 && r.atomIds.some((id) => frag.atoms.find((a) => a.id === id)!.element === 'N')).length
  if (fiveNCount >= 4) return 'porphyrin'
  // 吲哚：5 元含 N + 6 元全碳并合
  if ((ring.size === 5 && nCount >= 1 && partner.size === 6 && partnerAllC) ||
      (ring.size === 6 && allC && partner.size === 5 && partnerNC >= 1)) return 'indole'
  // 萘：两个 6 元全碳并合
  if (ring.size === 6 && allC && partner.size === 6 && partnerAllC) return 'naphthalene'
  // 芘：≥3 个 6 元全碳环并合（比萘多一个稠环）
  const sixCCount = frag.rings.filter((r) => r.size === 6 && r.atomIds.every((id) => frag.atoms.find((a) => a.id === id)!.element === 'C')).length
  if (sixCCount >= 3 && allC) return 'pyrene'
  return undefined
}

/** 两环共享原子计数。 */
function sharedCount(r: Ring, ids: Set<string>): number {
  return r.atomIds.filter((id) => ids.has(id)).length
}

/** 识别环的化学模板名：按环原子元素组成匹配（如 6 元含 1 N → pyridine、5 元含 1 O → furan）。
 * 用**元素组成计数**（鲁棒，不依赖严格原子序）+ 平面性/C6 对称校验，返回模板名或 undefined。 */
function identifyRingTemplate(ring: Ring, frag: BondedFragment): string | undefined {
  const elems = ring.atomIds.map((id) => frag.atoms.find((a) => a.id === id)!.element)
  const count = (e: string) => elems.filter((x) => x === e).length
  const nCount = count('N'), oCount = count('O'), sCount = count('S')
  const size = ring.size
  // 6 元：1N 吡啶、2N 对位吡嗪
  if (size === 6 && nCount === 1 && oCount === 0 && sCount === 0) return 'pyridine ring'
  if (size === 6 && nCount === 2 && oCount === 0 && sCount === 0) return 'pyrazine ring'
  // 5 元：1O 呋喃、1S 噻吩、1N 吡咯
  if (size === 5 && oCount === 1) return 'furan ring'
  if (size === 5 && sCount === 1) return 'thiophene ring'
  if (size === 5 && nCount === 1) return 'pyrrole ring'
  return undefined
}

/** 取环对应的键（相邻两节点间），用于键长均一性统计。 */
function ringEdges(frag: BondedFragment, ring: Ring): Bond[] {
  const out: Bond[] = []
  const ids = ring.atomIds
  const N = ids.length
  for (let i = 0; i < N; i++) {
    const a = ids[i], b = ids[(i + 1) % N]
    const bond = frag.bonds.find((bd) => (bd.a === a && bd.b === b) || (bd.a === b && bd.b === a))
    if (bond) out.push(bond)
  }
  return out
}

// ---------------------------------------------------------------------------
// 文本摘要（喂 LLM）
// ---------------------------------------------------------------------------

/** 生成延拓片段的紧凑文本摘要。末尾附"所涉原子坐标数组列表"（PBC 最近镜像，供 LLM 精确复核）。 */
export function renderExtendSummary(frag: BondedFragment, rec?: FragmentRecognition, opts: { withCoords?: boolean } = {}): string {
  const withCoords = opts.withCoords ?? true
  const lines: string[] = []
  lines.push(`Extend from ${frag.focus} (${frag.element}): ${frag.atoms.length} bonding atoms, depth ${frag.maxDepth}${frag.truncated ? ' (truncated)' : ''}`)
  if (rec) {
    if (rec.closed) {
      lines.push(`  Ring: ${rec.kind} (size=${rec.ringSize}) aromaticConfidence=${rec.aromaticConfidence}  planeRmsd=${rec.planeRmsd}Å  CSoM(C6)=${rec.csomC6}`)
    } else {
      lines.push(`  No ring: ${rec.kind} (open)`)
    }
  }
  const ringIds = frag.rings[0]?.atomIds
  if (ringIds) lines.push(`  Ring atoms: ${ringIds.join(' ')}`)
  lines.push(`  Atoms: ${frag.atoms.map((a) => `${a.id}(${a.element})`).join(' ')}`)
  if (withCoords) {
    lines.push('  Coordinates (Å, PBC-nearest image; frac = fractional, cart = Cartesian):')
    const rows = [...frag.atoms].sort((p, q) => p.id < q.id ? -1 : 1)
    for (const a of rows) {
      lines.push(`    ${a.id.padEnd(5)}(${a.element})  frac=(${a.frac.x.toFixed(4)},${a.frac.y.toFixed(4)},${a.frac.z.toFixed(4)})  cart=(${a.cart.x.toFixed(3)},${a.cart.y.toFixed(3)},${a.cart.z.toFixed(3)})${a.isQpeak ? '  [Q]' : ''}`)
    }
  }
  return lines.join('\n')
}
