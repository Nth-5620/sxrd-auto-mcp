/**
 * csom.ts —— Continuous Symmetry operation Measure（连续对称操作度量，CSoM），纯 TS。
 *
 * 方法学来源：
 *   Nielsen, V. R. M. & Sørensen, T. J. "Determining molecular structure, coordination
 *   geometry, and molecular symmetry using a continuous symmetry operation measure software."
 *   Nature Communications 16, 11122 (2025).  DOI: 10.1038/s41467-025-66054-7
 *
 *   论文比较 CSM / CShM / CSoM，指出 CSoM 不受另两种方法的限制（详见 docs/30 摸底报告）。
 *   作者在 GitHub（VRMNielsen）只公开了示例数据与 README，核心程序未开源；本模块按论文
 *   Eq.3 / Eq.4 自主实现，并用论文的 CN9 示例数据作真值基准验证。
 *   若在研究工作中使用本模块，请一并引用上述文献。
 *
 * 核心公式：
 *   SoM(Q, Ô) = ( Σ_k min_j |Q_k − ÔQ_j|² ) / Σ_k |Q_k − Q₀|² · 100/N   （Eq.3，原子置换最近邻匹配）
 *   CSoM(Q,G) = ( Σ_{s=1}^{N-1} SoM(Q, Ô_s) ) / (N−1)                    （Eq.4，对点群非恒等操作平均）
 *
 * 关键点（论文 ref.2）：需**自动搜索最佳主轴**——在旋转空间搜索使 CSoM 最小的
 * 主轴方向（分子坐标系 z' 对齐主对称轴）。本实现用球坐标网格 + 细化搜索。
 */

import type { CartCoord } from './geometry.ts'
import { vdot } from './shape.ts'  // 复用 shape.ts 的向量点积

export type Vec3 = [number, number, number]

/** 3×3 旋转矩阵（绕任意轴） */
function rotationMatrix(axis: Vec3, angleRad: number): number[][] {
  const n = vnorm(axis)
  if (n < 1e-12) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  const [x, y, z] = [axis[0] / n, axis[1] / n, axis[2] / n]
  const c = Math.cos(angleRad), s = Math.sin(angleRad), C = 1 - c
  return [
    [c + x * x * C, x * y * C - z * s, x * z * C + y * s],
    [y * x * C + z * s, c + y * y * C, y * z * C - x * s],
    [z * x * C - y * s, z * y * C + x * s, c + z * z * C],
  ]
}
function vnorm(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2])
}
function applyRot(v: Vec3, R: number[][]): Vec3 {
  return [
    R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2],
    R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2],
    R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2],
  ]
}

/** SoM（Eq.3）：单一对称操作 Ô 把结构 Q 变回自身的程度。原子置换用**匈牙利线性分配**精确匹配。
 * @param Q 质心置中的坐标（CartCoord[]）
 * @param R 对称操作的旋转矩阵
 * @param center 归一化参考点（形心 or 中心原子），默认质心
 */
export function soM(Q: CartCoord[], R: number[][], center?: CartCoord): number {
  const N = Q.length
  if (N === 0) return 0
  const Q0 = center ?? centroidCart(Q)
  const Qv: Vec3[] = Q.map((p) => [p.x - Q0.x, p.y - Q0.y, p.z - Q0.z])
  // 操作后的坐标
  const Qop: Vec3[] = Qv.map((p) => applyRot(p, R))
  // 成本矩阵 D[i][j] = 操作后点 i 到原始点 j 的距离平方
  const D: number[][] = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (_, j) => vdot(vsub(Qop[i], Qv[j]), vsub(Qop[i], Qv[j]))),
  )
  // 匈牙利线性分配：每个操作后点唯一匹配一个原始点（原子置换），求最小总成本
  const assign = hungarian(D)
  let num = 0
  for (let i = 0; i < N; i++) num += D[i][assign[i]]
  let den = 0
  for (const p of Qv) den += vdot(p, p)
  if (den < 1e-12) return 0
  return (100 * num) / (den * N)
}
function vsub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
function centroidCart(Q: CartCoord[]): CartCoord {
  const N = Q.length || 1
  let x = 0, y = 0, z = 0
  for (const a of Q) { x += a.x / N; y += a.y / N; z += a.z / N }
  return { x, y, z }
}

/** 匈牙利算法（矩形成本矩阵，N×N，求最小总成本的列分配）。
 * 返回 assign[r] = 第 r 行分配的列索引。纯 TS，无依赖。 */
export function hungarian(cost: number[][]): number[] {
  const n = cost.length
  if (n === 0) return []
  const INF = Number.MAX_SAFE_INTEGER
  const u = new Array(n + 1).fill(0)
  const v = new Array(n + 1).fill(0)
  const p = new Array(n + 1).fill(0)
  const way = new Array(n + 1).fill(0)
  for (let i = 1; i <= n; i++) {
    p[0] = i
    let j0 = 0
    const minv = new Array(n + 1).fill(INF)
    const used = new Array(n + 1).fill(false)
    do {
      used[j0] = true
      const i0 = p[j0]
      let delta = INF, j1 = -1
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j]
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0 }
        if (minv[j] < delta) { delta = minv[j]; j1 = j }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta }
        else minv[j] -= delta
      }
      j0 = j1
    } while (p[j0] !== 0)
    do {
      const j1 = way[j0]
      p[j0] = p[j1]
      j0 = j1
    } while (j0 !== 0)
  }
  const assign = new Array(n).fill(0)
  for (let j = 1; j <= n; j++) {
    if (p[j] !== 0) assign[p[j] - 1] = j - 1
  }
  return assign
}

/** K 阶旋转操作矩阵（绕 axis 转 360°/k · n，n=1..k-1），对称群 C_k。
 * 返回旋转操作矩阵列表（非恒等）。 */
export function rotationOps(axis: Vec3, k: number): number[][][] {
  const ops: number[][][] = []
  for (let n = 1; n < k; n++) {
    ops.push(rotationMatrix(axis, (2 * Math.PI * n) / k))
  }
  return ops
}

/** C_n 点群的对称操作列表（旋转 n 次单位）。 */
export function pointGroupCN(cn: number): number[][][] {
  // 对称操作在主轴 z 方向（需先搜索主轴再应用）
  // 返回绕 z 轴 C_n 的旋转操作矩阵（非恒等）
  return rotationOps([0, 0, 1], cn)
}

/** 主轴搜索：对候选旋转（欧拉角/球坐标）搜索使点群 CSoM 最小的主轴方向。
 * 返回最佳 z' 轴方向（单位向量）。
 * 实现：先把结构旋转（Rz），使主轴对齐 z，再在轴方向网格搜索。 */
export function searchPrincipalAxis(
  Q: CartCoord[],
  groupOps: (axis: Vec3) => number[][][],
): { axis: Vec3; som: number } {
  // 两级搜索：①粗网格(15°)找全局最优轴 ②精化(3°)在最优轴附近细搜。大幅提速且保留精度。
  let bestAxis: Vec3 = [0, 0, 1]
  let bestSom = Infinity
  for (const angleGrid of [15, 3]) {
    // 粗搜用全球；细搜仅在最优轴 ±(2×粗网格) 邻域
    const coarse = angleGrid === 15
    let thetaLo = 0, thetaHi = 90, phiLo = 0, phiHi = 360
    if (!coarse && bestSom < Infinity) {
      // 从粗搜最优轴提取 θ/φ，邻域 ±30°
      const bc = Math.acos(Math.max(-1, Math.min(1, bestAxis[2]))) * 180 / Math.PI
      const bphi = Math.atan2(bestAxis[1], bestAxis[0]) * 180 / Math.PI
      thetaLo = Math.max(0, bc - 30); thetaHi = Math.min(90, bc + 30)
      phiLo = bphi - 30; phiHi = bphi + 30
    }
    for (let theta = thetaLo; theta <= thetaHi; theta += angleGrid) {
      for (let phi = phiLo; phi <= phiHi; phi += angleGrid) {
        // 环绕 φ 处理越界
        const axis: Vec3 = [
          Math.sin((theta * Math.PI) / 180) * Math.cos((phi * Math.PI) / 180),
          Math.sin((theta * Math.PI) / 180) * Math.sin((phi * Math.PI) / 180),
          Math.cos((theta * Math.PI) / 180),
        ]
        const ops = groupOps(axis)
        let sum = 0
        for (const R of ops) sum += soM(Q, R)
        const avg = ops.length ? sum / ops.length : 0
        if (avg < bestSom) { bestSom = avg; bestAxis = axis }
      }
    }
  }
  return { axis: bestAxis, som: bestSom }
}

/** CSoM（Eq.4）：对点群 G 全部非恒等对称操作平均。
 * 内部先做主轴搜索（自动确定分子坐标轴）。 */
export function cSoM(Q: CartCoord[], opCount: number): { value: number; axis: Vec3 } {
  if (Q.length === 0) return { value: 0, axis: [0, 0, 1] }
  // 主轴 + 点群操作（C_n 旋转）
  const groupOps = (axis: Vec3) => rotationOps(axis, opCount)
  const { axis } = searchPrincipalAxis(Q, groupOps)
  const ops = groupOps(axis)
  let sum = 0
  for (const R of ops) sum += soM(Q, R)
  const value = ops.length ? sum / ops.length : 0
  return { value, axis }
}

/** 便捷：对 C_n 点群输出 CSoM（n=1 恒等，无有效操作 → 0；n≥2） */
export function csomCN(Q: CartCoord[], n: number): { value: number; axis: Vec3 } {
  if (n < 2) return { value: 0, axis: [0, 0, 1] }
  return cSoM(Q, n)
}
