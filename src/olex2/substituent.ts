/**
 * substituent.ts —— 悬垂官能团/取代基识别（纯 TS 零依赖）。docs/34 §1.4 + §3.2 落地。
 *
 * 动机：现有系统只识别"羧基（C 连 ≥2 O 的键计数启发式，structure.ts findCarboxyls）"，
 * 且在被截断的悬垂场景会漏检。本模块补充**系统性识别悬垂官能团**：
 *   甲基(-CH₃)、氨基(-NH₂)、硝基(-NO₂)、羟基(-OH)、巯基(-SH)、卤素(-F/-Cl/-Br/-I)、腈基(-C≡N)、
 *   羧基(-COOH，含被截断残余)。
 *
 * 匹配思路与现有模块**保持一致**（docs/37 统一哲学）：
 *   - **键长表驱动**（同 `bondAnomalies` 的 allStd 表）：标准键长 + 偏差 |d−std|/std；
 *   - **多证据合成置信度**（同 `fragment-metric.ts` 的 `internalConfidence`）：键长偏差 + H 计数符合度
 *     → `confidence = exp(-e)`，e 为加权归一化偏差，clamp [0,1]；
 *   - **"端基"找法**（同 `assessExtendReliability.pendant` 语义）：主干原子的一条重键通往的小原子组
 *     （非环、不与主干他处重连）= 端基。端基原子数 ≤ 4，识别整个端基而非单原子。
 *
 * 覆盖面：平面（羧基/硝基/腈）+ 立体（甲基/氨基/羟基/巯基/卤素）；不依赖 RDKit（零依赖）。
 */

import type { CartCoord } from './geometry.ts'
import { symbolFromLabel } from './elements.ts'

// ---------------------------------------------------------------------------
// 输入 / 输出类型
// ---------------------------------------------------------------------------

export interface SubAtom {
  id: string
  element: string
  cart: CartCoord
  isQpeak: boolean
}

export interface SubBond {
  a: string
  b: string
  dist: number
  aromatic: boolean
}

export interface Substituent {
  id: string
  kind: string               // methyl/amino/nitro/hydroxyl/thiol/halo/cyano/carboxyl/other-pendant
  /** 端基原子 id（含端原子 + 其端基内伙伴；不含主干） */
  atomIds: string[]
  /** 端基的核心原子（如甲基 C、氨基 N、硝基 N） */
  pendantAtom: string
  element: string
  /** 挂在哪个主干原子上的描述 */
  attachAtom: string
  bondDev: number            // 键长偏差（Å）
  hMatch: number             // H 计数符合度 [0,1]
  confidence: number
  /** 面向 LLM 的英文描述 */
  description: string
}

// ---------------------------------------------------------------------------
// 标准键长（与 structure.ts bondAnomalies 的 allStd 对齐）
// ---------------------------------------------------------------------------

const STD_BOND: Record<string, number> = {
  'C-C': 1.54, 'C=C': 1.34, 'C#N': 1.16, 'C-N': 1.47, 'C=N': 1.28,
  'C-O': 1.43, 'C=O': 1.23, 'O-H': 0.97, 'N-H': 1.01, 'S-H': 1.34, 'C-H': 1.09,
  'C-F': 1.35, 'C-Cl': 1.77, 'C-Br': 1.94, 'C-I': 2.14, 'N-O': 1.41, 'N=O': 1.21,
}
function stdKey(a: string, b: string, aromatic: boolean): string {
  if (aromatic) return `${[a, b].sort().join('-')}`
  // 双键标记：键长接近 C=C → 用 C=C；否则单键
  return `${[a, b].sort().join('-')}`
}
function stdBond(a: string, b: string, dist: number): number {
  const k = `${[a, b].sort().join('-')}`
  let s = STD_BOND[k]
  // 双键近似：若明显短于单键
  const single = STD_BOND[k]
  if (single) {
    if (k === 'C-C' && dist < 1.38) s = STD_BOND['C=C']
    if (k === 'C-N' && dist < 1.30) s = STD_BOND['C=N']
  }
  return s ?? single ?? 1.5
}

// ---------------------------------------------------------------------------
// 主函数
// ---------------------------------------------------------------------------

/**
 * 识别悬垂官能团/取代基。主干原子（重原子度数 ≥2）的偏置为 "端基" 识别。
 * 端基 = 从主干的一条重键出发，沿键连到的小原子组（非环、不与主干他处重连、原子数 ≤ 6）。
 * 对每个端基按其原子组成 → 官能团归属。
 *
 * @param atoms 原子列表（已无序归并）
 * @param bonds 键列表（含键长 + 芳香标记）
 * @returns 识别到的取代基列表（有序）
 */
export function identifySubstituents(atoms: SubAtom[], bonds: SubBond[]): Substituent[] {
  const atomById = new Map(atoms.map((a) => [a.id, a]))
  // 邻接（重原子；H 单独计数）
  const adj = new Map<string, { id: string; element: string; dist: number; aromatic: boolean }[]>()
  const add = (a: string, b: string, d: number, ar: boolean) => {
    if (!adj.has(a)) adj.set(a, [])
    if (!adj.has(b)) adj.set(b, [])
    const ea = atomById.get(a)?.element ?? '?', eb = atomById.get(b)?.element ?? '?'
    if (ea === 'H' || eb === 'H') return  // H 不进入重邻接（单独用 id 计数）
    adj.get(a)!.push({ id: b, element: eb, dist: d, aromatic: ar })
    adj.get(b)!.push({ id: a, element: ea, dist: d, aromatic: ar })
  }
  for (const b of bonds) add(b.a, b.b, b.dist, b.aromatic)

  const deg = (id: string) => (adj.get(id) ?? []).length
  const heavyNbrs = (id: string) => (adj.get(id) ?? [])
  const hCount = (id: string) => atomById.get(id)?.element === 'H' ? 0 : countH(id, bonds, atomById)

  const out: Substituent[] = []
  const seen = new Set<string>()  // 防同一端基重复

  // 遍历所有"主干原子"（重度 ≥2），它的每条通往外部的重键可能是端基起点。
  // 已纳入某端基的原子（如硝基的 N/O）在 seen 中，跳过，避免把端基内的原子再当主干。
  for (const at of atoms) {
    if (at.isQpeak || at.element === 'H') continue
    if (seen.has(at.id)) continue   // 已是某端基的一部分
    // 只从"有悬垂分支"的原子出发（度数 ≥3，如苯环上连取代基的 C 连 2 环邻 + 1 取代基）。
    // 度数=2 的"骨架/环"中间原子不会有悬垂端基，若当主干会误把环成员当端基（误报 aliphatic-carbon）。
    if (deg(at.id) < 3) continue
    for (const n of heavyNbrs(at.id)) {
      if (seen.has(n.id)) continue
      const ext = expandEndGroup(n.id, at.id, adj, atomById)
      if (!ext) continue
      // 端基必须是"不与主干他处连通"的独立小基（非环）。甲基 -CH3 的重原子只有 C 一个（H 不计入重邻接）。
      // 关键判据：端基原子到 attach 之外的非端基原子的**外键数**应为 0（否则端基与主干其它部分连通，
      // 如稠环边界/跨干臂）。端基内部的边（如硝基 O-N）不算。
      const ids = new Set(ext.atoms.map((a) => a.id))
      let external = 0
      for (const id of ids) {
        for (const nb of adj.get(id) ?? []) {
          if (nb.id === at.id || nb.id === n.id) continue   // 主干入键 + 端基核心（可能直连）
          if (ids.has(nb.id)) continue                       // 端基内部
          external++                                          // 连到主干其它/外部
        }
      }
      const conf = ext.atoms.length >= 1 && external === 0 &&
        // 端基必须是纯末端：除端基核心 n 外，其余原子度数应 ≤1（末端）。若端基内某原子度数 ≥2，
        // 说明端基会分叉成环/骨架延伸（如苯环片段），而非悬垂端基——排除。
        ext.atoms.every((a) => a.id === n.id || deg(a.id) <= 1) &&
        // 端基核心本身度数不能过大（≤4，如硝基 N 连 3、氨基 N 连 2；过大则非简单端基）
        deg(n.id) <= 4
      if (!conf) continue
      seen.add(n.id); for (const a of ext.atoms) seen.add(a.id)
      const ident = identifyEndGroup(ext, bonds, atomById, at.element)
      if (!ident) continue
      out.push({
        id: `sub-${out.length + 1}`, kind: ident.kind, atomIds: ext.atoms.map((a) => a.id),
        pendantAtom: n.id, element: atomById.get(n.id)?.element ?? '?', attachAtom: at.id,
        bondDev: ident.bondDev, hMatch: ident.hMatch, confidence: Math.round(ident.confidence * 100) / 100,
        description: renderDescription(ident.kind, n.id, at.id, atomById),
      })
    }
  }
  return out
}

function countH(id: string, bonds: SubBond[], atomById?: Map<string, SubAtom>): number {
  // 按元素判断（此前用标签前缀 startsWith('H')，会把 HF1(Hf)/HG1(Hg) 计成 H）。
  // 优先查元素表；无表时按 SHELX 标签约定取前缀元素（symbolFromLabel 用 118 元素表）。
  const isH = (atomId: string) => {
    const el = atomById?.get(atomId)?.element
    return el ? el === 'H' : symbolFromLabel(atomId) === 'H'
  }
  let c = 0
  for (const b of bonds) {
    if (b.a === id && isH(b.b)) c++
    if (b.b === id && isH(b.a)) c++
  }
  return c
}

interface EndGroup {
  atoms: SubAtom[]
  cyclic: boolean
}

/** 从端基起点做有限 BFS，取不与主干他处重连的小原子组。 */
function expandEndGroup(start: string, attach: string, adj: Map<string, { id: string; element: string; dist: number; aromatic: boolean }[]>, atomById: Map<string, SubAtom>): EndGroup | null {
  if (!atomById.has(start) || atomById.get(start)!.isQpeak) return null
  const visited = new Set<string>([start])
  const order = [start]
  const queue = [start]
  let cyclic = false
  while (queue.length) {
    const cur = queue.shift()!
    for (const n of adj.get(cur) ?? []) {
      if (n.id === attach) continue  // 主干是端基边界
      if (n.element === 'H') continue
      if (visited.has(n.id)) { cyclic = cyclic || order.includes(n.id); continue }
      if (order.length >= 6) break  // 端基上限
      visited.add(n.id); order.push(n.id); queue.push(n.id)
    }
  }
  // 端基 ≤ 6 原子；若触达主干其它原子则非端基（跳）
  const attachDegree = (adj.get(attach) ?? []).length
  const atoms = order
    .filter((id) => id !== attach)
    .map((id) => atomById.get(id)!)
    .filter((a) => a && !a.isQpeak)
  if (atoms.length === 0) return null
  return { atoms, cyclic }
}

interface EndGroupIdent { kind: string; bondDev: number; hMatch: number; confidence: number }

/** 对端基做官能团归属。 */
function identifyEndGroup(ext: EndGroup, bonds: SubBond[], atomById: Map<string, SubAtom>, attachEl: string): EndGroupIdent | null {
  const atoms = ext.atoms
  // 端基核心 = 挂主干的原子（第一个）
  const core = atoms[0]
  const el = core.element
  const h = countH(core.id, bonds, atomById)
  // 端基里各元素计数
  const count = (e: string) => atoms.filter((a) => a.element === e).length
  const nO = count('O'), nC = count('C')

  let kind: string
  let bondDev = 0
  let hMatch = 0

  if (el === 'C') {
    // C 端基
    if (nO >= 2) { kind = 'carboxyl'; bondDev = bondDevCore(core, 'O', bonds, atomById); hMatch = 1 }
    else if (nO === 1) { kind = 'carbonyl-or-ether'; bondDev = bondDevCore(core, 'O', bonds, atomById); hMatch = 0.5 }
    else if (h >= 3 && nC === 1) { kind = 'methyl'; bondDev = bondDevCore(core, 'C', bonds, atomById); hMatch = (h - 3) >= 0 ? 1 : 0.5 }
    else if (h === 0 && nC === 1) { kind = 'aliphatic-carbon'; bondDev = bondDevCore(core, 'C', bonds, atomById); hMatch = 0.8 }  // sp3 或烯/炔 C（无 H）
    else { kind = 'aliphatic-carbon'; bondDev = bondDevCore(core, 'C', bonds, atomById); hMatch = 0.6 }
  } else if (el === 'N') {
    if (nO >= 2) { kind = 'nitro'; bondDev = bondDevCore(core, 'O', bonds, atomById); hMatch = 1 }
    else if (h >= 2) { kind = 'amino'; bondDev = bondDevCore(core, 'N', bonds, atomById); hMatch = (h - 2) >= 0 ? 1 : 0.7 }
    else if (h === 0 && attachEl === 'C') { kind = 'cyano'; bondDev = bondDevCore(core, 'C', bonds, atomById); hMatch = 1 }  // N 端无 H 连主干 C → 腈/亚胺
    else { kind = 'amino'; bondDev = bondDevCore(core, 'N', bonds, atomById); hMatch = 0.6 }
  } else if (el === 'O') {
    kind = 'hydroxyl'; bondDev = bondDevCore(core, 'O', bonds, atomById); hMatch = h >= 1 ? 1 : 0.5
  } else if (el === 'S') {
    kind = 'thiol'; bondDev = bondDevCore(core, 'S', bonds, atomById); hMatch = h >= 1 ? 1 : 0.5
  } else if (['F', 'Cl', 'Br', 'I'].includes(el)) {
    kind = 'halo'; bondDev = bondDevCore(core, el, bonds, atomById); hMatch = 1
  } else {
    kind = 'other-pendant'; bondDev = 0; hMatch = 0.5
  }

  // 置信度：若端基含多种重元素杂化 → 降低；主要看 kind 判定的证据一致性
  const confidence = Math.max(0, Math.min(1, Math.exp(-bondDev / 0.15) * (0.4 + 0.6 * hMatch)))
  return { kind, bondDev, hMatch, confidence }
}

/** 端基核心原子到某伙伴原子的键长偏差。 */
function bondDevCore(core: SubAtom, partnerEl: string, bonds: SubBond[], atomById: Map<string, SubAtom>): number {
  let minDev = Infinity
  for (const b of bonds) {
    const aEl = atomById.get(b.a)?.element, bEl = atomById.get(b.b)?.element
    if (b.a === core.id && bEl === partnerEl) { const s = stdBond(core.element, partnerEl, b.dist); minDev = Math.min(minDev, Math.abs(b.dist - s) / s) }
    if (b.b === core.id && aEl === partnerEl) { const s = stdBond(partnerEl, core.element, b.dist); minDev = Math.min(minDev, Math.abs(b.dist - s) / s) }
  }
  return Number.isFinite(minDev) ? minDev : 0
}

/** 面向 LLM 的官能团描述。 */
function renderDescription(kind: string, pendant: string, attach: string, atomById: Map<string, SubAtom>): string {
  const names: Record<string, string> = {
    methyl: `methyl group (-CH3)`, amino: `amino group (-NH2)`, nitro: `nitro group (-NO2)`,
    hydroxyl: `hydroxyl group (-OH)`, thiol: `thiol group (-SH)`, halo: `halogen substituent`,
    cyano: `nitrile/cyano group (-C#N)`, carboxyl: `carboxylate (-COOH)`, 'carbonyl-or-ether': `carbonyl/ether O`,
    'amine-C': `amine-substituted C`, 'aliphatic-carbon': `aliphatic carbon`, 'other-pendant': `pendant group`,
  }
  return `${names[kind] ?? kind} attached to ${attach} (via ${pendant})`
}
