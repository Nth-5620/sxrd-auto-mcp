/**
 * geometry-metrics.ts —— 几何基元（键角/二面角/平面性），纯 TS 零依赖。
 *
 * 这是"几何置信识别"（docs/29）的底层：羧基（键角+平面性）、环构象
 * （Cremer-Pople 需平面法线）、配位多面体（Kabsch 对齐）都依赖这些基元。
 * 现有 geometry.ts 只有坐标变换/距离/近邻（无角度/二面角/平面），本模块补齐。
 *
 * 输入统一用直角坐标 {x,y,z}（geometry.ts 的 CartCoord）。
 */

import type { CartCoord } from './geometry.ts'

/** 向量差 a→b */
function sub(a: CartCoord, b: CartCoord): [number, number, number] {
  return [a.x - b.x, a.y - b.y, a.z - b.z]
}

/** 点积 */
function dot(u: [number, number, number], v: [number, number, number]): number {
  return u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
}

/** 叉积 */
function cross(u: [number, number, number], v: [number, number, number]): [number, number, number] {
  return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
}

/** 向量模 */
function norm(u: [number, number, number]): number {
  return Math.hypot(u[0], u[1], u[2])
}

/** 弧度→度 */
const DEG = 180 / Math.PI

/** 键角 ∠abc（度）。a-b-c，中心 b。
 * 三点夹角公式：cos = (a-b)·(c-b) / (|a-b||c-b|)。 */
export function angle(a: CartCoord, b: CartCoord, c: CartCoord): number {
  const u = sub(a, b)
  const v = sub(c, b)
  const nu = norm(u), nv = norm(v)
  if (nu < 1e-9 || nv < 1e-9) return 0
  const cos = dot(u, v) / (nu * nv)
  return Math.acos(Math.max(-1, Math.min(1, cos))) * DEG
}

/** 二面角（度）。原子顺序 a-b-c-d，绕 b-c 键旋转。
 * 返回 (-180,180]。用原子的三个键向量求到 b-c 与 c-d 平面法线的有向夹角。
 * 实现：atoms 相对 b 置中，构造平面法线 n1 = (a-b)×(c-b)、n2 = (c-b)×(d-b)，
 * 二面角 = atan2( (n1×n2)·(c-b)/|c-b|, n1·n2 )。 */
export function dihedral(a: CartCoord, b: CartCoord, c: CartCoord, d: CartCoord): number {
  const b1 = sub(a, b)
  const b2 = sub(c, b)
  const b3 = sub(d, c)  // 用 c 为另一次原点
  const n1 = cross(b1, b2)
  const n2 = cross(b2, b3)
  const n1n = norm(n1), n2n = norm(n2)
  if (n1n < 1e-9 || n2n < 1e-9) return 0
  // n1/n2 归一
  const m1 = n1.map((x) => x / n1n) as [number, number, number]
  const m2 = n2.map((x) => x / n2n) as [number, number, number]
  const cosT = Math.max(-1, Math.min(1, dot(m1, m2)))
  // 有符号角度：n1×n2 沿 b2 方向的投影决定符号
  const s = cross(m1, m2)
  const sign = dot(s, b2) < 0 ? -1 : 1
  let ang = Math.acos(cosT) * DEG * sign
  // 归一到 (-180,180]
  if (ang > 180) ang -= 360
  if (ang <= -180) ang += 360
  return ang
}

/** 平面拟合 + 均方根偏差（rmsd，Å）。
 * 对一组原子拟合最佳平面（质心 + SVD 法向量），返回每个原子到平面的 rmsd。
 * 平面性越好 rmsd 越接近 0（芳香环/羧基共面应≈0）。
 * 用特征向量法替代完整 SVD：3×3 协方差矩阵的最小平特征值对应法向量（Jacobi 迭代）。 */
export function planeRMSD(atoms: CartCoord[]): number {
  if (atoms.length < 3) return 0
  const N = atoms.length
  // 质心
  const cen = { x: 0, y: 0, z: 0 }
  for (const a of atoms) { cen.x += a.x / N; cen.y += a.y / N; cen.z += a.z / N }
  // 协方差矩阵 M = Σ (p-c)(p-c)^T
  const M = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]
  for (const a of atoms) {
    const v = [a.x - cen.x, a.y - cen.y, a.z - cen.z]
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i][j] += v[i] * v[j]
  }
  // Jacobi 旋转求特征值/特征向量（对称 3×3）
  const { vec } = jacobiEigen(M)
  // 法向量 = 最小特征值对应的特征向量（最后 col 通常是近似；用最大特征值对应向量作为面内主轴，法向量 = 其余）
  // 更稳：最小特征值对应特征向量即法向量。jacobiEigen 返回 vec（每列为特征向量），取对应最小 eigval。
  return rmsdToPlane(atoms, cen, vec)
}

/** 给质心与正交基（vec 列为特征向量），找最小特征值方向做法向量，算 rmsd */
function rmsdToPlane(atoms: CartCoord[], cen: CartCoord, vec: number[][]): number {
  // vec 第 0 列对应最大特征值（Jacobi 排序），第 2 列对最小 → 法向量
  const nrmIdx = 2
  // 但需确认 vec 结构；为稳健，用三重积重合法向量
  const n = [vec[0][nrmIdx], vec[1][nrmIdx], vec[2][nrmIdx]] as [number, number, number]
  const nn = norm(n)
  if (nn < 1e-12) return 0
  const m = n.map((x) => x / nn) as [number, number, number]
  let sum = 0
  for (const a of atoms) {
    const d = dot([a.x - cen.x, a.y - cen.y, a.z - cen.z], m)
    sum += d * d
  }
  return Math.sqrt(sum / atoms.length)
}

/** 对称 3×3 矩阵的 Jacobi 特征分解（返回特征向量矩阵 vec，每列一特征向量）。
 * 重写自纯 JS 参考（自含，无依赖）。用于平面拟合找法向量。
 *
 * 关键约定（与 shape.ts 的 jacobiEigen 一致）：**按特征值降序重排 vec 列**——
 * vec 第 0 列 = 最大特征值(面内主轴)，第 2 列 = 最小特征值(法向量)。
 * 此前版本未排序，导致 `rmsdToPlane` 硬编码取第 3 列当法向量时列序随迭代而不确定，
 * 对倾斜平面的共面点集会算出错误 rmsd（docs/40 #H3，实测倾斜正六边形 rmsd=0.707 应为 0）。
 */
function jacobiEigen(A: number[][]): { values: number[]; vec: number[][] } {
  const n = 3
  // 拷贝 A，初始化 vec = I
  const a: number[][] = A.map((row) => [...row])
  const v: number[][] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const maxIter = 100
  for (let iter = 0; iter < maxIter; iter++) {
    // 找最大非对角元
    let p = 0, q = 1, max = Math.abs(a[0][1])
    const off = Math.abs(a[0][2])
    if (off > max) { max = off; p = 0; q = 2 }
    const off2 = Math.abs(a[1][2])
    if (off2 > max) { max = off2; p = 1; q = 2 }
    if (max < 1e-12) break
    const theta = 0.5 * Math.atan2(2 * a[p][q], a[q][q] - a[p][p])
    const c = Math.cos(theta), s = Math.sin(theta)
    // 对 a 做 Givens 旋转（对称）
    for (let k = 0; k < n; k++) {
      const akp = a[k][p], akq = a[k][q]
      a[k][p] = c * akp - s * akq
      a[k][q] = s * akp + c * akq
    }
    for (let k = 0; k < n; k++) {
      const apk = a[p][k], aqk = a[q][k]
      a[p][k] = c * apk - s * aqk
      a[q][k] = s * apk + c * aqk
    }
    // 更新特征向量
    for (let k = 0; k < n; k++) {
      const vkp = v[k][p], vkq = v[k][q]
      v[k][p] = c * vkp - s * vkq
      v[k][q] = s * vkp + c * vkq
    }
  }
  // 按特征值降序重排 vec 列：第 0 列=最大(面内)，第 2 列=最小(法向)。与 shape.ts 对齐。
  const idx = [0, 1, 2].sort((i, j) => a[j][j] - a[i][i])
  const values = idx.map((i) => a[i][i])
  const vec = v.map((row) => idx.map((i) => row[i]))
  return { values, vec }
}

/** 一组坐标的质心 */
export function centroid(atoms: CartCoord[]): CartCoord {
  const N = atoms.length || 1
  let x = 0, y = 0, z = 0
  for (const a of atoms) { x += a.x / N; y += a.y / N; z += a.z / N }
  return { x, y, z }
}
