/**
 * shape-classify.ts —— 双模式几何置信组装（纯 TS 零依赖）。
 *
 * 把几何置信识别引擎（docs/29 §2）串成统一接口：
 *   - centered(有中心原子)：配位化合物/金属节点 → CSoM(C_n) 对称性归属 + CShM 参考
 *   - acyclic(无中心原子)：有机分子/团簇 → Cremer-Pople 环构象 + 内坐标官能团
 *
 * 设计（docs/29 §2.1）：两者共享"归一化+对称/形状判断"核心，输出统一置信度 + 最匹配类型。
 * 主方法：CSoM（docs/30，无参考/自动主轴/J-T）；CShM/Cremer-Pople/内坐标作补充。
 */

import type { CartCoord } from './geometry.ts'
import { csomCN, type Vec3 } from './csom.ts'
import { calcRingPucker } from './pucker.ts'
import { internalConfidence, carboxylConfidence, type IdealInternal } from './fragment-metric.ts'

export type ClassifyMode = 'centered' | 'acyclic'

export interface CoordinationMatch {
  mode: 'centered'
  /** 最匹配点群（C_n 的 n / 或 CSoM 最小者） */
  bestPointGroup: string
  /** 各候选点群的 CSoM 值（越小越对称） */
  csomByGroup: Record<string, number>
  /** 最佳主轴 */
  axis: Vec3
  /** 置信度 [0,1]（基于 CSoM 排序 + 归一化） */
  confidence: number
  /** 配位数 */
  cn: number
}

export interface RingMatch {
  mode: 'acyclic'
  kind: 'ring'
  conformation: string
  pucker: ReturnType<typeof calcRingPucker>
  confidence: number
}

export interface FragmentMatch {
  mode: 'acyclic'
  kind: 'fragment'
  /** 最匹配官能团类型（如 carboxyl） */
  fragmentType: string
  confidence: number
  bondDev: number
  angleDev: number
  planeDev: number
}

export type StructureMatch = CoordinationMatch | RingMatch | FragmentMatch

/** 供 CSoM 评估的候选点群（常见配位对称性） */
export const COORDINATION_POINT_GROUPS: { name: string; n: number }[] = [
  { name: 'C2', n: 2 },
  { name: 'C3', n: 3 },
  { name: 'C4', n: 4 },
  { name: 'C5', n: 5 },
  { name: 'C6', n: 6 },
  { name: 'C8', n: 8 },
]

/** 配位对称性置信度阈值表（借鉴 tobacco `SYMMETRY_TOL`：CN 越高越宽松，CN2=0.10...CN12=0.60）。
 * sigma 用于 `symConf = exp(-bestV / sigma)`，CN 高时配位数大、天然更易偏离理想对称，需更宽松。
 * 表驱动：无匹配 CN 时回退默认 sigma=1。 */
export const SYMMETRY_TOL: Record<number, number> = { 2: 0.10, 3: 0.12, 4: 0.35, 5: 0.25, 6: 0.45, 7: 0.35, 8: 0.40, 9: 0.60, 10: 0.60, 12: 0.60 }
function symmetryTolForCN(cn: number): number {
  return SYMMETRY_TOL[cn] ?? 1.0
}

/**
 * centered 模式：配位化合物对称性归属。
 * @param center 中心原子坐标（金属）
 * @param ligands 配体/配位原子坐标（第一配位球）
 * @param opts 可选：要评估的点群、置信度缩放；配体数上限（默认 12，解除此前 ≤8 硬上限）
 */
export function classifyCoordination(
  center: CartCoord,
  ligands: CartCoord[],
  opts: { pointGroups?: { name: string; n: number }[]; sigma?: number; maxLigands?: number } = {},
): CoordinationMatch {
  const groups = opts.pointGroups ?? COORDINATION_POINT_GROUPS
  const sigma = opts.sigma ?? symmetryTolForCN(ligands.length)
  const maxLigands = opts.maxLigands ?? 12
  // 相对中心置中；配体数上限默认 12（Zr/Ce 高配位节点可达 8-12，解除此前 ≤8 硬上限）。
  const Q: CartCoord[] = ligands
    .map((l) => ({ x: l.x - center.x, y: l.y - center.y, z: l.z - center.z }))
    .sort((a, b) => (a.x*a.x + a.y*a.y + a.z*a.z) - (b.x*b.x + b.y*b.y + b.z*b.z))
    .slice(0, maxLigands)
  // 各点群 CSoM
  const csomByGroup: Record<string, number> = {}
  let best: { name: string; n: number; value: number; axis: Vec3 } | null = null
  for (const g of groups) {
    const { value, axis } = csomCN(Q, g.n)
    csomByGroup[g.name] = value
    if (!best || value < best.value) best = { name: g.name, n: g.n, value, axis }
  }
  const bp = best ?? { name: 'C2', n: 2, value: 0, axis: [0, 0, 1] as Vec3 }
  // 置信度：基于最佳 CSoM 值（越小越对称）+ 与第二小的对比
  const sorted = Object.entries(csomByGroup).sort((a, b) => a[1] - b[1])
  const bestV = bp.value
  const secondV = sorted.length >= 2 ? sorted[1][1] : bestV
  // 对称性置信度 = 最佳点群的 CSoM 越小越 1；区分度 = 最佳 vs 次佳 差距
  const symConf = Math.exp(-bestV / sigma)
  const sepConf = secondV > 1e-9 ? Math.min(1, (secondV - bestV) / secondV) : 0.5
  const confidence = Math.max(0, Math.min(1, 0.6 * symConf + 0.4 * sepConf))
  return { mode: 'centered', bestPointGroup: bp.name, csomByGroup, axis: bp.axis, confidence, cn: ligands.length }
}

/**
 * acyclic 模式：环构象（Cremer-Pople）。
 * @param ringAtoms 环原子按连接顺序（N=5/6）
 */
export function classifyRing(ringAtoms: CartCoord[]): RingMatch {
  const pucker = calcRingPucker(ringAtoms)
  return { mode: 'acyclic', kind: 'ring', conformation: pucker.conformation, pucker, confidence: pucker.confidence }
}

/**
 * acyclic 模式：开链官能团/片段（内坐标置信度）。
 * @param atoms 片段原子坐标（顺序对应 ideal 索引）
 * @param ideal 理想内坐标（羧基/羰基/吡啶等）
 */
export function classifyFragment(atoms: CartCoord[], ideal: IdealInternal, fragmentType = 'fragment'): FragmentMatch {
  const r = internalConfidence(atoms, ideal)
  return { mode: 'acyclic', kind: 'fragment', fragmentType, confidence: r.confidence, bondDev: r.bondDev, angleDev: r.angleDev, planeDev: r.planeDev }
}

/** 便捷：carboxyl 官能团分类 */
export function classifyCarboxyl(ca: CartCoord, oDouble: CartCoord, oSingle: CartCoord, extra?: CartCoord): FragmentMatch {
  const r = extra ? carboxylConfidence(ca, oDouble, oSingle, extra) : carboxylConfidence(ca, oDouble, oSingle)
  return { mode: 'acyclic', kind: 'fragment', fragmentType: 'carboxyl', confidence: r.confidence, bondDev: r.bondDev, angleDev: r.angleDev, planeDev: r.planeDev }
}
