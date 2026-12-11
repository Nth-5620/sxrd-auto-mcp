/**
 * checkcif.ts —— 在线 CheckCIF 适配器（IUCr，无 platon/cctbx 依赖）。
 *
 * 背景（OLEX2 权威参考 /d/OLEX2/olex2/etc/scripts/OlexCheckCIF.py）：
 *   IUCr 在线 CheckCIF 是 OLEX2 的实际实现方式（非自带 PLATON），
 *   POST multipart/form-data 到 `http://vm02.iucr.org/cgi-bin/checkcif.pl`，
 *   参数 `runtype=symmonly`、`referer=checkcif_server`、`outputtype=html`、`file=<.cif>`，
 *   返回 `<name>_checkcif_report.html`。
 *
 * 本适配器：
 *   - 用 Node 22 原生 fetch + FormData + Blob（无外部依赖）上传 .cif
 *   - 可注入 fetch/endpoint 便于单测 mock（不真联网）
 *   - 解析返回 HTML 的 PLATON 警报（Alert level A/B/C/G + PLAT###），
 *     输出结构化 alerts（等级/PLAT码/描述/建议），供 AI 决策。
 *
 * 警报语义（Crystallographer Agent 专家思维）：
 *   A=必须解决，B=强烈建议，C=检查/解释，G=一般建议（docs 11/13，K-Dense AGENTS.md）。
 */

export interface CheckCifAlert {
  code: string         // PLAT### 或其它码非空则用，可为空
  level: 'A' | 'B' | 'C' | 'G'
  text: string         // 描述（该行完整文本）
}

export interface CheckCifResult {
  ok: boolean
  /** 告警摘要：A/B/C/G 各等级计数 */
  summary: { A: number; B: number; C: number; G: number; total: number }
  alerts: CheckCifAlert[]
  /** 原始 HTML 回收段（有限，便于调试） */
  rawSnippet?: string
  error?: string
}

/** 依赖注入：run 用真实 fetch；单测用 mock */
export interface CheckCifDeps {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  endpoint?: string
  timeoutMs?: number
  /** 强制离线（单测用）；缺省读环境变量 CRYSTAL_OFFLINE，见 isOfflineMode */
  offline?: boolean
}

const DEFAULT_ENDPOINT = 'http://vm02.iucr.org/cgi-bin/checkcif.pl'

// ---------- 离线保护（真实需求：无人值守的 agent 测试不能把未发表结构发到外网） ----------
//
// CheckCIF 是本仓库**唯一**会把结构数据发往外部的操作：把 .cif 以明文 HTTP POST 上传到 IUCr。
// 一旦由 LLM 自主触发，用户未必知情。CRYSTAL_OFFLINE=1 时在"任何网络动作之前"一刀切断，
// 并返回说明性错误（告诉 agent 数据没有被上传、有哪些替代做法）。

const EMPTY_SUMMARY = (): CheckCifResult['summary'] => ({ A: 0, B: 0, C: 0, G: 0, total: 0 })

/** 离线错误的可识别标记（测试台 O1 检查项据此判定"尝试过但没有外发"）。 */
export const OFFLINE_MARKER = 'CRYSTAL_OFFLINE'

export const CHECKCIF_OFFLINE_ERROR =
  'CheckCIF is disabled: this server runs in offline mode (CRYSTAL_OFFLINE=1). ' +
  'The structure was NOT uploaded anywhere. Online CheckCIF would send the CIF over plain HTTP to the IUCr server; ' +
  'only the user may enable it (restart the server without CRYSTAL_OFFLINE, or ask the user to run CheckCIF themselves). ' +
  'Local alternatives: structure analysis options (structure_overview / structure_summary / structure_focus), or PLATON locally if installed.'

/** 是否离线模式：opts.offline 优先，否则读环境变量 CRYSTAL_OFFLINE（非空且不是 0/false/no/off 即为真）。 */
export function isOfflineMode(opts?: { offline?: boolean }): boolean {
  if (opts?.offline != null) return opts.offline
  const v = (process.env.CRYSTAL_OFFLINE ?? '').trim().toLowerCase()
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no' && v !== 'off'
}

/** 从 CheckCIF 报告 HTML 提取 PLATON 警报。
 * 报告含类似 `<td class="alert">PLAT041 Alert level A ...` 或 `PLAT042 Alert level B ...` 的行。
 * 解析策略（对多样 HTML 稳健）：逐行扫描，匹配 `Alert level` + `PLAT###`。 */
export function parseCheckCifHtml(html: string): CheckCifAlert[] {
  const alerts: CheckCifAlert[] = []
  // 剥离标签后按行处理，保留层级与 PLAT 码
  const lines = html.replace(/<[^>]+>/g, ' ').split(/\r?\n/)
  // 累计当前 Alert 段的文本（警报多行描述）
  let curLevel: 'A' | 'B' | 'C' | 'G' | null = null
  let curCode = ''
  let curText: string[] = []

  const flush = () => {
    if (curLevel && curText.join(' ').trim()) {
      alerts.push({ code: curCode, level: curLevel, text: curText.join(' ').replace(/\s+/g, ' ').trim() })
    }
    curLevel = null; curText = []
  }

  for (const raw of lines) {
    const t = raw.trim()
    if (!t) continue
    // 匹配 `Alert level A`（大小写不敏感，可能有空格分隔）
    const lvlM = t.match(/Alert\s+level\s*:?\s*([A-G])/i)
    if (lvlM) {
      flush()  // 上一个警报结束
      const lvl = lvlM[1].toUpperCase() as 'A' | 'B' | 'C' | 'G'
      // 只在 A/B/C/G 内记录（级别 D/E/F 在 PLATON 里不常用，但保留扩展）
      if (['A', 'B', 'C', 'G'].includes(lvl)) curLevel = lvl
      else curLevel = lvl
      // 行内可能同时含 PLAT### 码
      const codeM = t.match(/PLAT\d{3}/)
      curCode = codeM ? codeM[0] : ''
      curText = [t]
      continue
    }
    // 未处于 Alert 段则忽略（跳到下一个 Alert level 标记）
    if (!curLevel) continue
    // 该行若无新的 Alert level，则追加为描述（PLAT 码在行内则替换）
    const codeM = t.match(/PLAT\d{3}/)
    if (codeM && !curCode) curCode = codeM[0]
    curText.push(t)
  }
  flush()
  return alerts
}

/** 汇总警报等级计数 */
export function summarizeAlerts(alerts: CheckCifAlert[]): CheckCifResult['summary'] {
  const s = { A: 0, B: 0, C: 0, G: 0, total: alerts.length }
  for (const a of alerts) s[a.level] = (s[a.level] ?? 0) + 1
  return s
}

/**
 * 在线 CheckCIF：上传 .cif 到 IUCr，返回结构化告警。
 * @param cifContent .cif 文件内容（文本）
 * @param opts 可注入 fetch/endpoint 做单测 mock；默认用原生 fetch（Node 22）
 * @returns CheckCifResult（ok=false 表示网络/服务错误，此时 error 给可操作提示）
 */
export async function runCheckCif(
  cifContent: string,
  opts: CheckCifDeps = {},
): Promise<CheckCifResult> {
  const fetchFn = opts.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init))
  const endpoint = opts.endpoint ?? DEFAULT_ENDPOINT
  const timeoutMs = opts.timeoutMs ?? 60000

  if (isOfflineMode(opts)) {
    return { ok: false, summary: EMPTY_SUMMARY(), alerts: [], error: CHECKCIF_OFFLINE_ERROR }
  }
  try {
    if (!cifContent.trim()) return { ok: false, summary: { A: 0, B: 0, C: 0, G: 0, total: 0 }, alerts: [], error: 'CIF content is empty; run ACTA/refine first.' }
    // multipart/form-data 上传（对应 OlexCheckCIF.py 的 "file" 参数）
    const form = new FormData()
    form.append('file', new Blob([cifContent], { type: 'text/plain' }), 'submission.cif')
    form.append('runtype', 'symmonly')
    form.append('referer', 'checkcif_server')
    form.append('outputtype', 'html')

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let resp: Response
    try {
      resp = await fetchFn(endpoint, { method: 'POST', body: form, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
    if (!resp.ok) {
      return { ok: false, summary: { A: 0, B: 0, C: 0, G: 0, total: 0 }, alerts: [], error: `IUCr checkCIF returned HTTP ${resp.status}; try again or check network.` }
    }
    const html = await resp.text()
    const alerts = parseCheckCifHtml(html)
    return { ok: true, summary: summarizeAlerts(alerts), alerts, rawSnippet: html.slice(0, 500) }
  } catch (e) {
    const msg = (e as Error).message || String(e)
    return { ok: false, summary: { A: 0, B: 0, C: 0, G: 0, total: 0 }, alerts: [], error: `CheckCIF failed: ${msg}` }
  }
}

/** 可操作的修复建议（依据警报等级给 AI 决策，Crystallographer 专家思维）。
 * A/B 必须处理，C 提醒，G 忽略。 */
export function repairAdvice(a: CheckCifAlert): string {
  switch (a.level) {
    case 'A': return `[A-MUST FIX] ${a.code} ${a.text}`
    case 'B': return `[B-STRONGLY RECOMMEND] ${a.code} ${a.text}`
    case 'C': return `[C-CHECK/EXPLAIN] ${a.code} ${a.text}`
    default:  return `[G-GENERAL ADVICE] ${a.code} ${a.text}`
  }
}
