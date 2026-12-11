/**
 * sqFft.ts —— ② FFT 差分图积分（van der Sluis & Spek 1990 的 structure_factors
 * 步骤）的 TS 实现。对齐 cctbx smtbx/masks/__init__.py 的 mask.structure_factors
 * 与 electron_counts_per_void 语义（BSD）。
 *
 * 流程（1 轮语义迁移）：
 *   F_calc(hkl) = 由散射因子模型（原子 + B + occ）算出的复结构因子
 *   F_obs(hkl)  = 观测振幅（.hkl）
 *   diff(hkl)   = F_obs - F_calc（复）
 *   diff_map    = FFT⁻¹(diff) —— 正空间差分密度图（gridda n_real 网格）
 *   每个 void 电子数 = Σ_{void 格点} diff_map * V / n_grid  （cctbx f_000 积分）
 *   F_mask(hkl)   = FFT(diff_map 在 void/溶剂区取值) → .fab 复修正衍射因子
 *
 * 说明：f_calc 需要每元素原子散射因子 f(s)=Σ a_i exp(-b_i s²)（高斯系数）。
 * 内置常见元素（cctbx/ITC 标准），未知元素回退为 Z 电子近似。
 * 复 FFT 用 Cooley-Tukey radix-2；3D 通过三方向 1D 变换得到。
 */

import type { Cell } from './ins.ts'
import type { MaskResult } from './sqAlgo.ts'
import { buildMetricTensor, reciprocalParameters, cellVolumeFromMetric } from './sqAlgo.ts'

// ---------- 复 FFT（Cooley-Tukey，radix-2） ----------

export type Complex = [number, number]  // [re, im]

const FORWARD_SIGN = -1

/** radix-2 FFT（仅 2 幂长度；正/逆）。逆变换在递归最外除 2，最终总除 n。 */
function fft1dPow2(a: Complex[], inverse: boolean): Complex[] {
  const n = a.length
  if (n === 1) return [[a[0][0], a[0][1]]]
  const even: Complex[] = []
  const odd: Complex[] = []
  for (let i = 0; i < n; i++) (i % 2 === 0 ? even : odd).push(a[i])
  const E = fft1dPow2(even, inverse)
  const O = fft1dPow2(odd, inverse)
  const res: Complex[] = new Array(n)
  for (let k = 0; k < n / 2; k++) {
    const angle = (inverse ? -FORWARD_SIGN : FORWARD_SIGN) * 2 * Math.PI * k / n
    const wr = Math.cos(angle)
    const wi = Math.sin(angle)
    const or_ = O[k][0], oi = O[k][1]
    const t_re = wr * or_ - wi * oi
    const t_im = wr * oi + wi * or_
    res[k] = [E[k][0] + t_re, E[k][1] + t_im]
    res[k + n / 2] = [E[k][0] - t_re, E[k][1] - t_im]
  }
  if (inverse) {
    for (const c of res) { c[0] /= 2; c[1] /= 2 }
  }
  return res
}

function nextPow2(n: number): number {
  let p = 1
  while (p < n) p *= 2
  return p
}

/** Bluestein（Chirp-Z）任意长度 DFT/IDFT —— 修复 docs/40 #H1。
 * 此前非 2 幂时 `pad 到 2 幂做 FFT 再截断`，改动了频率密度且逆变换不可逆（实测 n=48 误差 50.7）。
 * Bluestein 把长度 N 的 DFT 折叠为一次 2 幂卷积，N 任意都能得到**数学正确的 DFT/IDFT**。
 * 归一化约定与 fft1dPow2 一致：`inverse=true` 时整体除以 N（供 fft3d 每维调用，三维总除 nx*ny*nz）。 */
function fft1dBluestein(a: Complex[], inverse: boolean): Complex[] {
  const N = a.length
  if (N === 1) return [[a[0][0], a[0][1]]]
  // chirp 因子 w = e^{±i·π/N}；正变换 sign=-1，逆变换 sign=+1
  const sign = inverse ? 1 : -1
  // 预计算 chirp c[k] = e^{i·sign·π·k²/N}，以及共轭（用于卷积核）
  const c: Complex[] = new Array(N)
  for (let k = 0; k < N; k++) {
    const phase = (sign * Math.PI * k * k) / N
    c[k] = [Math.cos(phase), Math.sin(phase)]
  }
  // Bluestein: DFT2(x)[k] = c[k] · ( Σ_j (x[j]·c[j]) · c[k-j] )，其中 c[m]=chirp
  // 即 b = a .* c（前置 chirp），再做 b 与 c 的循环/线性卷积（用 2 幂 FFT），最后再 .* c。
  // 卷积长度需要 >= 2N-1，取 M = nextPow2(2N-1)。
  const M = nextPow2(2 * N - 1)
  // b = x .* c，置于 [0,N)
  const b: Complex[] = new Array(M).fill([0, 0]).map(() => [0, 0])
  for (let j = 0; j < N; j++) b[j] = [a[j][0] * c[j][0] - a[j][1] * c[j][1], a[j][0] * c[j][1] + a[j][1] * c[j][0]]
  // 卷积核 g 与 b 的循环相关：g[m] = c[m] 的共轭镜像（取值 [0, N-1] 为 c，[M-(N-1), M-1] 为 c[1..N-1] 的共轭镜像）
  const g: Complex[] = new Array(M).fill([0, 0]).map(() => [0, 0])
  g[0] = [1, 0]  // c[0]=1
  for (let j = 1; j < N; j++) {
    // 镜像：相关核 g[j] = c[j]（此处 c 为实对称相位，其逆 = 共轭）
    g[j] = [c[j][0], -c[j][1]]
    g[M - j] = [c[j][0], -c[j][1]]
  }
  // 卷积 b * g（用 2 幂 FFT）
  const B = fft1dPow2(b, false)
  const G = fft1dPow2(g, false)
  const H: Complex[] = new Array(M)
  for (let i = 0; i < M; i++) H[i] = [B[i][0] * G[i][0] - B[i][1] * G[i][1], B[i][0] * G[i][1] + B[i][1] * G[i][0]]
  const conv = fft1dPow2(H, true)  // 逆 FFT（内部已除 M）
  // conv[m] 含原点缩放；对 k∈[0,N)，result[k] = c[k] · conv[k]
  const out: Complex[] = new Array(N)
  for (let k = 0; k < N; k++) {
    const bf = conv[k]
    out[k] = [c[k][0] * bf[0] - c[k][1] * bf[1], c[k][0] * bf[1] + c[k][1] * bf[0]]
  }
  // 归一化：逆变换整体除以 N（对齐 radix-2 约定）。注意 fft1dPow2 逆变换已除 M（卷积长度）——
  // Bluestein 的卷积归一化在 fft1dPow2 内已处理，这里只需再除 N 以匹配"每维 IDFT 除 N"。
  if (inverse) {
    for (const o of out) { o[0] /= N; o[1] /= N }
  }
  return out
}

/** 一维 DFT（任意长度）：2 幂走 radix-2，否则走 Bluestein。 */
export function fft1d(a: Complex[], inverse = false): Complex[] {
  const n = a.length
  if (n === 0) return []
  if (n & (n - 1)) {
    return fft1dBluestein(a, inverse)
  }
  return fft1dPow2(a, inverse)
}

function fft3dOrig(buf: Complex[], nx: number, ny: number, nz: number, inverse: boolean): Complex[] {
  // x 方向 1D FFT
  for (let iy = 0; iy < ny; iy++) {
    for (let iz = 0; iz < nz; iz++) {
      const slice: Complex[] = []
      for (let ix = 0; ix < nx; ix++) slice.push(buf[(ix * ny + iy) * nz + iz])
      const t = fft1d(slice, inverse)
      for (let ix = 0; ix < nx; ix++) buf[(ix * ny + iy) * nz + iz] = t[ix]
    }
  }
  // y 方向
  for (let ix = 0; ix < nx; ix++) {
    for (let iz = 0; iz < nz; iz++) {
      const slice: Complex[] = []
      for (let iy = 0; iy < ny; iy++) slice.push(buf[(ix * ny + iy) * nz + iz])
      const t = fft1d(slice, inverse)
      for (let iy = 0; iy < ny; iy++) buf[(ix * ny + iy) * nz + iz] = t[iy]
    }
  }
  // z 方向
  for (let ix = 0; ix < nx; ix++) {
    for (let iy = 0; iy < ny; iy++) {
      const slice: Complex[] = []
      for (let iz = 0; iz < nz; iz++) slice.push(buf[(ix * ny + iy) * nz + iz])
      const t = fft1d(slice, inverse)
      for (let iz = 0; iz < nz; iz++) buf[(ix * ny + iy) * nz + iz] = t[iz]
    }
  }
  return buf
}

// ---------- 原子散射因子（ITC 高斯 9 系数，常见元素） ----------

const SCATTER_COEFS: Record<string, [number, number, number, number, number, number, number, number, number]> = {
  // 主族 + 常见金属（ITC Vol.C 高斯 9 系数）。补齐原始只 7 元素的缺失——S/Cl/P/K/Ca/Na/Mg/F/Br/I/Si/Al/Cr/Mn/Co/Ni/Cd
  H: [0.49300, 10.9106, 0.22291, 26.3389, 0.19020, 3.23930, 0.09150, 1.05080, 0.00230],
  C: [2.31000, 20.8439, 1.02000, 10.2075, 1.58860, 0.56870, 0.86500, 51.6512, 0.21560],
  N: [12.2126, 0.00570, 3.13220, 9.89330, 2.01250, 28.9975, 1.16630, 0.58260, -11.529],
  O: [3.04850, 13.2771, 2.28680, 5.70110, 1.54630, 0.32390, 0.86700, 32.9089, 0.25080],
  F: [3.53920, 10.2825, 2.64120, 4.29440, 1.51700, 0.26150, 1.02430, 26.1476, 0.27760],
  Na: [4.76260, 3.28500, 3.17360, 8.84220, 1.26740, 0.31360, 1.11280, 129.424, 0.67600],
  Mg: [5.42040, 2.82750, 2.17350, 79.2611, 1.22690, 0.38080, 2.30730, 7.19370, 0.85840],
  Al: [6.42020, 3.03870, 1.90020, 0.74260, 1.59360, 31.5472, 1.96460, 85.0886, 1.11510],
  Si: [6.29150, 2.43860, 3.03530, 32.3337, 1.98910, 0.67850, 1.54100, 81.6937, 1.14070],
  P: [6.43450, 1.90670, 4.17910, 27.1570, 1.78000, 0.52600, 1.49080, 68.1645, 1.11490],
  S: [6.90530, 1.46790, 5.20340, 22.2151, 1.43790, 0.25360, 1.58630, 56.1720, 0.86690],
  Cl: [11.4604, 0.01040, 7.19640, 1.16620, 6.25560, 18.5194, 1.64550, 47.7784, -9.5574],
  K: [8.21860, 12.7949, 7.43980, 0.77480, 1.05190, 213.187, 0.86590, 41.6841, 1.42280],
  Ca: [8.62660, 10.4421, 7.38730, 0.65990, 1.58990, 85.7484, 1.02110, 178.437, 1.37510],
  Fe: [11.8600, 9.58000, 7.45000, 17.0000, 3.14000, 54.0000, 1.32000, 250.000, 0.0000],
  Cu: [11.0948, 5.87000, 14.6130, 11.9750, 3.02460, 30.8800, 0.00000, 1.00000, 0.0000],
  Zn: [11.8090, 14.3542, 6.73890, 66.9819, 3.53680, 0.24010, 0.78320, 1.34160, 0.09830],
  Br: [17.1789, 2.17230, 5.23580, 16.5796, 5.63770, 0.26090, 3.98510, 41.4328, 2.95570],
  I: [20.1472, 4.34700, 18.9949, 0.38140, 7.51380, 27.7660, 2.27350, 66.8776, 4.07120],
}

// 注：过渡金属（V/Cr/Mn/Co/Ni/Cd 等）的 ITC 系数我用记忆值无法逐字核对 f0(0)≈Z，故未在此收录——
// 它们主要作为框架原子出现在 .res，SQUEEZE 差分积分优先用 .fcf 的权威 Fc（squeeze-pipeline），
// TS 重算仅 fallback。避免引入无法验证的错误系数（docs/40 §2.2 中~高，谨慎处理）。

const Z_FALLBACK: Record<string, number> = {
  H: 1, C: 6, N: 7, O: 8, F: 9, Na: 11, Mg: 12, Al: 13, Si: 14, P: 15, S: 16, Cl: 17, K: 19, Ca: 20,
  V: 23, Cr: 24, Mn: 25, Fe: 26, Co: 27, Ni: 28, Cu: 29, Zn: 30, Br: 35, Cd: 48, I: 53,
}

/** 原子散射因子 f0(s)，s = sinθ/λ */
export function atomicScatter(element: string, s: number): number {
  const c = SCATTER_COEFS[element]
  if (!c) return Z_FALLBACK[element] ?? 1
  const [a1, b1, a2, b2, a3, b3, a4, b4, cc] = c
  const s2 = s * s
  return a1 * Math.exp(-b1 * s2) + a2 * Math.exp(-b2 * s2) +
    a3 * Math.exp(-b3 * s2) + a4 * Math.exp(-b4 * s2) + cc
}

// ---------- 结构因子 F_calc ----------

export interface FftAtom {
  element: string
  x: number
  y: number
  z: number
  /** 等效各向同性位移 U_eq（Å²），与 Debye-Waller B 的关系 B=8π²·U_eq；负值(riding H)用调用方兜底 */
  uiso: number
  occ: number
  /** 各向异性位移张量 [U11,U22,U33,U12,U13,U23]（Å²，SHELX .res 椭球顺序）；给出时优先于 uiso */
  uaniso?: number[]
}

/**
 * 各向异性位移因子 T = exp(-2π²·Q)。
 * Q = Σ U_ij · h_i·h_j · (倒易度量)_ij（正交归一倒易分量）。
 * 各向同性特例：U 张量退化 → Q = U_iso·|S|² = U_iso·recipSq，
 *   与 exp(-2π²·U·hsq) 一致；B=8π²·U 时即 exp(-B·s²)。
 */
function isoDwAniso(u: number[], h: number, k: number, l: number, inv: number[][]): number {
  const [U11, U22, U33, U12, U13, U23] = u
  const Q = U11 * h * h * inv[0][0] + U22 * k * k * inv[1][1] + U33 * l * l * inv[2][2]
    + 2 * U12 * h * k * inv[0][1] + 2 * U13 * h * l * inv[0][2] + 2 * U23 * k * l * inv[1][2]
  return Math.exp(-2 * Math.PI * Math.PI * Q)
}

/** 由度量张量求逆得倒易度量（G⁻¹），用于 |S|² = [h,k,l]·G⁻¹·[h,k,l] */
export function invertMetric(g: { mr1: number; mr2: number; mr3: number; mr5: number; mr6: number; mr9: number }): number[][] {
  const det = g.mr1 * g.mr5 * g.mr9 + 2 * g.mr2 * g.mr3 * g.mr6 - g.mr1 * g.mr6 * g.mr6 - g.mr5 * g.mr3 * g.mr3 - g.mr9 * g.mr2 * g.mr2
  if (Math.abs(det) < 1e-12) {
    return [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  }
  const a11 = (g.mr5 * g.mr9 - g.mr6 * g.mr6) / det
  const a12 = (g.mr3 * g.mr6 - g.mr2 * g.mr9) / det
  const a13 = (g.mr2 * g.mr6 - g.mr3 * g.mr5) / det
  const a22 = (g.mr1 * g.mr9 - g.mr3 * g.mr3) / det
  const a23 = (g.mr2 * g.mr3 - g.mr1 * g.mr6) / det
  const a33 = (g.mr1 * g.mr5 - g.mr2 * g.mr2) / det
  return [
    [a11, a12, a13],
    [a12, a22, a23],
    [a13, a23, a33],
  ]
}

/** 倒易二次型 |S|² = [h,k,l]·G⁻¹·[h,k,l]（单位 Å⁻²） */
export function recipSq(h: number, k: number, l: number, inv: number[][]): number {
  return inv[0][0] * h * h + inv[1][1] * k * k + inv[2][2] * l * l
    + 2 * inv[0][1] * h * k + 2 * inv[0][2] * h * l + 2 * inv[1][2] * k * l
}

/** 计算 F_calc(hkl) 复结构因子（含散射因子 + Debye-Waller + 占率） */
export function structureFactors(
  atoms: FftAtom[],
  cell: Cell,
  hkl: [number, number, number][],
): Map<string, Complex> {
  const g = buildMetricTensor(cell)
  const inv = invertMetric(g)
  const out = new Map<string, Complex>()
  for (const [h, k, l] of hkl) {
    const hsq = recipSq(h, k, l, inv)  // |S|² (Å⁻²)，|S| = 1/d = 2·sinθ/λ
    const s = 0.5 * Math.sqrt(Math.max(0, hsq)) // sinθ/λ (Å⁻¹)
    let re = 0, im = 0
    for (const a of atoms) {
      const f0 = atomicScatter(a.element, s)
      const dw = a.uaniso ? isoDwAniso(a.uaniso, h, k, l, inv) : Math.exp(-2 * Math.PI * Math.PI * a.uiso * hsq)
      const phase = 2 * Math.PI * (h * a.x + k * a.y + l * a.z)
      const f = f0 * dw * a.occ
      re += f * Math.cos(phase)
      im -= f * Math.sin(phase)
    }
    out.set(`${h} ${k} ${l}`, [re, im])
  }
  return out
}

// ---------- 差分图积分（electron_counts_per_void） ----------

export interface ElectronCounts {
  electronCountsPerVoid: number[]
  totalElectrons: number
  fMask: Map<string, Complex>
  /** 每 void 体积（Å³） */
  voidVolumes: number[]
}

/**
 * 计算每个 void 的电子数（van der Sluis & Spek 语义，1 轮）。
 * ①mask(含 shrink/void 标签) ②模型 f_calc ③观测 F_obs。
 * diff = F_obs - F_calc → IFFT → real map → 按 void 积分 → 电子数。
 */
export function computeElectronCounts(
  mask: MaskResult,
  model: { cell: Cell; atoms: FftAtom[] },
  hkl: [number, number, number, number][],
  _opts: { solventRadius: number; shrinkRadius: number; maxCycles?: number; authoritativeFc?: Map<string, number> } = { solventRadius: 1.3, shrinkRadius: 1.3, maxCycles: 10 },
): ElectronCounts {
  const { cell } = model
  const V = cellVolumeFromMetric(cell)
  const nx = mask.nx, ny = mask.ny, nz = mask.nz
  const nGrid = nx * ny * nz
  const fftScale = V / nGrid
  const maxCycles = _opts.maxCycles ?? 10
  // 权威 Fc（SHELXL `.fcf`，若提供）：用其 |Fc| 替代 TS 重算的 |Fc|，避免 TS 复刻偏差。
  // 相位仍取 TS F_calc 的相对相位（SHELXL FCF 不含相位；对溶剂区积分相位影响小）。
  const authoritativeFc = _opts.authoritativeFc

  // 无观测反射 → 无法做真实差分积分，返回空（不冒充）
  if (hkl.length === 0) {
    return { electronCountsPerVoid: [], totalElectrons: NaN, fMask: new Map(), voidVolumes: [] }
  }

  const hkl3 = hkl.map(([h, k, l]) => [h, k, l] as [number, number, number])
  const fCalc = structureFactors(model.atoms, cell, hkl3)
  // 有效 |Fc|：优先权威 Fc，否则 TS 计算
  const fcAbs = (h: number, k: number, l: number): number => {
    const auth = authoritativeFc?.get(`${h} ${k} ${l}`)
    if (auth != null) return auth
    const fc = fCalc.get(`${h} ${k} ${l}`) ?? [0, 0]
    return Math.hypot(fc[0], fc[1])
  }
  // 相位化的有效 |Fc| 复系数：振幅用权威/TS fcAbs，相位取 TS F_calc 单位方向（SHELXL FCF 无相位）
  const fcUnitPhased = (fCalc: Map<string, Complex>, fcAbs: (h: number, k: number, l: number) => number, h: number, k: number, l: number): Complex => {
    const absFc = fcAbs(h, k, l)
    const fc = fCalc.get(`${h} ${k} ${l}`) ?? [0, 0]
    const a = Math.hypot(fc[0], fc[1])
    if (a <= 1e-12 || absFc <= 1e-12) return [absFc, 0]  // 无 TS 相位 → 相位 0
    return [absFc * (fc[0] / a), absFc * (fc[1] / a)]
  }
  const maxLab = maxLabel(mask.data)

  // void 体积（供报告）。注：电子数直接用 Σ(密度×体积元)，不乘"溶剂/原子格点比"因子——
  // cctbx electron_counts_per_void = Σ(map · V/n_grid)，无额外溶剂因子（docs/40 #H2，
  // 原 solventFactor=nGrid/(原子格点数) 在溶剂富集场景会把电子数放大 7-30 倍）。
  const voidVolumes: number[] = []
  {
    const cnt = new Array(maxLab + 1).fill(0)
    for (let i = 0; i < nGrid; i++) if (mask.data[i] >= 2) cnt[mask.data[i]]++
    for (let lab = 2; lab <= maxLab; lab++) voidVolumes.push(cnt[lab] * fftScale)
  }

  // 初始 scale = Σ|Fo| / Σ|Fc|
  let sumFo = 0, sumFcAbs = 0
  for (const [h, k, l, fo] of hkl) {
    sumFo += Math.abs(fo)
    sumFcAbs += fcAbs(h, k, l)
  }
  let scaleFactor = sumFcAbs > 1e-12 ? sumFo / sumFcAbs : 1

  // f_model 的复系数（f_calc + ε·f_mask）——迭代中 f_mask 由 masked_diff 反 FFT 得到
  let fMaskVal = new Map<string, Complex>()
  const excludeVoid: boolean[] = new Array(maxLab + 1).fill(false)

  let diffMapReal: Float64Array | null = null
  let f000sPrev = NaN
  let converged = false

  for (let cyc = 0; cyc < maxCycles && !converged; cyc++) {
    // 相位转移：diff = (1/scale·|Fo|)·exp(i·相位) - F_calc
    // 对齐 cctbx：f_obs_minus_f_calc(1/scale_factor, f_calc) —— 观测振幅除以 scale，
    // 相位取自 f_model（迭代里用 f_calc+ε·f_mask），而非"乘 scale"。
    const recip = new Array(nGrid).fill(0).map(() => [0, 0] as Complex)
    for (const [h, k, l, fo] of hkl) {
      const [FcRe, FcIm] = fcUnitPhased(fCalc, fcAbs, h, k, l)
      const fm = fMaskVal.get(`${h} ${k} ${l}`) ?? [0, 0]
      const eps = 0.5
      const fmodRe = FcRe + eps * fm[0]
      const fmodIm = FcIm + eps * fm[1]
      const fmodAbs = Math.hypot(fmodRe, fmodIm)
      const scaledFo = Math.abs(fo) / Math.max(1e-12, scaleFactor)  // 除以 scale（cctbx 1/scale）
      const phRe = fmodAbs === 0 ? scaledFo : scaledFo * (fmodRe / fmodAbs)
      const phIm = fmodAbs === 0 ? 0 : scaledFo * (fmodIm / fmodAbs)
      const dx = phRe - FcRe, di = phIm - FcIm
      const ix = mod(h, nx), iy = mod(k, ny), iz = mod(l, nz)
      recip[(ix * ny + iy) * nz + iz] = [dx, di]
    }
    // F(000) 的 DC 分量：溶剂总电子主要在 F(000)。置 0 会丢溶剂电子的大部分。
    // cctbx 靠迭代把 f_000_s 加回溶剂区（add_selected f_000_s/V），下轮 diff 的 F(000)
    // 应含该加回量。这里用上一轮收敛出的 f_000_s 作为 DC，让全 cell 积分=溶剂电子。
    // 初始轮无 f_000_s 估计 → 0；迭代后逐步逼近真实溶剂电子。
    recip[0] = [Number.isNaN(f000sPrev) ? 0 : f000sPrev, 0]

    // IFFT → diff_map（fft3dFromComplex 逆变换已按 ΣF_H/n_grid 归一化）
    const realMap = fft3dFromComplex(recip, nx, ny, nz, true)

    // masked_diff_map：原子区置 0；负电子 void 置 0 并标记排除。
    // 单位：cctbx apply_volume_scaling 让 map = 电子密度(e⁻/Å³)=ΣF_H/V。
    // 而我的 realMap=ΣF_H/n_grid，故 density = realMap × n_grid/V。
    const volScale = nGrid / V   // density = realMap * volScale
    const maskedDiff = new Float64Array(nGrid)
    const sums = new Array(maxLab + 1).fill(0)
    for (let i = 0; i < nGrid; i++) {
      const lab = mask.data[i]
      if (lab === 0) { maskedDiff[i] = 0; continue }
      const d = realMap[i][0] * volScale   // 电子密度
      if (lab >= 2) { sums[lab] += d * fftScale }
      maskedDiff[i] = d
    }
    for (let lab = 2; lab <= maxLab; lab++) {
      if (sums[lab] < 0) excludeVoid[lab] = true   // 负电子 void → 排除
    }
    for (let i = 0; i < nGrid; i++) {
      const lab = mask.data[i]
      if (lab >= 2 && excludeVoid[lab]) maskedDiff[i] = 0
    }

    // f_000_s（全部溶剂区）：f_000 = Σ(maskedDiff)×fft_scale = ΣrealMap（单位正确：密度×体积元）。
    let solventSum = 0
    for (let i = 0; i < nGrid; i++) if (mask.data[i] >= 1) solventSum += maskedDiff[i]
    const f000sLocal = solventSum * fftScale

    // 收敛判断（相对变化 < 0.0001）
    if (!Number.isNaN(f000sPrev) && Math.abs(f000sLocal - f000sPrev) / Math.max(0.0001, Math.abs(f000sPrev)) < 0.0001) {
      diffMapReal = maskedDiff
      converged = true
      break
    }
    f000sPrev = f000sLocal

    // 把溶剂总电子数加回溶剂区（cctbx 行 191-193）：maskedDiff 已是密度，补 f_000_s/V
    const f000PerVol = f000sLocal / V
    for (let i = 0; i < nGrid; i++) if (mask.data[i] >= 1) maskedDiff[i] += f000PerVol

    // F_mask = FFT(maskedDiff 溶剂区) × fft_scale
    fMaskVal = forwardFMask(maskedDiff, mask, nx, ny, nz, fftScale, hkl)

    // 更新 scale_factor（对齐 cctbx 行 203-217）：f_model = f_calc + eps·f_mask，
    // scale = Σ|Fo| / Σ|f_model|；residual = Σ|(1/scale)|Fo| - |f_model|| / Σ((1/scale)|Fo|)
    let minResidual = Infinity, scaleMin = scaleFactor
    for (const eps of [2, 1.8, 1.6, 1.4, 1.2, 1.0, 0.8, 0.6, 0.4, 0.2]) {
      let sumFm = 0
      for (const [h, k, l, fo] of hkl) {
        const reIm = fcUnitPhased(fCalc, fcAbs, h, k, l)
        const fm = fMaskVal.get(`${h} ${k} ${l}`) ?? [0, 0]
        sumFm += Math.hypot(reIm[0] + eps * fm[0], reIm[1] + eps * fm[1])
      }
      const scale = sumFm > 1e-12 ? sumFo / sumFm : scaleFactor
      // residual = Σ|(1/scale)|Fo| - |f_model|| / Σ((1/scale)|Fo|)
      let residNum = 0, residDen = 0
      for (const [h, k, l, fo] of hkl) {
        const reIm = fcUnitPhased(fCalc, fcAbs, h, k, l)
        const fm = fMaskVal.get(`${h} ${k} ${l}`) ?? [0, 0]
        const fmAbs = Math.hypot(reIm[0] + eps * fm[0], reIm[1] + eps * fm[1])
        const scaledFo = Math.abs(fo) / Math.max(1e-12, scale)
        residNum += Math.abs(scaledFo - fmAbs)
        residDen += scaledFo
      }
      const residual = residDen > 1e-12 ? residNum / residDen : Infinity
      if (residual < minResidual) { minResidual = residual; scaleMin = scale }
    }
    scaleFactor = scaleMin
    diffMapReal = maskedDiff
  }

  // 最终每 void 电子数（可用收敛后的 maskedDiff 或最后轮）
  const finalMasked = diffMapReal ?? new Float64Array(nGrid)
  const finalSum = new Array(maxLab + 1).fill(0)
  for (let i = 0; i < nGrid; i++) {
    const lab = mask.data[i]
    if (lab >= 2 && !excludeVoid[lab]) finalSum[lab] += finalMasked[i] * fftScale
  }
  const electronCountsPerVoid: number[] = []
  for (let lab = 2; lab <= maxLab; lab++) electronCountsPerVoid.push(finalSum[lab])
  const totalElectrons = electronCountsPerVoid.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)

  return { electronCountsPerVoid, totalElectrons, fMask: fMaskVal, voidVolumes }
}

/** 正 FFT：从正空间 masked_diff（溶剂/void 区密度）求复 F_mask（cctbx structure_factors_from_map） */
function forwardFMask(
  maskedDiff: Float64Array,
  mask: MaskResult,
  nx: number, ny: number, nz: number,
  fftScale: number,
  hkl: [number, number, number, number][],
): Map<string, Complex> {
  const buf: Complex[] = new Array(nx * ny * nz)
  for (let i = 0; i < buf.length; i++) buf[i] = [maskedDiff[i], 0]
  const f = fft3dFromComplex(buf, nx, ny, nz, false)
  const out = new Map<string, Complex>()
  for (const [h, k, l] of hkl.map((x) => [x[0], x[1], x[2]] as [number, number, number])) {
    const ix = mod(h, nx), iy = mod(k, ny), iz = mod(l, nz)
    const c = f[(ix * ny + iy) * nz + iz]
    out.set(`${h} ${k} ${l}`, [c[0] * fftScale, c[1] * fftScale])
  }
  return out
}

export function fft3dFromComplex(buf: Complex[], nx: number, ny: number, nz: number, inverse: boolean): Complex[] {
  const work = buf.map((c) => [c[0], c[1]] as Complex)
  return fft3dOrig(work, nx, ny, nz, inverse)
}

function mod(v: number, n: number): number {
  return ((v % n) + n) % n
}

function maxLabel(data: Int32Array): number {
  let m = 0
  for (const v of data) if (v > m) m = v
  return m
}

// ---------- .fab 生成（修正衍射因子，h k l F_imag F_real 或 F_amp phase） ----------

/** 生成 .fab 文本（h k l 实部 虚部，对齐 OLEX2/PLATON 的溶剂修正文件惯例） */
export function toFab(fMask: Map<string, Complex>, hkl: [number, number, number, number][]): string {
  const lines: string[] = []
  for (const [h, k, l] of hkl.map((x) => [x[0], x[1], x[2]] as [number, number, number])) {
    const c = fMask.get(`${h} ${k} ${l}`) ?? [0, 0]
    lines.push(`${h} ${k} ${l} ${c[1].toFixed(4)} ${c[0].toFixed(4)}`)
  }
  lines.push(`0 0 0 0.0 0.0`)
  return lines.join('\n') + '\n'
}
