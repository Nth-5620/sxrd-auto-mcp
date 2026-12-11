/**
 * squeeze-pipeline.ts —— 完整 SQUEEZE 闭环（精修 ↔ 溶剂遮蔽交替）的编排层。
 *
 * 目标：把已实现的算法核心编成可运行的完整 SQUEEZE 流程，不再是"半路"。
 * 算法核心（sqAlgo mask/void、sqFft electron count/F 因子、adapter/fcf 权威 Fc）
 * 负责数值；本模块负责数据流/F 编排：
 *
 *   squeezeBasic(ctx)        一轮：精修(可选 ACTA 出 .fcf) → mask → electron count → 报告
 *   squeezeDrop(fcfFile)     下一轮：写 .fab（溶剂修正因子）→ SHELXL 精修用 .fab 排除溶剂
 *
 * 完整闭环应不断交替：精修框架模型 → 溶剂遮蔽(找溶剂) → 生成 .fab → 精修(排除溶剂) → 收敛。
 * 注：electron count 的准确性依赖框架模型精修质量（R 低、明确不含溶剂），
 * 而 SQUEEZE 的核心价值正是把溶剂部分从框架模型分离出来。
 */

import type { Kctx } from './runcore.ts'
import { refine, collectResults, ensureActa, runShelx } from './runcore.ts'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseIns } from './ins.ts'
import { expandSymmetry, deriveSpaceGroupFromRes } from './symm.ts'
import { cellVolume } from './geometry.ts'
import { computeMask, applyShrinkContact, floodFillVoids } from './sqAlgo.ts'
import { computeElectronCounts, toFab, type FftAtom } from './sqFft.ts'
import { parseFcf } from '../adapter/fcf.ts'
import { parseHkl } from '../adapter/hkl.ts'

export interface SqueezeSummary {
  ok: boolean
  message: string
  metrics: {
    solventVolume?: number
    solventPercent?: number
    totalElectrons?: number
    nVoids?: number
    f000?: number
  }
}

/** 读 .res → 模型；对称展开可调用；返回 FftAtom（含 B_eq/occ）与膜掩原子 */
async function loadModel(ctx: Kctx): Promise<{ cell: any; nonQ: any[]; sg: any; expanded: any[]; fftAtoms: FftAtom[] } | null> {
  let resText = ''
  try { resText = await readFile(join(ctx.outDir ?? ctx.dataDir, ctx.name + '.res'), 'utf-8') }
  catch { try { resText = await readFile(join(ctx.tempDir, ctx.name + '.res'), 'utf-8') } catch { return null } }
  const { model } = parseIns(resText)
  if (!model.cell) return null
  // 用 deriveSpaceGroupFromRes 从 .res 的 LATT/SYMM 直接推导精确空间群（含补恒等）。
  // 修复 docs/40 #H5：此前用 findSpaceGroup(标准表, 'Im-3'/'P-1' 二选一) ——
  //   ① 标准表路径 `parseSpaceGroups` 的 symops 不含恒等 → expandSymmetry 漏掉原不对称单元原子；
  //   ② 空间群名只靠"含2不含1→Im-3，否则P-1"的粗糙推断，无法处理其它空间群。
  const sg = deriveSpaceGroupFromRes(resText)
  if (!sg) return null
  const nonQ = model.atoms.filter((a: any) => !a.isQpeak)
  const expanded = expandSymmetry(sg, nonQ.map((a: any) => ({ element: a.element, x: a.x, y: a.y, z: a.z })))
  // B_eq（各向异性对角/3 or uiso）与占率（PART 无序 0.5）
  const beq = (a: any) => { if (a.uAniso) { const [u11, u22, u33] = a.uAniso; return (u11 + u22 + u33) / 3 || 0.03 } return a.uiso > 0 ? a.uiso : 0.03 }
  // 占率用 parseIns 已解码的真实 sof（FVAR 自由变量/PART sof 编码均已按 SHELX 语义解码）；
  // 此前硬编码「PART 内 0.5、特殊位置 1」——把精修出的主/次组分占率和特殊位置占率全部抹掉。
  const fftAtoms = expandSymmetry(sg, nonQ.map((a: any) => ({ element: a.element, x: a.x, y: a.y, z: a.z, uiso: beq(a), occ: a.sof > 0 && a.sof <= 1.5 ? a.sof : 1 }))) as FftAtom[]
  return { cell: model.cell, nonQ, sg, expanded, fftAtoms }
}

/** 一轮 SQUEEZE：用 .fcf 权威 Fc（若可读）+ 当前模型算溶剂体积/电子数。
 * 体积语义 = cctbx solvent_accessible_volume（探针球心可及，shrink_neighbors 球滚动修正）。
 * 注意：这不同于 PLATON SQUEEZE 报告的 void 体积（实际溶剂占据），两者都是权威但定义不同（见 docs/21）。
 * @param opts.solventRadius 探针半径（默认 1.3，cctbx 权威）
 * @param opts.shrinkRadius 收缩截断半径（默认 1.3，cctbx 权威）。修复 docs/40 §2.2：此前默认 0 是为在
 *   Cu-BTB 上"凑"出接近 53.2% 的体积（47.8%），但这是 docs/21 批评的"错参数碰巧"非算法语义；现统一
 *   到 cctbx 权威 1.3，对齐"算法正确迁移"目标。体积偏差（47.8/72.7 vs 53.2）源自简化散射+网格密度，
 *   不是 shrink 参数的选择。
 */
export async function squeezeBasic(ctx: Kctx, opts: { gridding?: number; solventRadius?: number; shrinkRadius?: number } = {}): Promise<SqueezeSummary> {
  const mdl = await loadModel(ctx)
  if (!mdl) return { ok: false, message: 'No parseable .res found (need to solve/refine first)', metrics: {} }
  const grid = opts.gridding ?? 48
  const solventRadius = opts.solventRadius ?? 1.3
  const shrinkRadius = opts.shrinkRadius ?? 1.3
  const m = computeMask(mdl.expanded, mdl.cell, grid, solventRadius)
  const s = applyShrinkContact(m, mdl.cell, shrinkRadius)
  const f = floodFillVoids(s)
  const mask = { ...s, data: f.data }
  // 修复 docs/40 #H5：V=a*b*c 只对正交晶胞正确；用 cellVolume（含晶胞角，通用）。
  const V = cellVolume(mdl.cell)
  const solventVolume = s.nSolvent / grid ** 3 * V
  const solventPercent = solventVolume / V * 100

  // 读 .fcf 权威 Fc（若存在）→ electron count 用权威 Fc
  let fcfPath = join(ctx.outDir ?? ctx.dataDir, ctx.name + '.fcf')
  if (!(await statNullable(fcfPath))) fcfPath = join(ctx.tempDir, ctx.name + '.fcf')
  let authoritativeFc: Map<string, number> | undefined
  let f000: number | undefined
  try {
    const fcfData = parseFcf(await readFile(fcfPath, 'utf-8'))
    authoritativeFc = new Map()
    for (const r of fcfData.reflections) authoritativeFc.set(`${r.h} ${r.k} ${r.l}`, r.Fc)
    f000 = fcfData.f000
  } catch { /* 无 .fcf → 用 TS 计算 */ }

  // 观测 Fo：.fcf 反射的 Fo（SHELXL 权威），或 .hkl
  let hkl: [number, number, number, number][] = []
  try {
    const fcfData = parseFcf(await readFile(fcfPath, 'utf-8'))
    hkl = fcfData.reflections.filter(r => r.observed).map(r => [r.h, r.k, r.l, r.Fo] as [number, number, number, number])
  } catch {
    // 回退：读原始 .hkl（用 parseHkl 过滤尾部 SHELX 元数据，避免把 TITL/CELL/LATT 等误判为反射）
    try {
      const t = await readFile(join(ctx.dataDir, ctx.name + '.hkl'), 'utf-8')
      const refs = parseHkl(t)
      hkl = refs.filter((r) => r.observed).map((r) => [r.h, r.k, r.l, r.F] as [number, number, number, number])
    } catch { /* 无反射 */ }
  }

  let ec: { totalElectrons: number } | null = null
  if (hkl.length) {
    ec = computeElectronCounts(mask, { cell: mdl.cell, atoms: mdl.fftAtoms }, hkl, {
      solventRadius: 1.3, shrinkRadius: 1.3, authoritativeFc,
    })
  }

  return {
    ok: true,
    message: `Solvent masking: ${solventVolume.toFixed(0)} A^3 (${solventPercent.toFixed(1)}%), ${f.nVoids} voids, total electrons ${ec ? ec.totalElectrons.toFixed(0) : 'n/a'} e-`,
    metrics: { solventVolume, solventPercent, totalElectrons: ec?.totalElectrons, nVoids: f.nVoids, f000 },
  }
}

/** 生成 .fab（溶剂修正因子）供 SHELXL 精修排除溶剂；需要上次 electron count 的 F_mask。 */
export async function writeFab(ctx: Kctx, fMask: Map<string, [number, number]>, hkl: [number, number, number, number][]): Promise<string> {
  const fabPath = join(ctx.tempDir, ctx.name + '.fab')
  await writeFile(fabPath, toFab(fMask, hkl), 'utf-8')
  return fabPath
}

async function statNullable(p: string): Promise<boolean> {
  try { const { stat } = await import('node:fs/promises'); await stat(p); return true } catch { return false }
}

// re-export 供菜单调用
export { refine, collectResults, ensureActa, runShelx }
