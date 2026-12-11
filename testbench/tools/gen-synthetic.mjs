#!/usr/bin/env node
/**
 * gen-synthetic.mjs —— 生成一套**完全合成**的单晶衍射数据（不含任何真实样品信息）。
 *
 * 为什么需要它：
 *   真实样品数据是未发表成果，发给哪个模型提供方只能由数据主人决定。而测试台的管线验证、权限实测、
 *   不依赖真实数据的回归，都需要一套"可以放心发给任何模型"的场景——于是自己长一颗晶体：
 *
 *     理想化分子（4-溴苯甲酸；坐标是人工设定的理想平面几何，不是任何实测结构）
 *     → 搭成羧酸反演二聚体（O–H···O 氢键环 R²₂(8)，羧酸晶体里最常见的 motif）
 *     → 放进三斜 P-1 晶胞（搜索二聚体取向，使分子间接触不短于范德华和的 80%，氢键除外）
 *     → 中性原子散射因子（与 src/olex2/sqFft.ts 同一套 ITC 高斯 9 系数）
 *     → 结构因子 + 各向同性热运动 + 1% 噪声 → SHELX HKLF 4 格式（F² 与 σ(F²)）。
 *
 *   全部输入都是公开常数与理想几何，输出只取决于本文件（固定随机种子，确定性）。
 *   真值（晶胞、坐标、元素）另存 truth.json，**只留在场景目录里给检查器用，绝不进对话文件夹**。
 *
 *   生成后务必自检：node testbench/tools/check-synthetic.mjs（数据自洽）+ 用真实 SHELXT 解一遍。
 *   本文件自带两道闸：堆积用独立写法复核，与搜索打分不一致就报错；写出的 HKLF 4 是 F²（见"输出"一节的教训）。
 *
 * 用法：node testbench/tools/gen-synthetic.mjs
 * 输出：testbench/scenarios/synthetic-p1/data/{SYNTH_A.hkl, truth.json}
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'scenarios', 'synthetic-p1', 'data')

// ---------- 确定性随机数 ----------
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = mulberry32(20261211)
const gauss = () => { // Box–Muller
  const u = Math.max(rand(), 1e-12), v = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

// ---------- 理想分子：4-溴苯甲酸 C7H5BrO2（平面；键长/键角取典型值） ----------
const RING = 1.39 // 芳环 C–C
const deg = (d) => (d * Math.PI) / 180
/** 以 origin 为顶点：先取方向角 phi（相对 x 轴，度）上的单位向量，再走 d。 */
const at = (origin, phiDeg, d) => [origin[0] + Math.cos(deg(phiDeg)) * d, origin[1] + Math.sin(deg(phiDeg)) * d, 0]
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])

const C = (i) => [RING * Math.cos(deg(60 * i)), RING * Math.sin(deg(60 * i)), 0] // 环：C1 在 0°，逆时针
const MOLECULE = [
  { name: 'C1', el: 'C', xyz: C(0) },
  { name: 'C2', el: 'C', xyz: C(1) },
  { name: 'C3', el: 'C', xyz: C(2) },
  { name: 'C4', el: 'C', xyz: C(3) },
  { name: 'C5', el: 'C', xyz: C(4) },
  { name: 'C6', el: 'C', xyz: C(5) },
  { name: 'Br1', el: 'Br', xyz: at(C(0), 0, 1.90) },   // C1 在 0° 方向，Br 继续外伸 1.90
  { name: 'C7', el: 'C', xyz: at(C(3), 180, 1.49) },   // C4 在 180° 方向，羧基碳外伸 1.49
  { name: 'O1', el: 'O', xyz: at(at(C(3), 180, 1.49), 180 - 62, 1.21) },  // C=O，与 C4–C7 夹角 118°
  { name: 'O2', el: 'O', xyz: at(at(C(3), 180, 1.49), 180 + 62, 1.34) },  // C–OH
  { name: 'H2', el: 'H', xyz: at(C(1), 60, 1.09) },
  { name: 'H3', el: 'H', xyz: at(C(2), 120, 1.09) },
  { name: 'H5', el: 'H', xyz: at(C(4), 240, 1.09) },
  { name: 'H6', el: 'H', xyz: at(C(5), 300, 1.09) },
]
const byName = (n) => MOLECULE.find((a) => a.name === n).xyz

// ---------- 羧酸反演二聚体：R²₂(8) 氢键环 ----------
// 两个分子由反演中心 P 联系：P 在 C7→C4 的延长线上，距 C7 为 C7C7/2。按上面的理想羧基几何，
// 这样一放 O2···O1'（O1' = 2P − O1）恰好 ≈ 2.65 Å——正是真实二聚体里的 O···O 距离，C7···C7' ≈ 3.85 Å 也对得上。
// 羟基 H 沿 O2→O1' 方向摆放（近乎线性的 O–H···O）。
const C7C7 = 3.85
const c7 = byName('C7'), c4 = byName('C4'), o1 = byName('O1'), o2 = byName('O2')
const out = [c7[0] - c4[0], c7[1] - c4[1], 0]
const outN = Math.hypot(...out)
const P = [c7[0] + (C7C7 / 2) * (out[0] / outN), c7[1] + (C7C7 / 2) * (out[1] / outN), 0]
const o1Img = [2 * P[0] - o1[0], 2 * P[1] - o1[1], 0]
const hb = [o1Img[0] - o2[0], o1Img[1] - o2[1], 0]
const HBOND = Math.hypot(...hb)
MOLECULE.push({ name: 'H2O', el: 'H', xyz: [o2[0] + (0.98 * hb[0]) / HBOND, o2[1] + (0.98 * hb[1]) / HBOND, 0] })
const LOCAL = MOLECULE.map((a) => [a.xyz[0] - P[0], a.xyz[1] - P[1], a.xyz[2] - P[2]]) // 以反演中心为原点

// ---------- 晶胞（三斜 P-1，Z=2）：轴比与夹角固定，长度按目标密度缩放 ----------
const FORMULA = { C: 7, H: 5, Br: 1, O: 2 }
const MASS = { C: 12.011, H: 1.008, Br: 79.904, O: 15.9994 }
const MOLAR = Object.entries(FORMULA).reduce((s, [el, n]) => s + MASS[el] * n, 0)
const Z = 2
const TARGET_DENSITY = 1.90 // 4-卤代苯甲酸的典型密度（第一版按 1.6 生成，分子间最近距离大到 4.4 Å，不真实）
function cellMatrix({ a, b, c, alpha, beta, gamma }) {
  const ca = Math.cos(deg(alpha)), cb = Math.cos(deg(beta)), cg = Math.cos(deg(gamma)), sg = Math.sin(deg(gamma))
  const c1 = c * cb
  const c2 = c * (ca - cb * cg) / sg
  const c3 = Math.sqrt(Math.max(1e-12, c * c - c1 * c1 - c2 * c2))
  return [[a, b * cg, c1], [0, b * sg, c2], [0, 0, c3]] // 列向量 = a、b、c
}
const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
const SHAPE = { a: 8.6, b: 7.4, c: 6.9, alpha: 88, beta: 97, gamma: 101 }
const vShape = Math.abs(det(cellMatrix(SHAPE)))
const vTarget = (1.66054 * Z * MOLAR) / TARGET_DENSITY
const k = Math.cbrt(vTarget / vShape)
const CELL = { a: +(SHAPE.a * k).toFixed(4), b: +(SHAPE.b * k).toFixed(4), c: +(SHAPE.c * k).toFixed(4), alpha: SHAPE.alpha, beta: SHAPE.beta, gamma: SHAPE.gamma }
const A = cellMatrix(CELL)
const V = Math.abs(det(A))
const dA = det(A)
const Ainv = [
  [(A[1][1] * A[2][2] - A[1][2] * A[2][1]) / dA, (A[0][2] * A[2][1] - A[0][1] * A[2][2]) / dA, (A[0][1] * A[1][2] - A[0][2] * A[1][1]) / dA],
  [(A[1][2] * A[2][0] - A[1][0] * A[2][2]) / dA, (A[0][0] * A[2][2] - A[0][2] * A[2][0]) / dA, (A[0][2] * A[1][0] - A[0][0] * A[1][2]) / dA],
  [(A[1][0] * A[2][1] - A[1][1] * A[2][0]) / dA, (A[0][1] * A[2][0] - A[0][0] * A[2][1]) / dA, (A[0][0] * A[1][1] - A[0][1] * A[1][0]) / dA],
]
const mul = (m, v) => m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2])
const matMul = (a, b) => a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]))
const toFrac = (v) => mul(Ainv, v)
const toCart = (v) => mul(A, v)
const wrap = (x) => x - Math.floor(x)
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const col = (i) => [A[0][i], A[1][i], A[2][i]]
// 倒易矢量（不带 2π）：a* = (b×c)/V …
const astar = cross(col(1), col(2)).map((x) => x / V)
const bstar = cross(col(2), col(0)).map((x) => x / V)
const cstar = cross(col(0), col(1)).map((x) => x / V)

// ---------- 分子间接触判据 ----------
// d / (r_A + r_B)，r 为 Bondi 范德华半径。真实有机晶体里最短的接触约为范德华和的 0.8–0.9（H···H 2.2–2.4 Å），
// 低于 0.8 就是重叠/不可能的堆积。不能用统一的距离下限：H···H 2.2 Å 很正常，C···C 2.2 Å 却是共价键。
// 氢键是唯一的例外：O–H···O 的 H···O 只有 1.6–2.0 Å，下限单独放到 0.58。
const VDW = { H: 1.20, C: 1.70, N: 1.55, O: 1.52, F: 1.47, S: 1.80, Cl: 1.75, Br: 1.85, I: 1.98 }
const FLOOR_NORMAL = 0.80, FLOOR_HBOND = 0.58
const ELS = MOLECULE.map((a) => a.el)
const POLAR_H = MOLECULE.map((a) => a.el === 'H' && MOLECULE.some((b) => (b.el === 'O' || b.el === 'N') && dist(a.xyz, b.xyz) < 1.3))
const isHbond = (i, j) => (POLAR_H[i] && /[ON]/.test(ELS[j])) || (POLAR_H[j] && /[ON]/.test(ELS[i]))
/** 归一化接触比：1.0 = 正好卡在下限上。 */
const score = (d, i, j) => d / (VDW[ELS[i]] + VDW[ELS[j]]) / (isHbond(i, j) ? FLOOR_HBOND : FLOOR_NORMAL)

/** 把分数坐标差回绕到最近的镜像：各分量落到 [-0.5, 0.5)。 */
const toNearest = (x) => x - Math.round(x)

/** 当前放置下最不利的分子间接触：反演像（任意平移）与平移像（非零平移）都算。
 *  f 必须是**连续**的分数坐标（整个分子的原子不逐个回绕）——逐原子回绕会把同一个分子切到晶胞两边，
 *  分子内的 C–O 键就成了"相邻晶胞里的分子间接触"（第三版实测：所有取向都被判成 1.21 Å 的重叠）。
 *  cutoff：一旦发现比它更差的接触立即返回（该放置不可能优于已知最优，省掉绝大部分计算）。 */
function minScore(f, cutoff = 0) {
  let worst = Infinity
  const n = f.length
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      // 平移像 i − (j + t)：最近镜像的 t 由差向量四舍五入给出；t = 0 是分子内部，不算
      const dx = f[i][0] - f[j][0], dy = f[i][1] - f[j][1], dz = f[i][2] - f[j][2]
      const nx = Math.round(dx), ny = Math.round(dy), nz = Math.round(dz)
      if (nx || ny || nz) {
        const r = score(Math.hypot(...toCart([dx - nx, dy - ny, dz - nz])), i, j)
        if (r < worst) { worst = r; if (worst < cutoff) return worst }
      } else {
        // 最近的是分子内部：真正的平移像要在 26 个相邻平移里找
        for (let ta = -1; ta <= 1; ta++) for (let tb = -1; tb <= 1; tb++) for (let tc = -1; tc <= 1; tc++) {
          if (!ta && !tb && !tc) continue
          const r = score(Math.hypot(...toCart([dx - ta, dy - tb, dz - tc])), i, j)
          if (r < worst) { worst = r; if (worst < cutoff) return worst }
        }
      }
      // 反演像 i − (−j + t)：永远是另一个分子，取最近镜像即可
      const r = score(Math.hypot(...toCart([toNearest(f[i][0] + f[j][0]), toNearest(f[i][1] + f[j][1]), toNearest(f[i][2] + f[j][2])])), i, j)
      if (r < worst) { worst = r; if (worst < cutoff) return worst }
    }
  }
  return worst
}

// ---------- 二聚体取向搜索 ----------
// 真实事故（2026-12-11）：前两版用"随机旋转 + 随机位置"放置单个分子，而打分函数漏枚举了最近镜像，把分子互相重叠的
// 堆积打成了高分（"最近距离 4.4 Å"），SHELXT 自然解不出 Br。打分修对之后，6 自由度的随机放置在真实密度下
// 9 万次全部重叠——纯随机撞不出密堆积。二聚体把反演中心钉在晶胞原点后只剩 3 个取向自由度，才能系统搜索。
/** 均匀随机旋转（四元数，Shoemake）。 */
function randomRotation() {
  const u1 = rand(), u2 = rand(), u3 = rand()
  const w = Math.sqrt(u1) * Math.cos(2 * Math.PI * u3), x = Math.sqrt(1 - u1) * Math.sin(2 * Math.PI * u2)
  const y = Math.sqrt(1 - u1) * Math.cos(2 * Math.PI * u2), z = Math.sqrt(u1) * Math.sin(2 * Math.PI * u3)
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
  ]
}
/** 绕随机轴转给定角度（Rodrigues），用于局部细化。 */
function smallRotation(angle) {
  let [x, y, z] = [gauss(), gauss(), gauss()]
  const l = Math.hypot(x, y, z) || 1
  x /= l; y /= l; z /= l
  const c = Math.cos(angle), s = Math.sin(angle)
  return [
    [c + x * x * (1 - c), x * y * (1 - c) - z * s, x * z * (1 - c) + y * s],
    [y * x * (1 - c) + z * s, c + y * y * (1 - c), y * z * (1 - c) - x * s],
    [z * x * (1 - c) - y * s, z * y * (1 - c) + x * s, c + z * z * (1 - c)],
  ]
}
const fracOf = (rot) => LOCAL.map((v) => toFrac(mul(rot, v))) // 连续、不回绕
const TOP = 6, COARSE = 40000, REFINE_STEPS = 3000, MIN_SCORE = 0.3
const top = []
for (let trial = 0; trial < COARSE; trial++) {
  const rot = randomRotation()
  const s = minScore(fracOf(rot), top.length >= TOP ? top[TOP - 1].s : MIN_SCORE)
  if (s > MIN_SCORE && (top.length < TOP || s > top[TOP - 1].s)) {
    top.push({ s, rot }); top.sort((p, q) => q.s - p.s); if (top.length > TOP) top.pop()
  }
}
if (!top.length) throw new Error(`orientation search failed: no orientation scores above ${MIN_SCORE} (cell too small for the molecule?)`)
const refine = (start) => {
  let cur = start
  for (let step = 0; step < REFINE_STEPS; step++) {
    const amp = deg(8 * (1 - step / REFINE_STEPS) ** 2 + 0.05)
    const rot = matMul(smallRotation(amp * rand()), cur.rot)
    const s = minScore(fracOf(rot), cur.s)
    if (s > cur.s) cur = { s, rot }
  }
  return cur
}
let best = null
for (const t of top) { const r = refine(t); if (!best || r.s > best.s) best = r }
const RAW = fracOf(best.rot) // 连续分数坐标，供复核与结构因子使用
const FRAC = RAW.map((f, i) => ({ name: MOLECULE[i].name, el: ELS[i], frac: f.map(wrap) })) // 真值文件里按惯例落到 [0,1)

// ---------- 末尾复核：换一种写法（不提前退出、平移范围 ±4、不用最近镜像约定）把所有分子间原子对枚举一遍 ----------
// 两种实现必须给出同一个最差接触，否则说明搜索时的打分漏掉了镜像——重叠堆积就是在这一关被拦下来的。
function worstContact(f) {
  let worst = { s: Infinity, d: Infinity, i: -1, j: -1, inv: false }
  for (let i = 0; i < f.length; i++) for (let j = 0; j < f.length; j++) for (const inv of [false, true]) {
    for (let ta = -4; ta <= 4; ta++) for (let tb = -4; tb <= 4; tb++) for (let tc = -4; tc <= 4; tc++) {
      if (!inv && ta === 0 && tb === 0 && tc === 0) continue // 平移像 + 零平移 = 同一分子（f 连续时成立）
      const sg = inv ? -1 : 1
      const d = Math.hypot(...toCart([f[i][0] - sg * f[j][0] + ta, f[i][1] - sg * f[j][1] + tb, f[i][2] - sg * f[j][2] + tc]))
      const s = score(d, i, j)
      if (s < worst.s) worst = { s, d, i, j, inv }
    }
  }
  return worst
}
const contact = worstContact(RAW)
if (contact.s < 1 || Math.abs(contact.s - best.s) > 1e-9) {
  throw new Error(`placement check failed: search scored ${best.s.toFixed(3)}, brute force found ${contact.s.toFixed(3)} (${FRAC[contact.i]?.name}···${contact.inv ? 'inversion image of ' : ''}${FRAC[contact.j]?.name}, ${contact.d.toFixed(2)} Å); need ≥ 1.0`)
}

// ---------- 结构因子 ----------
const SCATTER = { // 与 src/olex2/sqFft.ts 同一套 ITC 高斯 9 系数
  H: [0.49300, 10.9106, 0.22291, 26.3389, 0.19020, 3.23930, 0.09150, 1.05080, 0.00230],
  C: [2.31000, 20.8439, 1.02000, 10.2075, 1.58860, 0.56870, 0.86500, 51.6512, 0.21560],
  O: [3.04850, 13.2771, 2.28680, 5.70110, 1.54630, 0.32390, 0.86700, 32.9089, 0.25080],
  Br: [17.1789, 2.17230, 5.23580, 16.5796, 5.63770, 0.26090, 3.98510, 41.4328, 2.95570],
}
const f0 = (el, s) => { const [a1, b1, a2, b2, a3, b3, a4, b4, cc] = SCATTER[el]; const s2 = s * s; return a1 * Math.exp(-b1 * s2) + a2 * Math.exp(-b2 * s2) + a3 * Math.exp(-b3 * s2) + a4 * Math.exp(-b4 * s2) + cc }
const SMAX = 0.70 // sinθ/λ 上限（d ≥ 0.714 Å）
const B_NONH = 3.0, B_H = 5.5
const reflections = []
const nMax = [Math.ceil((SMAX * 2) / Math.hypot(...astar)), Math.ceil((SMAX * 2) / Math.hypot(...bstar)), Math.ceil((SMAX * 2) / Math.hypot(...cstar))]
for (let h = -nMax[0]; h <= nMax[0]; h++) for (let k = -nMax[1]; k <= nMax[1]; k++) for (let l = 0; l <= nMax[2]; l++) {
  if (h === 0 && k === 0 && l === 0) continue
  if (l === 0 && k < 0) continue
  if (l === 0 && k === 0 && h < 0) continue // 只取半个倒易空间（F 实数，Friedel 对同值）
  const g = [h * astar[0] + k * bstar[0] + l * cstar[0], h * astar[1] + k * bstar[1] + l * cstar[1], h * astar[2] + k * bstar[2] + l * cstar[2]]
  const s = Math.hypot(g[0], g[1], g[2]) / 2
  if (s > SMAX) continue
  let F = 0
  for (const a of FRAC) {
    const phi = 2 * Math.PI * (h * a.frac[0] + k * a.frac[1] + l * a.frac[2])
    const B = a.el === 'H' ? B_H : B_NONH
    F += f0(a.el, s) * Math.exp(-B * s * s) * Math.cos(phi)
  }
  F *= 2 // P-1：原子与其反演像贡献相同
  reflections.push({ h, k, l, F2: F * F }) // 理想强度（电子单位的平方）；噪声与缩放在输出前统一处理
}

// ---------- 输出：SHELX HKLF 4 = F² 与 σ(F²) ----------
// 真实事故（2026-12-11）：HKLF 4 的第 4、5 列是 **F² 和 σ(F²)**，不是 F 和 σ(F)（那是 HKLF 3）。真实积分程序
// （SAINT/SADABS/XPREP）写出的 .hkl 就是 F²。前几版把振幅 F 写进第 4 列，SHELX 把它当成 F² 用：真值模型精修
// R1 都有 0.165，SHELXT 只能给出假解。独立自检脚本与生成器同错（都按 F 比较）所以互相"印证"，
// 直到拿真实 SHELXL 的 .fcf 逐条对照才看清（Fo² = 20.2 × 文件里的数，σ 同比——线性而非平方）。
const SCALE = 60000 / Math.max(...reflections.map((r) => r.F2)) // 最强反射的 F² ≈ 60000，接近真实数据的量级
// 计数统计式噪声：σ(I) = sqrt(P·I + B0)。最强反射 I/σ ≈ 300，弱反射有 ~3 个计数的地板，于是最弱的那些会出现负强度——
// 真实数据就是如此（SHELX 的状态位用负数标记负强度），纯"固定百分比"噪声的数据反而走不到这些路径。
const NOISE_P = 0.67, NOISE_B0 = 9
// SHELX 固定列宽 (3I4, 2F8.2, I4)。每个数控制在 7 个字符以内，保证与相邻字段之间有空格——
// 数值占满 8 列时会与下一列粘连（SHELX 仍能读，按空白切分的读取器会出错）。整数部分放不下时退到 0 位小数并补空格。
const fixed = (v) => {
  for (const d of [2, 1, 0]) { const s = v.toFixed(d); if (s.length <= 7) return s.padStart(8) }
  return ` ${v.toFixed(0)}`
}
const rows = reflections.map((r) => {
  const It = SCALE * r.F2
  const I = It + gauss() * Math.sqrt(NOISE_P * It + NOISE_B0)
  const sI = Math.sqrt(NOISE_P * Math.max(I, 0) + NOISE_B0)
  // 状态位与 SHELX 约定一致：1 = I > 2σ(I)；0 = 弱；−2 = 负强度且 I < −2σ(I)
  const status = I > 2 * sI ? 1 : I < -2 * sI ? -2 : 0
  return { h: r.h, k: r.k, l: r.l, I, sI, status }
})
const fmt = (r) => `${String(r.h).padStart(4)}${String(r.k).padStart(4)}${String(r.l).padStart(4)}${fixed(r.I)}${fixed(r.sI)}${String(r.status).padStart(4)}`
const truth = {
  note: '完全合成的数据集：理想几何 + 公开散射因子，不含任何真实样品信息。本文件只给检查器用，不要放进对话文件夹。',
  formula: FORMULA, Z, molarMass: +MOLAR.toFixed(2), density: +((1.66054 * Z * MOLAR) / V).toFixed(3),
  cell: CELL, volume: +V.toFixed(2), spaceGroup: 'P-1', wavelength: 0.71073, temperature: 173,
  hkl: {
    format: "SHELX HKLF 4 (3I4, 2F8.2, I4): h k l F^2 sigma(F^2) status",
    intensityScale: +SCALE.toFixed(5), maxF2: 60000, noise: { model: 'sigma(I) = sqrt(P*I + B0)', P: NOISE_P, B0: NOISE_B0 },
    negativeIntensities: rows.filter((r) => r.I < 0).length, observed: rows.filter((r) => r.status === 1).length,
  },
  packing: {
    motif: 'carboxylic acid inversion dimer, R2^2(8)',
    hydrogenBond: { donor: 'O2-H2O', acceptor: 'O1 of the inversion-related molecule', oO: +HBOND.toFixed(3) },
    worstContact: { pair: `${FRAC[contact.i].name}···${contact.inv ? 'inversion image of ' : ''}${FRAC[contact.j].name}`, distance: +contact.d.toFixed(3), score: +contact.s.toFixed(3) },
  },
  atoms: FRAC.map((a) => ({ name: a.name, el: a.el, x: +a.frac[0].toFixed(5), y: +a.frac[1].toFixed(5), z: +a.frac[2].toFixed(5) })),
  reflections: reflections.length, sMax: SMAX,
  twomegaMax: +((2 * Math.asin(Math.min(1, 0.71073 * SMAX)) * 180) / Math.PI).toFixed(1),
}
await mkdir(OUT_DIR, { recursive: true })
await writeFile(join(OUT_DIR, 'SYNTH_A.hkl'), rows.map(fmt).join('\n') + '\n', 'utf8')
await writeFile(join(OUT_DIR, 'truth.json'), JSON.stringify(truth, null, 2) + '\n', 'utf8')
console.log(JSON.stringify({ out: OUT_DIR, reflections: rows.length, volume: +V.toFixed(2), density: truth.density, packing: truth.packing, hkl: truth.hkl, twomegaMax: truth.twomegaMax }, null, 2))
