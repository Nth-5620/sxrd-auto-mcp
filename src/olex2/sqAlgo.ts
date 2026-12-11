/**
 * sqAlgo.ts —— SQUEEZE 算法的确定性核心（从 cctbx smtbx/masks/__init__.py +
 * cctbx/masks/around_atoms.h 忠实迁移，BSD 开源）。
 *
 * 独立于 squeeze.ts，只做「几何 → 三态 mask + 空腔」的纯计算：
 *   - around_atoms 的三态 mask：0=原子内部、-1=接触面(探针球心环带)、1=溶剂可达
 *   - compute_contact_surface（shrink_neighbors 球滚动修正）：
 *       接触面点若在 shrink 半径内有真溶剂点⇒重连回溶剂(1)，否则坍缩为 0
 *   - 周期性 flood_fill：把 1 连通域标为独立 void（2,3,...），对应 cctbx
 *     cctbx/masks/flood_fill.h（c_grid_periodic 边界 wrap）
 *
 * 性能：cctbx 用「包围盒(box-loop) + 度量张量步进距离」，只遍历原子 cutoff 半径
 * 范围内的格点，避免 O(网格×原子×27 镜像)。这正好解决 HANDOFF 6.1 的性能瓶颈。
 */

import type { Cell } from './ins.ts'

// ---------- cctbx 范德华半径权威表（cctbx eltbx/van_der_waals_radii.py，BSD） ----------
// SQUEEZE 的 around_atoms 语义要求 vdW 半径用 cctbx 权威表；此前的 `elements.ts` 用的是 OLEX2
// ptablex 半径（C=1.70/Cu=1.56），与 cctbx（C=1.775/Cu=1.40）不一致，导致 mask 接触面范围偏差
// （docs/40 §2.2 中）。现让 computeMask 直接用这份 cctbx 权威表。squeeze.ts 从本模块 re-export。
export const VDW_RADII: Record<string, number> = {
  H: 1.20, D: 1.20, He: 1.40, Li: 1.82, Be: 0.63, B: 1.75,
  C: 1.775, N: 1.50, O: 1.45, F: 1.47, Ne: 1.54, Na: 2.27,
  Mg: 1.73, Al: 1.50, Si: 2.10, P: 1.90, S: 1.80, Cl: 1.75,
  Ar: 1.88, K: 2.75, Ca: 1.95, Sc: 1.32, Ti: 1.95, V: 1.06,
  Cr: 1.13, Mn: 1.19, Fe: 1.26, Co: 1.13, Ni: 1.63, Cu: 1.40,
  Zn: 1.39, Ga: 1.87, Ge: 1.48, As: 0.83, Se: 1.90, Br: 1.85,
  Kr: 2.02, Rb: 2.65, Sr: 2.02, Y: 1.61, Zr: 1.42, Nb: 1.33,
  Mo: 1.75, Tc: 2.00, Ru: 1.20, Rh: 1.22, Pd: 1.63, Ag: 1.72,
  Cd: 1.58, In: 1.93, Sn: 2.17, Sb: 1.12, Te: 1.26, I: 1.98,
  Xe: 2.16, Cs: 3.01, Ba: 2.41, La: 1.83, Ce: 1.86, Pr: 1.62,
  Nd: 1.79, Pm: 1.76, Sm: 1.74, Eu: 1.96, Gd: 1.69, Tb: 1.66,
  Dy: 1.63, Ho: 1.61, Er: 1.59, Tm: 1.57, Yb: 1.54, Lu: 1.53,
  Hf: 1.40, Ta: 1.22, W: 1.26, Re: 1.30, Os: 1.58, Ir: 1.22,
  Pt: 1.72, Au: 1.66, Hg: 1.55, Tl: 1.96, Pb: 2.02, Bi: 1.73,
  Po: 1.21, At: 1.12, Rn: 2.30, Fr: 3.24, Ra: 2.57, Ac: 2.12,
}

/** SQUEEZE 的 vdW 半径（cctbx 权威表） */
export function vdwRadiusCctbx(element: string): number {
  return VDW_RADII[element] ?? 1.8
}

// ---------- 度量张量 / 倒易参数（对应 cctbx unit_cell metrical_matrix） ----------

/** 度量张量 G（分数坐标差 → 距离平方的二次型）。mr 名称对齐 around_atoms.h。 */
export interface MetricTensor {
  mr1: number // a*a
  mr2: number // a*b*cos(gamma)
  mr3: number // a*c*cos(beta)
  mr5: number // b*b
  mr6: number // c*b*cos(alpha)
  mr9: number // c*c
}

/** 由晶胞参数构建度量张量（cctbx unit_cell.metrical_matrix() >= 0 的 6 元组） */
export function buildMetricTensor(cell: Cell): MetricTensor {
  const ar = (cell.alpha * Math.PI) / 180
  const br = (cell.beta * Math.PI) / 180
  const gr = (cell.gamma * Math.PI) / 180
  return {
    mr1: cell.a * cell.a,
    mr2: cell.a * cell.b * Math.cos(gr),
    mr3: cell.a * cell.c * Math.cos(br),
    mr5: cell.b * cell.b,
    mr6: cell.c * cell.b * Math.cos(ar),
    mr9: cell.c * cell.c,
  }
}

/** 晶胞体积 V（= sqrt(det G)） */
export function cellVolumeFromMetric(cell: Cell): number {
  const g = buildMetricTensor(cell)
  const det = g.mr1 * g.mr5 * g.mr9
    + 2 * g.mr2 * g.mr3 * g.mr6
    - g.mr1 * g.mr6 * g.mr6
    - g.mr5 * g.mr3 * g.mr3
    - g.mr9 * g.mr2 * g.mr2
  return Math.sqrt(Math.max(0, det))
}

/** 倒易晶格参数 a*, b*, c* = (bc sinα)/V, (ca sinβ)/V, (ab sinγ)/V
 * （cctbx unit_cell.reciprocal_parameters()；用于包围盒半径 cutoff*rp[i]） */
export function reciprocalParameters(cell: Cell): [number, number, number] {
  const V = cellVolumeFromMetric(cell) || 1
  const ar = (cell.alpha * Math.PI) / 180
  const br = (cell.beta * Math.PI) / 180
  const gr = (cell.gamma * Math.PI) / 180
  return [
    (cell.b * cell.c * Math.sin(ar)) / V,
    (cell.c * cell.a * Math.sin(br)) / V,
    (cell.a * cell.b * Math.sin(gr)) / V,
  ]
}

/** 分数坐标距离平方（度量张量二次型），对应 around_atoms.h 的 dist_c */
export function fracDistSq(
  dx: number, dy: number, dz: number, g: MetricTensor,
): number {
  return g.mr1 * dx * dx + g.mr5 * dy * dy + g.mr9 * dz * dz
    + 2 * g.mr2 * dx * dy + 2 * g.mr3 * dx * dz + 2 * g.mr6 * dy * dz
}

/** 分数坐标欧氏距离（含最小镜像规约） */
export function fracDist(dx: number, dy: number, dz: number, g: MetricTensor): number {
  return Math.sqrt(Math.max(0, fracDistSq(dx, dy, dz, g)))
}

// ---------- determine_gridding（Shannon 采样，决定 n_real） ----------

/**
 * 决定网格数 n_real[i]（cctbx maptbx.crystal_gridding + determine_gridding 语义）。
 * 基于 Shannon 采样定理：网格点数须足以分辨 d_min 的最细波纹。
 * 简化：n[i] = ceil( resolution_factor 衰减 + 2*d[i]/d_min )，并做因数分解到 3-smooth
 * （仅小质因数乘积，符合 FFT 友好）。cctbx 默认 resolution_factor=1/4。
 */
export function determineGridding(
  cell: Cell,
  dMin: number,
  resolutionFactor = 1 / 4,
): [number, number, number] {
  // 每个方向：n_ideal = 晶胞长度 / 有效 d_min（≤ d_min*2 的 Shannon 上限取倒）
  // cctbx 用 n[i] >= 2 * d[i] / d_min（保守），再乘 resolution_factor 修正
  const n = [cell.a, cell.b, cell.c].map((len) => {
    const ideal = (2 * len / dMin) * resolutionFactor
    return nextSmooth3(Math.max(4, Math.ceil(ideal)))
  })
  return [n[0], n[1], n[2]]
}

/** 返回 ≥x 的最小 3-smooth 数（2^a*3^b），符合 FFT 友好网格 */
function nextSmooth3(x: number): number {
  let best = x
  for (let b = 0; Math.pow(3, b) < x * 2 + 10; b++) {
    for (let a = 0; Math.pow(2, a) * Math.pow(3, b) < x * 2 + 10; a++) {
      const cand = Math.pow(2, a) * Math.pow(3, b)
      if (cand >= x && cand < best) best = cand
    }
  }
  return Math.round(best)
}

// ---------- 三态 mask（around_atoms.h compute_accessible_surface） ----------

/**
 * 三态值语义（对齐 cctbx around_atoms）：
 *   data[i] = 0  : 原子内部（在某一 atomic vdw 半径内）
 *   data[i] = -1 : 接触面（在 vdw+probe 半径内但不在原子 vdw 半径内，
 *                  即探针球心可到达的"外表面壳"）
 *   data[i] = 1  : 溶剂可达（超出所有 vdw+probe，探针球心自由）
 */
export interface MaskResult {
  data: Int32Array
  nx: number
  ny: number
  nz: number
  /** 溶剂可达格点数（值==1，对应 cctbx n_solvent） */
  nSolvent: number
  /** 溶剂可及体积占比（仅 mask，未含 shrink；cctbx accessible_surface_fraction） */
  accessibleFraction: number
}

/** 规约到 [0, n)，等价 cctbx scitbx::math::mod_positive / C++ % */
function modPositive(v: number, n: number): number {
  return ((v % n) + n) % n
}

/**
 * 生成三态 mask（around_atoms.h compute_accessible_surface 忠实迁移）。
 * @param atoms 分数坐标 + element（需已含对称展开的完整晶胞原子）
 * @param cell 晶胞
 * @param grid 网格数 nx=ny=nz
 * @param solventRadius 探针半径（默认 1.3）
 */
export function computeMask(
  atoms: { element: string; x: number; y: number; z: number }[],
  cell: Cell,
  grid: number,
  solventRadius = 1.3,
): MaskResult {
  const g = buildMetricTensor(cell)
  const rp = reciprocalParameters(cell)
  const nx = grid, ny = grid, nz = grid
  const total = nx * ny * nz
  const data = new Int32Array(total).fill(1) // 先默认全部溶剂可达

  let nSolvent = total // 对齐 cctbx n_solvent，随进入 cutoff 的 1→其他 递减
  const sx = 1 / nx, sy = 1 / ny, sz = 1 / nz

  for (const a of atoms) {
    const atmrad = vdwRadiusCctbx(a.element)
    const cutoff = atmrad + solventRadius
    const radsq = atmrad * atmrad
    const cutoffsq = cutoff * cutoff
    const xf = a.x, yf = a.y, zf = a.z

    // 包围盒（xyz 在分数空间的允许范围，对齐 around_atoms.h x1box/x2box）
    const x1box = Math.floor(nx * (xf - cutoff * rp[0]))
    const x2box = Math.ceil(nx * (xf + cutoff * rp[0]))
    const y1box = Math.floor(ny * (yf - cutoff * rp[1]))
    const y2box = Math.ceil(ny * (yf + cutoff * rp[1]))
    const z1box = Math.floor(nz * (zf - cutoff * rp[2]))
    const z2box = Math.ceil(nz * (zf + cutoff * rp[2]))

    for (let kx = x1box; kx <= x2box; kx++) {
      const mx = modPositive(kx, nx)
      const fx = kx * sx
      for (let ky = y1box; ky <= y2box; ky++) {
        const my = modPositive(ky, ny)
        const fy = ky * sy
        for (let kz = z1box; kz <= z2box; kz++) {
          const mz = modPositive(kz, nz)
          const fz = kz * sz
          // 到原子（含 PBC 最小镜像）的分数位移，规约到最近格子原胞
          const dx = (fx - xf) - Math.round(fx - xf)
          const dy = (fy - yf) - Math.round(fy - yf)
          const dz = (fz - zf) - Math.round(fz - zf)
          const distSq = fracDistSq(dx, dy, dz, g)
          if (distSq >= cutoffsq) continue
          const idx = (mx * ny + my) * nz + mz
          const cur = data[idx]
          // 对齐 cctbx：进入 cutoff 的溶剂点(1)先减 n_solvent
          if (cur === 1) nSolvent--
          if (distSq < radsq) {
            // 原子内部 → 0（0/-1 均覆盖为 0）
            if (cur !== 0) data[idx] = 0
          } else if (cur !== 0) {
            // 接触面 → -1（0 保持，1→-1，-1 保持）
            data[idx] = -1
          }
        }
      }
    }
  }

  return {
    data, nx, ny, nz,
    nSolvent,
    accessibleFraction: nSolvent / total,
  }
}

// ---------- shrink_neighbors 球滚动修正（compute_contact_surface） ----------

/**
 * shrink_neighbors：预计算每个 (mx,my) → 其 shrink 半径内可达的 mz 列表。
 * 对应 around_atoms.h 的 shrink_neighbors 结构（low/high 盒 + 周期 mod）。
 * 仅遍历 shrink 球内格点，用度量张量的 fracDistSq 判断距离 < shrink²。
 */
function buildShrinkNeighbors(
  cell: Cell,
  nx: number, ny: number, nz: number,
  shrinkRadius: number,
): Map<number, number[]> {
  const g = buildMetricTensor(cell)
  const rp = reciprocalParameters(cell)
  const shrinksq = shrinkRadius * shrinkRadius
  // key = mx*ny + my → list of mz
  const table = new Map<number, number[]>()
  // low/high 数组（对齐 cctbx：x = shrink * rp[i] * n[i]）
  const low = [0, 0, 0], high = [0, 0, 0]
  for (let i = 0; i < 3; i++) {
    const x = shrinkRadius * rp[i] * [nx, ny, nz][i]
    low[i] = Math.floor(-x)
    high[i] = Math.ceil(x)
  }
  for (let p0 = low[0]; p0 <= high[0]; p0++) {
    const m0 = modPositive(p0, nx)
    for (let p1 = low[1]; p1 <= high[1]; p1++) {
      const m1 = modPositive(p1, ny)
      for (let p2 = low[2]; p2 <= high[2]; p2++) {
        const d = fracDist(p0 / nx, p1 / ny, p2 / nz, g)
        if (d * d < shrinksq) {
          const key = m0 * ny + m1
          let list = table.get(key)
          if (!list) { list = []; table.set(key, list) }
          list.push(modPositive(p2, nz))
        }
      }
    }
  }
  return table
}

/**
 * compute_contact_surface（shrink 球滚动修正）忠实迁移。
 * 对每个接触面点(-1)：在其 shrink 半径内的邻域中寻找「真溶剂点(1)」——
 * 若有 ⇒ 该点重连回溶剂(1)（探针可从该处滚动通过）；无 ⇒ 坍缩为非溶剂(0)。
 * ①shrink_neighbors 球滚动修正 即此。
 */
export function applyShrinkContact(
  mask: MaskResult,
  cell: Cell,
  shrinkRadius: number,
): MaskResult {
  const { data, nx, ny, nz } = mask
  // 不修改输入 mask.data（避免污染 —— 复用/多次调用会读到被改过的 -1）；
  // 基于副本写入新数组。shrink=0 同理新建，不改原。
  const out = Int32Array.from(data)
  if (shrinkRadius === 0) {
    // cctbx：shrink=0 时把 -1 全改为 0
    for (let i = 0; i < out.length; i++) if (out[i] === -1) out[i] = 0
    return { ...mask, data: out, nSolvent: countSolvent(data), accessibleFraction: countSolvent(data) / data.length }
  }

  const datacopy = Int32Array.from(data)
  const table = buildShrinkNeighbors(cell, nx, ny, nz, shrinkRadius)
  let nSolvent = 0
  for (let ilxyz = 0; ilxyz < datacopy.length; ilxyz++) {
    if (datacopy[ilxyz] !== -1) { if (datacopy[ilxyz] === 1) nSolvent++; continue }
    // 该点是接触面：检查 shrink 邻域有无真溶剂点(1)
    const ly = Math.floor(ilxyz / nz)
    const lz = ilxyz - ly * nz
    const lx = Math.floor(ly / ny)
    let found = false
    for (const [mxOff, list] of table) {
      const mx = modPositive(lx + Math.floor(mxOff / ny), nx)
      const mxBase = mx * ny
      const my = modPositive(ly + (mxOff % ny), ny)
      const rowBase = (mxBase + my) * nz
      for (const mzOff of list) {
        const mz = modPositive(lz + mzOff, nz)
        if (datacopy[rowBase + mz] === 1) { found = true; break }
      }
      if (found) break
    }
    if (found) { out[ilxyz] = 1; nSolvent++ } else { out[ilxyz] = 0 }
  }
  const total = out.length
  return { ...mask, data: out, nSolvent, accessibleFraction: nSolvent / total }
}

function countSolvent(data: Int32Array): number {
  let n = 0
  for (let i = 0; i < data.length; i++) if (data[i] === 1) n++
  return n
}

// ---------- 周期性 flood_fill（flood_fill.h） ----------

/**
 * 周期性洪水填充：把 mask 中所有「1(溶剂)」的连通域分别标为 2,3,...（独立 void）。
 * 与 cctbx flood_fill.h 一致（边界 wrap，即 c_grid_periodic 语义）。
 * 返回：翻转后的 data + 每个 void 的格点数 + 质心（分数坐标）。
 */
export interface VoidResult {
  data: Int32Array
  nVoids: number
  gridPointsPerVoid: number[]
  centersFrac: [number, number, number][]
}

const FACE6: [number, number, number][] = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
]

export function floodFillVoids(
  mask: MaskResult,
): VoidResult {
  const { data, nx, ny, nz } = mask
  const out = Int32Array.from(data)
  const total = nx * ny * nz
  const gridPointsPerVoid: number[] = []
  const centersFrac: [number, number, number][] = []
  let nVoids = 0
  let replacement = 2
  const stack: number[] = []

  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      for (let k = 0; k < nz; k++) {
        if (out[(i * ny + j) * nz + k] !== 1) continue
        // 新 void：标 replacement，收集质心
        stack.length = 0
        stack.push((i * ny + j) * nz + k)
        out[(i * ny + j) * nz + k] = replacement
        let count = 0
        let sx = 0, sy = 0, sz = 0
        nVoids++
        while (stack.length) {
          const idx = stack.pop()!
          const ix = Math.floor(idx / (ny * nz))
          const iy = Math.floor((idx % (ny * nz)) / nz)
          const iz = idx % nz
          count++
          sx += ix; sy += iy; sz += iz
          for (const [dx, dy, dz] of FACE6) {
            const nix = modPositive(ix + dx, nx)
            const niy = modPositive(iy + dy, ny)
            const niz = modPositive(iz + dz, nz)
            const nid = (nix * ny + niy) * nz + niz
            if (out[nid] === 1) {
              out[nid] = replacement
              stack.push(nid)
            }
          }
        }
        gridPointsPerVoid.push(count)
        centersFrac.push([sx / count / nx, sy / count / ny, sz / count / nz])
        replacement++
      }
    }
  }
  return { data: out, nVoids, gridPointsPerVoid, centersFrac }
}
