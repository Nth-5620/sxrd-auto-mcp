/**
 * checkcif.ts —— 在线 CheckCIF 的插件层薄封装。
 *
 * 职责（与 runcore 机制缝合，headless）：
 *   1. 确保当前模型有 .cif（无则补 ACTA + 重跑 SHELXL 生成，复用 runcore 机制）
 *   2. 读 .cif 内容，调 adapter/checkcif 的在线校验（IUCr）
 *   3. 返回结构化告警摘要（A/B/C/G），供披露式菜单/AI 决策
 *
 * 说明：在线 CheckCIF 是 OLEX2 的真实实现（OlexCheckCIF.py → vm02.iucr.org），
 *   无 platon.exe / cctbx 依赖，只需运行环境有 Node 22 原生 fetch。
 *   网络失败时返回可操作错误（联网重试/降级到确定性判据），不阻塞精修主流程。
 */

import { CHECKCIF_OFFLINE_ERROR, isOfflineMode, runCheckCif, type CheckCifResult } from '../adapter/checkcif.ts'
import type { Kctx } from './runcore.ts'
import { collectResults } from './runcore.ts'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 找到当前模型的 .cif（优先 outDir/dataDir；无则生成）并读内容。
 * 生成失败时给带指引的明确错误（本机 shelxl 构建不写 ACTA CIF，实测验证——审核报告 §3.4）。 */
export async function loadOrGenerateCif(ctx: Kctx): Promise<{ cif: string; generated: boolean; error?: string }> {
  const dir = ctx.outDir ?? ctx.dataDir
  const p = join(dir, ctx.name + '.cif')
  try {
    await stat(p)
    return { cif: await readFile(p, 'utf-8'), generated: false }
  } catch {
    // 无 .cif → 补 ACTA 生成（collectResults 的 wantCif 路径）
    const r = await collectResults(ctx, { wantCif: true })
    if (r.products.some((x) => x.endsWith('.cif'))) {
      return { cif: await readFile(p, 'utf-8').catch(() => ''), generated: true }
    }
    const detail = r.messages.find((m) => m.includes('CIF NOT generated'))
    return { cif: '', generated: false, error: detail
      ? `No .cif generated. ${detail.replace('[collect] CIF NOT generated — ', '')}`
      : 'No .cif generated (need solved/refined model). Run ACTA refine first.' }
  }
}

/**
 * 在线 CheckCIF：生成/找 .cif → 上传 IUCr → 返回告警摘要。
 * 离线模式（CRYSTAL_OFFLINE=1）在最前面直接返回——连"生成 .cif"的 SHELXL 重跑都不做，
 * 保证离线时零副作用、零外发。
 * @param ctx 内核上下文（.cif 位置/基名）
 * @param deps 可注入 fetch/endpoint（单测 mock）；默认原生 fetch
 */
export async function checkCifStructure(ctx: Kctx, deps: { fetch?: (u: string, i?: RequestInit) => Promise<Response>; endpoint?: string; offline?: boolean } = {}): Promise<CheckCifResult> {
  if (isOfflineMode(deps)) {
    return { ok: false, summary: { A: 0, B: 0, C: 0, G: 0, total: 0 }, alerts: [], error: CHECKCIF_OFFLINE_ERROR }
  }
  const { cif, generated, error } = await loadOrGenerateCif(ctx)
  if (error && !cif) {
    return { ok: false, summary: { A: 0, B: 0, C: 0, G: 0, total: 0 }, alerts: [], error }
  }
  const r = await runCheckCif(cif, deps)
  return r
}
