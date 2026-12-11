/**
 * shape.ts —— CShM(连续形状度量) 核心 + Harsh. 纯 TS 零依赖。
 *
 * 覆盖 docs/29 §1.1/§2.3/§3：配位多面体（有中心原子）的几何置信识别。
 * 三个 CShM 公式数值恒等，用最简形式 `CShM = 100·(1/N)Σ|p_i − s·R·p_ref_i|²`。
 * 前提：坐标先做"单位 RMS 距质心归一化" + 施加最优旋转 R(Kabsch) + 最优缩放 s。
 *
 * 模块结构：
 *   - vec/mat3 工具（点积/叉积/矩阵乘/转置）
 *   - jacobiEigen（对称 3×3 特征分解，供 SVD 与平面拟合）
 *   - svd3（3×3 一般矩阵 SVD：A = U·Σ·Vᵀ，U,V 正交）
 *   - kabschR（对 P≈Q 求最优旋转 R，行向量约定）
 *   - normalizeRMS（质心置中 + 单位 RMS 缩放）
 *   - cshm（给定 P 与参考 p_ref，算 CShM）
 *   - classifyCoordination（中心配体 → 各候选多面体 CShM 排序 → 置信度）
 */

import type { CartCoord } from './geometry.ts'

export type Vec3 = [number, number, number]
export type Mat3 = number[][]

// ---------- vec/mat 工具 ----------

export function vsub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
export function vdot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
export function vcross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
export function vnorm(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2])
}

/** 矩阵乘 m·n */
function mmul(m: number[][], n: number[][]): number[][] {
  const r = m.length, c = n[0].length, inner = n.length
  const out: number[][] = Array.from({ length: r }, () => new Array(c).fill(0))
  for (let i = 0; i < r; i++)
    for (let j = 0; j < c; j++) {
      let s = 0
      for (let k = 0; k < inner; k++) s += m[i][k] * n[k][j]
      out[i][j] = s
    }
  return out
}
function transpose(m: number[][]): number[][] {
  const r = m.length, c = m[0].length
  return Array.from({ length: c }, (_, j) => Array.from({ length: r }, (_, i) => m[i][j]))
}

/** 对称 3×3 矩阵的 Jacobi 特征分解（返回 [特征值, 特征向量列阵]）。
 * 特征向量 vec（每列一向量），特征值 vals 降序。 */
function jacobiEigen(A: number[][]): { vals: number[]; vec: number[][] } {
  const n = 3
  const a: number[][] = A.map((r) => [...r])
  const V: number[][] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  for (let iter = 0; iter < 100; iter++) {
    let p = 0, q = 1, max = Math.abs(a[0][1])
    if (Math.abs(a[0][2]) > max) { max = Math.abs(a[0][2]); p = 0; q = 2 }
    if (Math.abs(a[1][2]) > max) { max = Math.abs(a[1][2]); p = 1; q = 2 }
    if (max < 1e-12) break
    const theta = 0.5 * Math.atan2(2 * a[p][q], a[q][q] - a[p][p])
    const c = Math.cos(theta), s = Math.sin(theta)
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
    for (let k = 0; k < n; k++) {
      const vkp = V[k][p], vkq = V[k][q]
      V[k][p] = c * vkp - s * vkq
      V[k][q] = s * vkp + c * vkq
    }
  }
  // 按特征值降序重排 V 列
  const idx = [0, 1, 2].sort((i, j) => a[j][j] - a[i][i])
  const vals = idx.map((i) => a[i][i])
  const vec = V.map((row) => idx.map((i) => row[i]))
  return { vals, vec }
}

/** 3×3 一般矩阵 SVD：A = U·Σ·Vᵀ（U,V 正交，Σ 对角）。
 * 用"对称特征分解 AᵀA=V·Σ²·Vᵀ"求 V 与 σ，再 U=A·V·Σ⁻¹。 */
export function svd3(A: number[][]): { U: number[][]; S: number[]; V: number[][] } {
  const AtA = mmul(transpose(A), A)
  const { vals, vec } = jacobiEigen(AtA)
  // AtA 特征值 = σ² 降序，取 sqrt
  const S = vals.map((v) => Math.sqrt(Math.max(0, v)))
  // V 列为特征向量（已按 S 降序）
  const V = vec
  // U 列 = A·v_i / σ_i
  const U: number[][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]
  for (let i = 0; i < 3; i++) {
    const vi = [V[0][i], V[1][i], V[2][i]]
    const Av = [(A[0][0] * vi[0] + A[0][1] * vi[1] + A[0][2] * vi[2]),
      (A[1][0] * vi[0] + A[1][1] * vi[1] + A[1][2] * vi[2]),
      (A[2][0] * vi[0] + A[2][1] * vi[1] + A[2][2] * vi[2])]
    const si = S[i] > 1e-12 ? S[i] : 1
    for (let r = 0; r < 3; r++) U[r][i] = Av[r] / si
  }
  return { U, S, V }
}

/** 对 N 个行向量 P 与 Q 求最优旋转 R（行向量约定：P·R ≈ Q）。
 * R = V·Uᵀ 来自 H = Pᵀ·Q 的 SVD（numpy 约定，Kabsch）。 */
export function kabschR(P: Vec3[], Q: Vec3[]): number[][] {
  // H = Pᵀ·Q (3x3)
  const H: number[][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]
  for (let i = 0; i < P.length; i++) {
    for (let a = 0; a < 3; a++)
      for (let b = 0; b < 3; b++) H[a][b] += P[i][a] * Q[i][b]
  }
  const { U, V } = svd3(H)
  // R = U·Vᵀ（列向量约定下 Kabsch；行向量需再转置。用 R = V·Uᵀ 对齐 pymatgen 行向量）
  const Vt = transpose(V)
  const R = mmul(V, transpose(U))  // V·Uᵀ
  // 保证右手系（det R = +1）
  const det = R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) -
    R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) +
    R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0])
  if (det < 0) {
    // 修正最后一列符号
    for (let i = 0; i < 3; i++) R[i][2] = -R[i][2]
  }
  return R
}

/** 单位 RMS 距质心归一化：质心置中 + 各点到质心距离无量纲化（除以 RMS）。 */
export function normalizeRMS(atoms: CartCoord[]): Vec3[] {
  const N = atoms.length || 1
  let cx = 0, cy = 0, cz = 0
  for (const a of atoms) { cx += a.x / N; cy += a.y / N; cz += a.z / N }
  const P: Vec3[] = atoms.map((a) => [a.x - cx, a.y - cy, a.z - cz])
  let ms = 0
  for (const p of P) ms += p[0] * p[0] + p[1] * p[1] + p[2] * p[2]
  const rms = Math.sqrt(ms / N)
  if (rms < 1e-12) return P
  return P.map((p) => [p[0] / rms, p[1] / rms, p[2] / rms])
}

/** CShM：给定归一化后的观测点集 P（与参考同 N），求其到参考 Q 的 CShM。
 * 内部做最优旋转 + 最优缩放。公式 `100·(1/N)Σ|p − s·R·p_ref|²`（三形式之一）。 */
export function cshm(P: Vec3[], Q: Vec3[]): number {
  const N = P.length
  if (N === 0 || Q.length !== N) return 0
  // 最优旋转 R（使 P·R ≈ Q，行向量约定）
  const R = kabschR(P, Q)
  // 旋转 P → P'，与 Q 比较
  const Pr = P.map((p) => rotate(p, R))
  // 最优缩放 s（pymatgen: s = Σ(P'·Q)/Σ(P'·P')）
  let num = 0, den = 0
  for (let i = 0; i < N; i++) {
    num += vdot(Pr[i], Q[i])
    den += vdot(Pr[i], Pr[i])
  }
  const s = den > 1e-12 ? num / den : 1
  let sum = 0
  for (let i = 0; i < N; i++) {
    const d = vsub([Pr[i][0] * s, Pr[i][1] * s, Pr[i][2] * s], Q[i])
    sum += vdot(d, d)
  }
  return (100 * sum) / N
}

function rotate(v: Vec3, R: number[][]): Vec3 {
  return [
    R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2],
    R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2],
    R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2],
  ]
}

// ---------- 参考多面体顶点表（关键 9 种，中心在原点，距质心单位 RMS 归一） ----------

/** 参考几何（配位多面体 / 构象模板 / 片段），顶点经单位 RMS 归一化。 */
export interface Polyhedron {
  name: string
  symbol: string       // IUPAC/mp 符号（如 O:6, T:4）；环构象用 chair/boat 等
  cn: number
  vertices: Vec3[]     // 中心在原点（不含中心原子点）
  /** 点群对称（衔接 CSoM，docs/29 §7 / docs/30）如 Oh/Td/D4h/C3v */
  pointGroup?: string
  /** 几何类型：polyhedron(配位多面体) / ring(环构象) / fragment(片段) */
  kind?: 'polyhedron' | 'ring' | 'fragment'
  /** 可变形参数名（①借鉴 Polynator：模型可伸缩/弯曲以覆盖中间构型） */
  deformable?: { param: string; range: [number, number] }
}

/** 关键配位多面体顶点表（归一化到单位 RMS）。来源：docs/29 §3（pymatgen/q-shape）。 */
export const REF_POLYHEDRA: Polyhedron[] = [
  { name: 'octahedron', symbol: 'O:6', cn: 6, pointGroup: 'Oh', kind: 'polyhedron', vertices: [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]] },
  { name: 'tetrahedron', symbol: 'T:4', cn: 4, pointGroup: 'Td', kind: 'polyhedron', vertices: [[0.57735,0.57735,0.57735],[0.57735,-0.57735,-0.57735],[-0.57735,0.57735,-0.57735],[-0.57735,-0.57735,0.57735]] },
  { name: 'square-planar', symbol: 'S:4', cn: 4, pointGroup: 'D4h', kind: 'polyhedron', vertices: [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0]] },
  { name: 'trigonal-bipyramid', symbol: 'T:5', cn: 5, pointGroup: 'D3h', kind: 'polyhedron', vertices: [[0,1,0],[0.866,0.5,0],[-0.866,0.5,0],[0,0,1],[0,0,-1]] },
  { name: 'square-pyramid', symbol: 'S:5', cn: 5, pointGroup: 'C4v', kind: 'polyhedron', vertices: [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1]] },
  { name: 'trigonal-prism', symbol: 'T:6', cn: 6, pointGroup: 'D3h', kind: 'polyhedron', vertices: [[0.65465,0.37796,0.65465],[0,0.75593,0.65465],[-0.65465,0.37796,0.65465],[0.65465,0.37796,-0.65465],[0,0.75593,-0.65465],[-0.65465,0.37796,-0.65465]] },
  { name: 'pentagonal-bipyramid', symbol: 'PB:7', cn: 7, pointGroup: 'D5h', kind: 'polyhedron', vertices: Array.from({ length: 5 }, (_, k) => [Math.cos((2*Math.PI*k)/5), Math.sin((2*Math.PI*k)/5), 0] as Vec3).concat([[0,0,1],[0,0,-1]]) },
  { name: 'square-antiprism', symbol: 'SA:8', cn: 8, pointGroup: 'D4d', kind: 'polyhedron', vertices: Array.from({ length: 4 }, (_, k) => [Math.cos((2*Math.PI*(k))/4), Math.sin((2*Math.PI*k)/4), 0.5] as Vec3).concat(Array.from({ length: 4 }, (_, k) => [Math.cos((2*Math.PI*k)/4 + Math.PI/4), Math.sin((2*Math.PI*k)/4 + Math.PI/4), -0.5] as Vec3)) },
]

/** 环构象 / 片段模板库（②借鉴 Polynator：cyclohexane_chair/boat_skeleton、Berry pseudorotation 等）。
 * 无中心参考点集，用标准构象归一化坐标。环构象经 Cremer-Pople 判别验证（docs/29 §2.4）。 */
export const CONFORMATION_TEMPLATES: Polyhedron[] = [
  { name: 'cyclohexane-chair', symbol: 'chair', cn: 6, pointGroup: 'D3d', kind: 'ring', vertices: chairRing() },
  { name: 'cyclohexane-boat', symbol: 'boat', cn: 6, pointGroup: 'C2v', kind: 'ring', vertices: boatRing() },
  { name: 'cyclohexane-planar', symbol: 'planar', cn: 6, pointGroup: 'D6h', kind: 'ring', vertices: planarRing() },
]

/** 标准椅式环己烷坐标（半径 1，交替 ±z，归一化） */
function chairRing(): Vec3[] {
  const ring: Vec3[] = []
  const v = 0.45
  for (let j = 0; j < 6; j++) ring.push([Math.cos(2*Math.PI*j/6), Math.sin(2*Math.PI*j/6), j%2===0? v : -v])
  return normalizeToUnitRMS(ring)
}

/** 标准船式环己烷坐标（q2 主导） */
function boatRing(): Vec3[] {
  const z = [0.45, 0.45, -0.45, -0.45, 0.45, -0.45]
  const ring: Vec3[] = []
  for (let j = 0; j < 6; j++) ring.push([Math.cos(2*Math.PI*j/6), Math.sin(2*Math.PI*j/6), z[j]])
  return normalizeToUnitRMS(ring)
}

/** 标准平面六元环 */
function planarRing(): Vec3[] {
  const ring: Vec3[] = []
  for (let j = 0; j < 6; j++) ring.push([Math.cos(2*Math.PI*j/6), Math.sin(2*Math.PI*j/6), 0])
  return normalizeToUnitRMS(ring)
}

/** 单位 RMS 归一化（质心 + 除以 rms），返回 Vec3[]。向量输入版（normalizeRMS 接收 CartCoord）。 */
export function normalizeToUnitRMS(pts: Vec3[]): Vec3[] {
  const N = pts.length || 1
  let cx=0, cy=0, cz=0
  for (const p of pts) { cx+=p[0]/N; cy+=p[1]/N; cz+=p[2]/N }
  const rel = pts.map(p => [p[0]-cx, p[1]-cy, p[2]-cz] as Vec3)
  let ms = 0
  for (const p of rel) ms += p[0]*p[0]+p[1]*p[1]+p[2]*p[2]
  const rms = Math.sqrt(ms / N)
  if (rms < 1e-12) return rel
  return rel.map(p => [p[0]/rms, p[1]/rms, p[2]/rms] as Vec3)
}

/** ①借鉴 Polynator：可变形三棱柱（上下三角相对尺寸可调，覆盖 uniform↔截断的中间构型）。
 * 返回顶点集；param=变形参数（0=等边三棱柱，>0 上下三角错位/缩放）。 */
export function deformableTrigonalPrism(param: number): Vec3[] {
  // 上下三角顶点，param 控制 z 位移与三角缩放
  const r = 1 - 0.3 * Math.abs(param)  // 水平半径随变形收缩
  const z = 0.5 + 0.3 * param          // 上下偏移
  const top: Vec3[] = [0,1,2].map((k) => [r*Math.cos(2*Math.PI*k/3 + param), r*Math.sin(2*Math.PI*k/3 + param), z] as Vec3)
  const bot: Vec3[] = [0,1,2].map((k) => [r*Math.cos(2*Math.PI*k/3), r*Math.sin(2*Math.PI*k/3), -z] as Vec3)
  return normalizeToUnitRMS([...top, ...bot])
}

/** ①可变形最佳匹配：对给定观测点，扫描可变形参数找最小 CShM（借鉴 Polynator 可变形模型）。 */
export function bestDeformableCShM(Pnorm: Vec3[], paramRange: [number, number] = [-1,1], steps = 21): { cshm: number; param: number } {
  let best = Infinity, bestParam = 0
  for (let i = 0; i <= steps; i++) {
    const p = paramRange[0] + (paramRange[1]-paramRange[0])*i/steps
    const verts = deformableTrigonalPrism(p)
    // 用 kabsch+cshm 做一次匹配（无排列交换，直接同序）
    const val = cshm(Pnorm, verts)
    if (val < best) { best = val; bestParam = p }
  }
  return { cshm: best, param: bestParam }
}

/** CN 过滤候选多面体 */
export function candidatesForCN(cn: number): Polyhedron[] {
  return REF_POLYHEDRA.filter((p) => p.cn === cn)
}

/** 顶点标号匹配：对观测点 P（同 CN）与参考顶点 Q，枚举所有排列找最小 CShM。
 * CN≤7 穷举（7!=5040 可接受）；CN 8-12 用**距离剪枝**（借鉴 tobacco `match_vectors`）：
 *   先按"到质心距离"把 P 与 Q 各自排序，取最近的 min(N,8) 个顶点做排列，其余顶点按
 *   最近距离贪心补——在 CN 8-12（Zr/Ce 高配位节点）比"恒等贪心"精度高很多（docs/35 §4.3）。
 * 返回 { cshm, perm }。 */
export function bestCShM(
  Pnorm: Vec3[],
  poly: Polyhedron,
  opts: { maxPerm?: number } = {},
): { cshm: number; perm: number[] } {
  const Q = poly.vertices
  const N = Pnorm.length
  if (N !== Q.length) return { cshm: NaN, perm: [] }
  const maxPerm = opts.maxPerm ?? 7
  // 距离剪枝：N=8-12 时全排列太大（12!~4.8e8），取最近 min(N,maxPerm) 顶点做排列，
  // 其余按最近距离贪心。CN≤7 直接全排列。
  const perms = N <= maxPerm
    ? permutations(N)
    : neighborPermutations(Pnorm, Q, maxPerm)
  let best = Infinity
  let bestPerm: number[] = []
  for (const perm of perms) {
    const Qp = perm.map((i) => Q[i])
    const val = cshm(Pnorm, Qp)
    if (val < best) { best = val; bestPerm = perm }
  }
  return { cshm: best, perm: bestPerm }
}

/** 距离剪枝排列（tobacco `match_vectors` 思路）：按到质心距离排序，取最近 k=matchCount 个
 * 顶点做全排列，其余顶点按最近距离贪心补。返回有限候选排列集（非全部）。 */
function neighborPermutations(Pnorm: Vec3[], Q: Vec3[], matchCount: number): number[][] {
  const N = Pnorm.length
  const centre = centroidVec(Pnorm)
  // 按到质心距离排序的索引
  const orderPQ = (arr: Vec3[]) => arr
    .map((p, i) => ({ i, d: vdist(p, centre) }))
    .sort((a, b) => a.d - b.d)
    .map((x) => x.i)
  const k = Math.min(matchCount, N)
  // 距离最近的 k 个 P 顶点 + k 个 Q 顶点（按各自排序），做 k! 排列匹配这 k 个；
  // 其余 N-k 顶点按"到各自质心距离序"配对（贪心，顺序即对应）。
  // 返回值语义 = perm[原始 P 顶点位] = Q 顶点索引（bestCShM 按 perm.map(i => Q[i]) 消费）。
  // 此前 P 侧最近集（pNear）算出后从未参与映射——排列落在 P 的原始前 k 个位上而非
  // 真正最近的 k 个位上，剪枝失真、CN≥8 的 CShM 显著偏高（审核报告附录 #12）。
  const pNear = orderPQ(Pnorm).slice(0, k)
  const qNear = orderPQ(Q).slice(0, k)
  const pFar = orderPQ(Pnorm).slice(k)
  const qFar = orderPQ(Q).slice(k)
  const out: number[][] = []
  for (const sigma of permutations(k)) {
    const perm = new Array<number>(N)
    // 最近 k 个 P 顶点 ↔ 最近 k 个 Q 顶点的全部排列
    pNear.forEach((pIdx, m) => { perm[pIdx] = qNear[sigma[m]] })
    // 其余 P 顶点 ↔ 其余 Q 顶点按距离序贪心配对
    pFar.forEach((pIdx, m) => { perm[pIdx] = qFar[m] })
    out.push(perm)
  }
  return out
}

function centroidVec(pts: Vec3[]): Vec3 {
  const n = pts.length || 1
  let x = 0, y = 0, z = 0
  for (const p of pts) { x += p[0] / n; y += p[1] / n; z += p[2] / n }
  return [x, y, z]
}
function vdist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/** 全排列（返回 index 数组列表） */
function permutations(n: number): number[][] {
  if (n <= 1) return [Array.from({ length: n }, (_, i) => i)]
  const out: number[][] = []
  for (let i = 0; i < n; i++) {
    const rest = permutations(n - 1)
    for (const r of rest) out.push([i, ...r.map((x) => (x >= i ? x + 1 : x))])
  }
  return out
}

/** 置信度映射：CShM → [0,1]。用 Q-Shape 质量分级（CShM<0.1 完美）作 σ 参考。
 * conf = exp(−CShM/σ)，σ 默认取分级中"好"附近（σ=1 对应 CShM=1 时 conf≈0.37）。 */
export function cshmToConfidence(cshm: number, sigma = 1): number {
  if (!Number.isFinite(cshm)) return 0
  return Math.max(0, Math.min(1, Math.exp(-cshm / sigma)))
}
