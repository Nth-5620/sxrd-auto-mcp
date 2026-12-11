/**
 * reliability.ts —— 抗噪决策阀门（docs/34 §2.3 / §5 P0）。纯 TS 零依赖。
 *
 * 目的：把「几何脚手架算出的原始信号」提炼成「面向 AI 的可靠性标记 / 决策提示」，
 * 让 AI在调用 CSoM/CShM 等识别时**不被无序、溶剂、未标定 Q 峰干扰**，先缓解再下结论。
 *
 * 三类风险（docs/34 §1.5 / §2.2 / §3.2）：
 *   1. **缺失/未标定配体**：配位球/延拓含远端 Q 峰 —— 提示"可能是不完整配体，先别据此定配位数"。
 *   2. **邻近溶剂/弱接触**：非键但距离在 vdW 半径和内的原子 —— 用 vdW 半径第二阈值区分
 *      "成键 vs 弱接触(可能是溶剂)"，避免把游离溶剂当配体、或把框架-溶剂报成键长异常。
 *   3. **构象/翻转无序候选**：两个空间分布开（非"几乎重合"）的同类原子对 —— 这是
 *      `mergeDisorderSites`（只合并 <0.02 frac 的重合位点）不处理的"可翻转/构象无序"盲区，
 *      应标注为无序候选而非当成独立片段。
 *
 * 与 `mergeDisorderSites` 的分工：那个合并"几乎重合"的拆分位点（Cu-A/Cu-B 0.009Å）；
 * 本模块补充检测"空间分布开的构象/翻转候选"（相隔 1-2Å+），两者互补。
 *
 * 输出统一 `Reliability`，含 `flags`（机器可读风险标签）+ `attention`（面向 LLM 的英文提示
 * 语，符合项目"运行时文本英文化"约定）。不打断现有 API，只在 `structureFocus`/`structureExtend`
 * 结果上**新增** `reliability` 字段。
 */

import type { FocusEnvironment } from './sym-environment.ts'
import { isMetal as isMetalElement } from './elements.ts'
import type { BondedFragment } from './extend.ts'
import { vdwRadius } from './squeeze.ts'  // 复用权威 vdW 半径表（cctbx eltbx，BSD）
import { buildLattice, fracToCart, type FracCoord } from './geometry.ts'

// ---------------------------------------------------------------------------
// 成键 vs 弱接触 vs 分离（vdW 半径第二阈值）
// ---------------------------------------------------------------------------

export type ContactClass = 'bonded' | 'weak' | 'separated'

/** 共价判键截断（与 geometry.ts bondCutoff 一致：共价半径之和 × DEFAULT_BOND_FACTOR）。
 * 这里用 vdwRadius 作为"弱接触"的上界。 */
function covalentCutoff(aEl: string, bEl: string): number | null {
  // geometry.ts 的 covalentRadius 未导出；用 vdwRadius 推算不可靠。
  // 用元素近似共价半径（自定义小表，覆盖常见主族/金属）——与 geometry.ts 的 elementRadii 对齐。
  const cov: Record<string, number> = {
    H: 0.32, C: 0.77, N: 0.71, O: 0.66, F: 0.64, P: 1.10, S: 1.03,
    Cl: 0.99, Fe: 1.32, Cu: 1.32, Zn: 1.22, Br: 1.20, I: 1.39,
    Na: 1.86, K: 2.27, Mg: 1.60, Ca: 1.97, Li: 1.28, B: 0.82,
    Al: 1.25, Si: 1.17, Cd: 1.44, Co: 1.26, Ni: 1.24, Mn: 1.39,
    Mo: 1.54, W: 1.62, Pt: 1.36, Au: 1.50, Ag: 1.53, Pb: 1.54,
    Sn: 1.41, U: 1.70, V: 1.34, Ti: 1.32, Zr: 1.45, Sb: 1.39,
  }
  const ra = cov[aEl], rb = cov[bEl]
  if (ra == null || rb == null) return null
  return (ra + rb) * 1.25
}

/**
 * 分类两原子接触：`bonded`（共价成键）、`weak`（vdW 弱接触——可能是溶剂/次要接触，
 * 不是真键）、`separated`（明显分离）。
 * @param dist 两原子 PBC 最近距离（Å）
 * @param aEl / bEl 元素符号
 * @param opts.bondSlack 成键上界额外容差（默认 0.2Å）；weak 上界 = vdW 半径和 + slack
 */
export function contactClass(
  aEl: string, bEl: string, dist: number,
  opts: { bondSlack?: number; weakSlack?: number } = {},
): ContactClass {
  const bondSlack = opts.bondSlack ?? 0.2
  const weakSlack = opts.weakSlack ?? 0.5
  const cut = covalentCutoff(aEl, bEl)
  if (cut != null && dist <= cut + bondSlack) return 'bonded'
  // 弱接触上界：vdW 半径和 + 容差（vdW 半径和是"非键近距离"的物理近似，溶剂/弱接触在此区）
  const vsum = (vdwRadius(aEl) ?? 1.8) + (vdwRadius(bEl) ?? 1.8)
  if (dist <= vsum + weakSlack) return 'weak'
  return 'separated'
}

// ---------------------------------------------------------------------------
// 焦点可靠性评估（基于 FocusEnvironment）
// ---------------------------------------------------------------------------

export interface RiskFlag {
  kind: 'incomplete-ligand' | 'solvent-contact' | 'conformation-disorder'
  /** 涉及原子 id / 距离（中性数据，无结论词） */
  detail: string
  severity: 'notice' | 'warn' | 'severe'
  /** provenance（docs/49 §6.1）：产生该分类的规则名，让 LLM 能重算而非采信。 */
  rule?: string
  /** provenance：规则实际用到的阈值/截断数值（如 "bonded ≤ 2.81 Å; weak ≤ 3.61 Å"）。 */
  threshold?: string
}

export interface FocusReliability {
  /** 总体置信 [0,1]，1=干净（无风险） */
  confidence: number
  /** 机器可读风险标签 */
  flags: RiskFlag[]
  /** 面向 LLM 的英文提示（多行）——提示 AI 先做什么判断、别据此下什么结论 */
  attention: string
}

/** 从 `FocusEnvironment` 评估可靠性。 */
export function assessFocusReliability(env: FocusEnvironment): FocusReliability {
  const flags: RiskFlag[] = []

  // 1) 缺失/未标定配体：配位球范围内（≤ 金属 2.6 / 非金属 1.9 + 0.6Å 裕度）存在 Q 峰
  const isMetalEl = isMetalElement(env.element)
  const coordCutoff = isMetalEl ? 2.6 : 1.9
  const coordReach = coordCutoff + 0.6
  const nearQpeaks = env.qpeaks.filter((q) => q.dist <= coordReach)
  for (const q of nearQpeaks) {
    flags.push({
      kind: 'incomplete-ligand', severity: 'warn',
      detail: `${q.id} @ ${q.dist.toFixed(2)}Å (${q.element}) within coordination reach of ${env.focus}`,
      rule: 'coordination reach: coordCutoff + 0.6 Å',
      threshold: `reach ≤ ${coordReach.toFixed(1)} Å (coordCutoff ${coordCutoff.toFixed(1)} Å for ${isMetalEl ? 'metal' : 'non-metal'} focus); observed ${q.dist.toFixed(2)} Å`,
    })
  }
  // 若第一配位球明显缺配体（金属 CN 低于常见下限 2）且附近有 Q 峰 → severe
  if (isMetalEl && env.cn < 2 && env.qpeaks.length > 0) {
    flags.push({
      kind: 'incomplete-ligand', severity: 'severe',
      detail: `metal ${env.focus} has CN=${env.cn} and nearby Q peaks`,
      rule: 'heuristic: metal CN < 2 with unassigned Q peaks nearby',
      threshold: `CN ${env.cn} < 2`,
    })
  }

  // 2) 邻近溶剂/弱接触：**真实原子**（非 Q 峰）里那些"非键但 vdW 弱接触"的近邻。
  //    Q 峰已在 1) 归为 incomplete-ligand（残余密度/缺失原子证据），不再重复算溶剂。
  //    MOF 簇球里真实原子密 → 弱接触会很多，只报最近的前 MAX_SOLVENT_FLAG 个（避免淹没关键信息）。
  //    docs/49 §3.2：分类结果必须带 provenance（键/弱接触两道截断的数值），且 detail 只写
  //    中性数据——"possible solvent" 之类的化学归属是超出证据的断言，交给 LLM 判断。
  const MAX_SOLVENT_FLAG = 3
  const qIds = new Set(env.qpeaks.map((q) => q.id))
  const weakNeighbors = env.clusterSphere
    .filter((n) => n.id !== env.focus && !qIds.has(n.id) && n.element !== 'H')
    .filter((n) => contactClass(env.element, n.element, n.dist) === 'weak')
    .sort((a, b) => a.dist - b.dist)
    .slice(0, MAX_SOLVENT_FLAG)
  for (const n of weakNeighbors) {
    const cut = covalentCutoff(env.element, n.element)
    const bondUpper = cut != null ? cut + 0.2 : null
    const weakUpper = (vdwRadius(env.element) ?? 1.8) + (vdwRadius(n.element) ?? 1.8) + 0.5
    flags.push({
      kind: 'solvent-contact', severity: 'notice',
      detail: `${n.id}(${n.element}) @ ${n.dist.toFixed(2)}Å from ${env.focus}`,
      rule: 'contactClass: dist > covalent-sum × 1.25 + 0.2 (bonded upper), dist ≤ vdW-sum + 0.5 (weak upper)',
      threshold: bondUpper != null
        ? `bonded ≤ ${bondUpper.toFixed(2)} Å; weak ≤ ${weakUpper.toFixed(2)} Å; observed ${n.dist.toFixed(2)} Å`
        : `weak ≤ ${weakUpper.toFixed(2)} Å; observed ${n.dist.toFixed(2)} Å`,
    })
  }

  // 3) 构象/翻转无序候选：两个同元素、距离在 [1.0, 3.0]Å（非重合非远）的 Q 峰/近邻，
  //    且大致在同一方向 → 可能是同一原子的翻转位点。用 qpeaks 互相 + 与配体比较（保守：只提示）。
  const approxPairs = findFlipCandidates(env)
  approxPairs.slice(0, 2).forEach((p) => {
    flags.push({
      kind: 'conformation-disorder', severity: 'notice',
      detail: `${p.a} ↔ ${p.b} @ ${p.d.toFixed(2)}Å apart, similar radius and direction from ${env.focus}`,
      rule: 'flip candidate: same element, mutual distance in [0.9, 3.0] Å, |radius difference| < 1.2 Å, vector angle < 40°',
      threshold: `mutual distance ${p.d.toFixed(2)} Å`,
    })
  })

  // 置信度：按"风险类别是否存在"聚合（同类别多个实例只计一次，避免重复实例过度压低置信度）。
  const seenKinds = new Set<string>()
  let severeKinds = 0, warnKinds = 0, noticeKinds = 0
  for (const f of flags) {
    const key = `${f.kind}:${f.severity}`
    if (seenKinds.has(key)) continue
    seenKinds.add(key)
    if (f.severity === 'severe') severeKinds++
    else if (f.severity === 'warn') warnKinds++
    else noticeKinds++
  }
  const confidence = Math.max(0, Math.min(1, 1 - 0.35 * severeKinds - 0.15 * warnKinds - 0.05 * noticeKinds))

  const attention = renderAttention(env, flags)
  return { confidence, flags, attention }
}

/** 两个分数坐标之间的最小周期距离（Å，PBC 最近镜像）。避免把分数坐标当 Å（docs/40 #H4）。 */
function fracDistÅ(a: FracCoord, b: FracCoord, cell: FocusEnvironment['cell']): number {
  const lat = buildLattice(cell)
  const ca = fracToCart(a, lat)
  let best = Infinity
  // 最小镜像：b 的 27 个平移副本里找离 ca 最近的
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) {
      for (let k = -1; k <= 1; k++) {
        const cb = fracToCart({ x: b.x + i, y: b.y + j, z: b.z + k }, lat)
        const d = Math.hypot(ca.x - cb.x, ca.y - cb.y, ca.z - cb.z)
        if (d < best) best = d
      }
    }
  }
  return best
}

/**
 * 检测"可翻转/构象无序"候选：同一原子的两个替代位点（同一焦点配位球内的同元素原子，距离在
 * [0.9, 3.0]Å，且**到焦点的半径相近、方向近似（同侧）**），而非两个独立的配位原子。
 *
 * 修复（docs/40 #H4 + #H4b）：
 *  - #H4：此前的 `Math.hypot(frac 差值...)` 是**分数坐标距离**却拿去与 Å 阈值比较 → 真实 0.9-3.0Å
 *    翻转的分数差仅 0.04-0.12（被误排除），相距数十 Å 反而被误报。现用 `fracDistÅ` 转真实 Å 距离。
 *  - #H4b：原判据"同元素 + 距离[0.9,3.0]"太宽——两个**独立**但相近的同元素配体（如同一金属的两个
 *    对称配体氧，相距 1.6Å）也会被误判为翻转。补上"到焦点半径相近 + 方向同侧"两个约束：真正的
 *    构象/翻转位点是同一配位原子绕焦点的两个取向，其相对焦点的**半径差小**且**向量夹角小**。
 */
function findFlipCandidates(env: FocusEnvironment): { a: string; b: string; d: number }[] {
  const out: { a: string; b: string; d: number }[] = []
  const pool = [...env.qpeaks, ...env.neighbors]
  // 焦点直角坐标（env.cart 已是）作为原点
  const lat = buildLattice(env.cell)
  const focus = env.cart
  const seen = new Set<string>()
  // 半径相近阈值（Å）与方向夹角阈值（度）：翻转位点半径差 <1.2Å、夹角 <40°
  const RAD_TOL = 1.2
  const ANG_TOL = 40 * Math.PI / 180
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const a = pool[i], b = pool[j]
      if (a.element !== b.element) continue
      // 真实距离（PBC 最小镜像）
      const d = fracDistÅ(a.frac, b.frac, env.cell)
      if (!Number.isFinite(d) || d < 0.9 || d > 3.0) continue
      // 到焦点半径相近：|ra - rb| 小（同一配位球的替代位点）
      if (Math.abs(a.dist - b.dist) > RAD_TOL) continue
      // 到焦点方向同侧：a、b 相对焦点的向量夹角小
      const va = { x: fracToCart(a.frac, lat).x - focus.x, y: fracToCart(a.frac, lat).y - focus.y, z: fracToCart(a.frac, lat).z - focus.z }
      const vb = { x: fracToCart(b.frac, lat).x - focus.x, y: fracToCart(b.frac, lat).y - focus.y, z: fracToCart(b.frac, lat).z - focus.z }
      const na = Math.hypot(va.x, va.y, va.z), nb = Math.hypot(vb.x, vb.y, vb.z)
      if (na < 1e-9 || nb < 1e-9) continue
      const cos = (va.x * vb.x + va.y * vb.y + va.z * vb.z) / (na * nb)
      const ang = Math.acos(Math.max(-1, Math.min(1, cos)))
      if (ang > ANG_TOL) continue  // 方向不同侧 → 是独立配体，非翻转位点
      const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ a: a.id, b: b.id, d })
    }
  }
  return out
}

/** 生成面向 LLM 的英文提示（运行时文本，英文化约定）。
 * docs/49 §3.2/§6.2：这里是 verdict 通道——只陈述"分类来自哪条规则"，不带祈使句
 * （"do NOT…" 之类已移除）；化学/成键判断由 LLM 依据 flags 里的数据 + 阈值自行做。 */
function renderAttention(env: FocusEnvironment, flags: RiskFlag[]): string {
  if (flags.length === 0) {
    return `Focus ${env.focus} (${env.element}): no risk flags (no Q-peak / weak-contact / flip-candidate triggered).`
  }
  const lines: string[] = [`Focus ${env.focus} (${env.element}): ${flags.length} rule-based flag(s). Classifications below are program heuristics with thresholds; raw distances are in the focus data.`]
  for (const f of flags) {
    const ruleNote = {
      'incomplete-ligand': 'trigger: unassigned Q-peak within coordination reach — the model may be missing atoms there',
      'solvent-contact': 'classification "weak contact": distance exceeds the covalent bond cutoff but lies within the vdW-sum cutoff; bond vs non-bond is not decided by this program',
      'conformation-disorder': 'classification "flip candidate": two same-element sites match the alternative-position geometry rule; they may also be two independent atoms',
    }[f.kind]
    const th = f.threshold ? ` threshold: ${f.threshold}.` : ''
    lines.push(`  [${f.kind}] ${f.detail}. ${ruleNote}.${th}`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 延拓可靠性评估（基于 BondedFragment）——补 docs/34 §1.3/1.4 "连接语义"
// ---------------------------------------------------------------------------

export interface ExtendReliability {
  /** 0-2：该片段是"悬垂端(0) / 中间桥连(1)" 或者是环(2)。用于区分取代基 vs 构筑块 */
  connectivity: 'pendant' | 'bridging' | 'ring'
  /** 该片段对外连接数（其余 frontier 原子数） */
  externalConnections: number
  /** 可靠性标记（缺配体/无序候选/溶剂） */
  flags: RiskFlag[]
  confidence: number
  attention: string
}

/**
 * 评估延拓片段：统计其对拓扑的"对外连接数"，判定它是悬垂取代基（1 个对外连接）、
 * 桥连构筑块（≥2 个对外连接）、还是自闭合环（0 个对外连接且含环）。
 * 对外连接 = `fragment.frontierCount`（在 maxDepth 且仍有集合外邻居的边界原子数）。
 */
export function assessExtendReliability(frag: BondedFragment): ExtendReliability {
  // connectivity：若含闭合环 → 'ring'；否则按对外**键**数（docs/35 §4.2 连接位点精确计数）：
  //   externalBonds==1 → 悬垂取代基；≥2 → 桥连构筑块。用 externalBonds 而非 frontierCount（原子数，
  //   一个边界原子连多个外部片段时 frontierCount 会低估）。
  const hasRing = frag.rings.length > 0
  const ext = frag.externalBonds
  const connectivity = hasRing ? 'ring' : ext <= 1 ? 'pendant' : 'bridging'

  const flags: RiskFlag[] = []
  // 若悬垂端有极端连接（如 0 但截断）→ 可能是被截断的桥连端
  if (frag.truncated && fragmentMetalNearby(frag)) {
    flags.push({ kind: 'incomplete-ligand', severity: 'notice', detail: `extend of ${frag.focus} truncated at depth ${frag.maxDepth} near a metal — ligand may continue beyond the metal node` })
  }
  // 若片段里含 Q 峰 → 未标定原子（延拓键图已排除 Q 峰，但 atoms 里可能有）
  const qInFrag = frag.atoms.filter((a) => a.isQpeak)
  if (qInFrag.length > 0) {
    flags.push({ kind: 'incomplete-ligand', severity: 'warn', detail: `${qInFrag.map((a) => a.id).join(',')} still unassigned Q-peak(s) in fragment` })
  }

  const confidence = Math.max(0, Math.min(1, 1 - 0.15 * flags.length))
  const attention = renderExtendAttention(frag, connectivity, ext, flags)
  return { connectivity, externalConnections: ext, flags, confidence, attention }
}

/** 判断片段是否邻近金属（对外 frontier 是否有金属原素）——用于提示"配体可能穿过金属节点"。 */
function fragmentMetalNearby(frag: BondedFragment): boolean {
  return frag.atoms.some((a) => ['Cu', 'Zn', 'Fe', 'Co', 'Ni', 'Mn', 'Cd', 'Mo', 'W', 'Pt', 'Au', 'Ag', 'Pb', 'U', 'Ca', 'Na', 'Mg', 'Al', 'Li', 'K', 'Zr', 'Ti', 'V'].includes(a.element))
}

function renderExtendAttention(frag: BondedFragment, connectivity: ExtendReliability['connectivity'], ext: number, flags: RiskFlag[]): string {
  const head = connectivity === 'ring'
    ? `Extend from ${frag.focus} closes a ${frag.rings[0]?.size ?? '?'}-membered ring (${frag.rings[0]?.atomIds.join(' ') || ''}).`
    : connectivity === 'bridging'
      ? `Extend from ${frag.focus} is a bridging building block (${ext} external connection(s) to other fragments).`
      : `Extend from ${frag.focus} is a pendant substituent (${ext} external connection(s)).`
  if (flags.length === 0) return head
  const body = flags.map((f) => `  [${f.kind}] ${f.detail}.`).join('\n')
  return `${head}\n${body}`
}
