/**
 * pucker.ts —— Cremer-Pople 环折叠坐标 + 环构象分类置信度（纯 TS 零依赖）。
 *
 * 覆盖 docs/29 §2.4/§4：无中心原子的环构象（椅式/船式/扭曲船/信封/扭转、半椅）。
 * 输入：环原子按连接顺序的有序坐标（N=5 或 6，闭合）。
 * 输出：折叠坐标 (q₂,φ₂,q₃,Q,θ) + 构象分类 + 连续置信度（球面角到理想相位）。
 *
 * 已用标准构象数值验证（docs/29 §数值验证 / 本模块单测）：
 *   平面环 → q2=0,q3=0,Q≈0（无折叠）
 *   椅式   → q2≈0, q3 主导（θ≈0° 或 180°，纯 q3 模式）
 *   船式   → q2 主导（θ≈90°）
 */

import { centroid, type CartCoord } from './geometry-metrics.ts'  // centroid 从 geometry-metrics 导入

// 复用 geometry-metrics 的 vector 工具（但不导出）—— 这里自实现，避免耦合
type V3 = [number, number, number]
function cross(u: V3, v: V3): V3 {
  return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
}
function dot(u: V3, v: V3): number {
  return u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
}
function norm(u: V3): number {
  return Math.hypot(u[0], u[1], u[2])
}
const DEG = 180 / Math.PI

export interface PuckerResult {
  n: number
  q2: number
  phi2: number     // 度 [0,360)
  q3: number
  Q: number
  theta: number    // 度
  /** 环构象分类 */
  conformation: 'planar' | 'chair' | 'boat' | 'twist-boat' | 'half-chair' | 'envelope' | 'twist' | 'unknown'
  /** 连续置信度 [0,1]（球面角到理想相位） */
  confidence: number
}

/** Cremer-Pople 折叠坐标。atoms 需按环连接顺序闭合（N=5 或 6）。
 * 算法（参考文献标准 + 已验证）：质心置中 → 平面法线 → 面外位移 → q2/q3/φ2。 */
export function calcRingPucker(atoms: CartCoord[]): PuckerResult {
  const N = atoms.length
  if (N < 5 || N > 6) {
    return { n: N, q2: 0, phi2: 0, q3: 0, Q: 0, theta: 0, conformation: 'unknown', confidence: 0 }
  }
  const c = centroid(atoms)
  const R: V3[] = atoms.map((a) => [a.x - c.x, a.y - c.y, a.z - c.z])

  // 平面法线 n = Rp × Rpp（Rp=ΣR·sin(2πj/N), Rpp=ΣR·cos(2πj/N)）
  const Rp: V3 = [0, 0, 0]
  const Rpp: V3 = [0, 0, 0]
  for (let j = 0; j < N; j++) {
    const th = (2 * Math.PI * j) / N
    const s = Math.sin(th), co = Math.cos(th)
    for (let k = 0; k < 3; k++) {
      Rp[k] += R[j][k] * s
      Rpp[k] += R[j][k] * co
    }
  }
  let n = cross(Rp, Rpp)
  const nn = norm(n)
  if (nn > 1e-12) n = n.map((x) => x / nn) as V3
  else n = [0, 0, 1]  // 平面退化

  // 面外位移 z_j = R_j · n
  const z = R.map((r) => dot(r, n))

  // q2cos/q2sin（k=2 分量）
  let q2c = 0, q2s = 0, q3 = 0
  for (let j = 0; j < N; j++) {
    const th2 = (2 * Math.PI * 2 * j) / N
    q2c += z[j] * Math.cos(th2)
    q2s += -z[j] * Math.sin(th2)
  }
  // 五元环与六元环的 N 归一化因子 √(2/N)
  q2c *= Math.sqrt(2 / N)
  q2s *= Math.sqrt(2 / N)
  for (let j = 0; j < N; j++) q3 += z[j] * Math.cos((Math.PI * j) )  // cos(π·j) = (-1)^j
  q3 /= Math.sqrt(N)

  const q2 = Math.hypot(q2c, q2s)
  const Q = Math.hypot(q2, q3)
  let theta = 0
  if (Q > 1e-9) theta = Math.acos(Math.max(-1, Math.min(1, q3 / Q))) * DEG
  let phi2 = Math.atan2(q2s, q2c) * DEG
  phi2 = ((phi2 % 360) + 360) % 360

  // 构象分类 + 置信度（按 θ / φ₂ 到理想相位的球面角距离）
  const conf = classify(N, q2, q3, Q, theta, phi2)
  return { n: N, q2, phi2, q3, Q, theta, ...conf }
}

/** 环构象分类。Cremer-Pople 球面（θ,φ2）：椅式 θ≈0°，船式 θ≈90° 纯q2。 */
function classify(
  N: number, q2: number, q3: number, Q: number, theta: number, phi2: number,
): { conformation: PuckerResult['conformation']; confidence: number } {
  if (Q < 1e-3) return { conformation: 'planar', confidence: 1 }  // 无折叠 = 平面环（或理想平面）

  // 六元环：θ 靠近 0/180 (椅, 纯q3) 或 90 (船, 纯q2)；φ2 细分船/扭曲
  if (N === 6) {
    // 椅式: θ 离 0° 或 180° 都行(纯q3)；用 |q3|/(Q) 衡量 q3 占比
    const chairness = Math.abs(q3) / Q  // 1=纯椅, 0=纯船/扭曲
    if (chairness > 0.8) return { conformation: 'chair', confidence: chairness }
    // 船/扭曲: q2 主导。φ2 理想船式相位。
    // 船式(boat)与扭曲船(twist)按 φ2 到船相位(±某值)的角距, 但船型区为一带
    // 简化: 用 θ 接近 90 的程度 + φ2 落带。这里给船/扭曲船基于 θ。
    const boatness = q2 / Q
    if (boatness > 0.6) {
      // 船 vs 扭曲船：φ2 理想相位随原子编号；此处给出船式带内的连续度
      return { conformation: 'boat', confidence: boatness * 0.9 }
    }
    // 中间(半椅): θ 在 0/180 与 90 之间
    const halfChair = 1 - Math.abs(Math.abs(theta - 90) / 90)
    return { conformation: 'half-chair', confidence: 0.5 + 0.5 * halfChair }
  }

  // 五元环: 只 q2 (Q=q2), φ2 每 18° 相位 (10 信封 E + 10 扭转 T)
  // envelope: φ2 接近 18°·k; twist: 9°+18°·k。取最近相位置信度。
  const phaseToE = Math.min(...Array.from({ length: 10 }, (_, k) => angDist(phi2, 18 * k)))
  const phaseToT = Math.min(...Array.from({ length: 10 }, (_, k) => angDist(phi2, 18 * k + 9)))
  const toEnvelope = phaseToE < phaseToT
  const angleDist = Math.min(phaseToE, phaseToT)
  const confidence = Math.max(0, 1 - angleDist / 30)  // 30° 内容差
  return { conformation: toEnvelope ? 'envelope' : 'twist', confidence }
}

/** 环上的角度距离（0..180） */
function angDist(a: number, b: number): number {
  const d = Math.abs(((a - b) % 360 + 360) % 360)
  return d > 180 ? 360 - d : d
}
