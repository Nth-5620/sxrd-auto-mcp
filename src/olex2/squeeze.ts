/**
 * squeeze.ts —— 溶剂遮蔽（SQUEEZE）分析层的 TS 重写。
 *
 * 从 cctbx smtbx/masks/__init__.py + cctbx/masks/around_atoms.h + flood_fill.h
 * 忠实迁移（BSD）。①shrink_neighbors 球滚动修正、②FFT 差分图积分 均在此落地，
 * 几何/三态 mask/空腔核心在 sqAlgo.ts（本文件负责参数浇铸 + 报告组装 + FFT）。
 *
 * 语义（对齐 cctbx）：
 *   1. 网格化晶胞（gridding 由 resolution_factor / d_min + Shannon 定理决定）
 *   2. around_atoms 三态 mask：0=原子内部、-1=接触面、1=溶剂可达
 *   3. compute_contact_surface（shrink_neighbors 球滚动修正）
 *   4. flood_fill 周期性连通域 → 独立 void（2,3,...）
 *   5. 溶剂可及体积 = n_solvent / n_grid * V
 *   6. 电子数 = 差分图 FFT 积分（electron_counts_per_void）
 *
 * 说明：用户明确「算法正确迁移（对齐 cctbx/OLEX2 语义），非数字逐位一致」。
 */

import { cellVolume } from './geometry.ts'
import type { Cell } from './ins.ts'
import { computeMask, applyShrinkContact, floodFillVoids, type MaskResult, VDW_RADII, vdwRadiusCctbx } from './sqAlgo.ts'
import { computeElectronCounts, type FftAtom } from './sqFft.ts'

export interface MaskAtom {
  element: string
  x: number
  y: number
  z: number
}

// VDW 半径表（cctbx 权威）的唯一来源在 sqAlgo.ts；此处 re-export 保持既有接口（reliability.ts 用 vdwRadius）。
export { VDW_RADII }
export const vdwRadius = vdwRadiusCctbx

export interface SqueezeVoid {
  volume: number
  center: [number, number, number]
  gridPoints: number
  electronCount?: number
}

export interface SqueezeResult {
  gridding: [number, number, number]
  solventAccessibleVolume: number
  solventPercent: number
  nVoids: number
  voids: SqueezeVoid[]
  /** 溶剂总电子数（差分图 FFT 积分；未提供观测 F 时 undefined） */
  totalElectrons?: number
  solventRadius: number
  shrinkRadius: number
  ok: boolean
  /** 内部：三态 mask / 空腔（供 FFT / 调试） */
  mask?: MaskResult
}

/**
 * 溶剂可及体积分析（公共 API，runcore-menu 依赖）。
 * @param atoms 原子（分数坐标，需已含对称展开的完整晶胞原子）
 * @param cell 晶胞
 * @param opts solventRadius(默认1.3 Å)、shrinkRadius(默认1.3)、gridding(默认 60)
 */
export function solventAccessibleVolume(
  atoms: MaskAtom[],
  cell: Cell,
  opts: { solventRadius?: number; shrinkRadius?: number; gridding?: number } = {},
): SqueezeResult {
  const solventRadius = opts.solventRadius ?? 1.3
  const shrinkRadius = opts.shrinkRadius ?? 1.3
  const grid = opts.gridding ?? 60
  const volume = cellVolume(cell)

  // 1) 三态 mask（around_atoms compute_accessible_surface）
  const mask = computeMask(atoms, cell, grid, solventRadius)
  // 2) shrink 球滚动修正（compute_contact_surface，①）
  const shrunk = applyShrinkContact(mask, cell, shrinkRadius)
  // 3) flood_fill 周期性连通域 → 独立 void（带 void 标号 ≥2 的 data）
  const fl = floodFillVoids(shrunk)

  const total = grid * grid * grid
  const solventVolume = shrunk.nSolvent / total * volume
  const voids: SqueezeVoid[] = fl.gridPointsPerVoid.map((gp, i) => ({
    volume: gp / total * volume,
    center: fl.centersFrac[i],
    gridPoints: gp,
    electronCount: undefined,
  }))

  // mask 存的是 floodFill 后的 data（void 标号 ≥2），供后续 electronCounts 正确积分
  const voidMask: MaskResult = { ...shrunk, data: fl.data }

  return {
    gridding: [grid, grid, grid],
    solventAccessibleVolume: solventVolume,
    solventPercent: (solventVolume / volume) * 100,
    nVoids: fl.nVoids,
    voids,
    solventRadius,
    shrinkRadius,
    ok: true,
    mask: voidMask,
  }
}

/**
 * 计算溶剂电子数（差分图 FFT 积分，②）。
 * 需要完整模型 + 观测 F（.hkl）。若缺观测，可选回退到 van der Sluis & Spek 迭代，
 * 但需 f_calc。输出会填充 result.voids[].electronCount 与 result.totalElectrons，
 * 并生成 .fab（修正衍射因子）。详见 sqFft.ts。
 */
/**
 * 计算溶剂电子数（差分图 FFT 积分，②）。用于 solver 有了模型 + 观测 hkl 后，
 * 把 electronCount 填进 result.voids 与 totalElectrons。详见 sqFft.ts（迭代收敛）。
 * @param result 已含 mask（floodFill 后，带 void 标号）的 SqueezeResult
 * @param model 完整模型（cell + 原子，含 uiso/occ；未给则默认 0.02/1）
 * @param hkl [h, k, l, F_obs] 观测反射
 */
export function computeElectronCountsForResult(
  result: SqueezeResult,
  model: { cell: Cell; atoms: FftAtom[] },
  hkl: [number, number, number, number][],
  opts: { maxCycles?: number } = {},
): SqueezeResult {
  if (!result.mask) return result
  const r = computeElectronCounts(result.mask, model, hkl, {
    solventRadius: result.solventRadius,
    shrinkRadius: result.shrinkRadius,
    maxCycles: opts.maxCycles,
  })
  result.voids = result.voids.map((v, i) => ({ ...v, electronCount: r.electronCountsPerVoid[i] }))
  result.totalElectrons = r.totalElectrons
  return result
}
