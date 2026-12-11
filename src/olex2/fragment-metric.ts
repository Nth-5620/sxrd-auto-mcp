/**
 * fragment-metric.ts —— 开链官能团/片段的内坐标置信度（纯 TS 零依赖）。
 *
 * 覆盖 docs/29 §2.5：无中心原子的开链官能团（羧基/羰基/吡啶/氨基）用
 * **内坐标偏差**（键长/键角/平面性 rmsd）算置信度，而非 CShM（CShM 只适
 * 配位多面体——有"中心+顶点"）。
 *
 * 理想几何来源：标准键长 + 理想键角 + 平面性（§2.5），非顶点表。
 * 置信度 = 1 − [w_bl·rmsd(键长) + w_ang·rmsd(键角) + w_pl·rmsd(平面性)]/σ，clamp [0,1]。
 */

import { angle, planeRMSD } from './geometry-metrics.ts'
import type { CartCoord } from './geometry.ts'

// re-export distance（carboxyl 需键长）—— 若 geometry-metrics 有则用，否则算
export function dist(a: CartCoord, b: CartCoord): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

/** 内坐标理想值（键长 Å / 键角 °）*/
export interface IdealInternal {
  /** 键长约束：{aIndex,bIndex,ideal} */
  bonds: { a: number; b: number; ideal: number }[]
  /** 键角约束：{aIndex,bIndex,cIndex,ideal}（a-b-c，中心 b） */
  angles: { a: number; b: number; c: number; ideal: number }[]
  /** 平面性：参与拟合平面的原子索引 */
  plane: number[]
}

/** 羧基 -COOH（C0, =O1, -O2, H3 或邻接C）。C0 双键 O1、单键 O2；O=C-O 角 120°；C0,O1,O2,+邻接 共面 */
export const CARBOXYL: IdealInternal = {
  bonds: [
    { a: 0, b: 1, ideal: 1.23 },  // C=O（双键）
    { a: 0, b: 2, ideal: 1.43 },  // C-O（单键）
  ],
  angles: [
    { a: 1, b: 0, c: 2, ideal: 120 },  // O=C-O
  ],
  plane: [0, 1, 2],   // C, =O, -O 共面
}

/** 羰基 C=O（C0,O1）—— 双键 + 邻接平面性（若 C0 有邻接给出） */
export const CARBONYL: IdealInternal = {
  bonds: [{ a: 0, b: 1, ideal: 1.23 }],
  angles: [],
  plane: [],
}

/** 吡啶环 N 邻接（N0 在环内，键角 C-N-C）—— 预留给环片段用内坐标校验 */
export const PYRIDINE_N: IdealInternal = {
  bonds: [],
  angles: [{ a: 0, b: 1, c: 2, ideal: 117 }],  // C-N-C 吡啶角
  plane: [0, 1, 2],
}

/** 内坐标置信度：给定片段原子坐标 + 理想参数，算 [0,1] 置信度。
 * @param atoms 片段坐标（顺序对 should 对应 ideal 里的索引）
 * @param ideal 理想内坐标（键长/键角/平面）
 * @param sigma 偏差尺度（Å 键长 / ° 键角 / Å 平面性 的容差，用于归一化）
 */
export function internalConfidence(
  atoms: CartCoord[],
  ideal: IdealInternal,
  sigma = { bond: 0.08, angle: 8, plane: 0.1 },
): { confidence: number; bondDev: number; angleDev: number; planeDev: number } {
  // 1) 键长偏差 rmsd
  let bondNum = 0, bondDev = 0
  for (const b of ideal.bonds) {
    if (b.a >= atoms.length || b.b >= atoms.length) continue
    const d = dist(atoms[b.a], atoms[b.b])
    const dev = Math.abs(d - b.ideal)
    bondNum += dev
    bondDev += dev * dev
  }
  bondDev = bondNum > 0 ? Math.sqrt(bondDev / ideal.bonds.length) : 0

  // 2) 键角偏差 rmsd
  let angleNum = 0, angleDev2 = 0
  for (const g of ideal.angles) {
    if (g.a >= atoms.length || g.b >= atoms.length || g.c >= atoms.length) continue
    const a = angle(atoms[g.a], atoms[g.b], atoms[g.c])
    const dev = Math.abs(a - g.ideal)
    angleNum += dev
    angleDev2 += dev * dev
  }
  const angleDev = angleNum > 0 ? Math.sqrt(angleDev2 / ideal.angles.length) : 0

  // 3) 平面性 rmsd
  const planeAtoms = ideal.plane.filter((i) => i < atoms.length).map((i) => atoms[i])
  const planeDev = planeAtoms.length >= 3 ? planeRMSD(planeAtoms) : 0

  // 归一化偏差 e = w_bl·(bondDev/σ.bond) + w_ang·(angleDev/σ.angle) + w_pl·(planeDev/σ.plane)
  const e = bondDev / sigma.bond + angleDev / sigma.angle + planeDev / sigma.plane
  // 置信度 = exp(-e)（e=0 时 1，e 越大越低）
  const confidence = Math.max(0, Math.min(1, Math.exp(-e)))
  return { confidence, bondDev, angleDev, planeDev }
}

/** 便捷：羧基置信度（给定 C,=O,-O 至少3个原子，理想值固定）
 * @param ca 羧基碳 (C0)
 * @param oDouble =O
 * @param oSingle -O
 * @param extra 可能共面的额外原子（如邻接 C，可选）
 */
export function carboxylConfidence(ca: CartCoord, oDouble: CartCoord, oSingle: CartCoord, extra?: CartCoord): ReturnType<typeof internalConfidence> {
  const atoms = [ca, oDouble, oSingle]
  if (extra) {
    // 把 extra 加入平面，但不改键长/角索引（C0,O1,O2 索引 0,1,2）
    const ideal: IdealInternal = {
      ...CARBOXYL,
      plane: [0, 1, 2, 3],
    }
    return internalConfidence([...atoms, extra], ideal)
  }
  return internalConfidence(atoms, CARBOXYL)
}
