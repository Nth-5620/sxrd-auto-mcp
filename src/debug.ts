/**
 * debug.ts —— 可选的 debug 模式（默认关闭；可运行期开关；可整体剥离）。
 *
 * 能力（全部只在开启后生效，关闭时仅剩一次布尔判断的开销、不写任何文件、不改任何响应）：
 *   1. 问题捕获：工具返回携带失败信号（error / success:false / health 不可用）时，
 *      把问题（含上下文快照）持久化到 <workspace>/.crystal/logs/debug/debug-<日期>.jsonl，
 *      并在响应里附加 `debug` 字段，**要求 LLM 输出一段问题评估**（做了什么/失败信号/可能原因/下一步），
 *      LLM 用 crystal_debug {action:"note"} 提交评估，同样落盘——形成「程序捕获 + LLM 评估」的问题日志。
 *   2. 逐调用追踪流：trace-<日期>.jsonl（每次工具调用的耗时/摘要，诊断"慢/卡"用）。
 *   3. report：把问题+评估日志读回来给 LLM/新窗口看。
 *
 * 开关入口（优先级：CLI --debug > config.json debug:true > CRYSTAL_DEBUG env > 默认关；
 * crystal_debug {action:"enable"/"disable"} 运行期切换，persist:true 时写 config.json）。
 *
 * **剥离方式**：删除本文件 + src/__tests__/debug.test.ts，再删掉 server.ts / workspace.ts 里
 * 所有带 `[debug]` 标记的行（grep '\[debug\]'）与 crystal_debug 工具注册块即可；
 * 其余代码不感知本模块。
 */

import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// 开关状态
// ---------------------------------------------------------------------------

export type DebugSource = 'cli' | 'config' | 'env' | 'session' | 'off'

export interface DebugState {
  enabled: boolean
  source: DebugSource
}

/** 优先级解析：CLI --debug > config.json debug:true > CRYSTAL_DEBUG env > 默认关。 */
export function resolveDebug(cli?: boolean, config?: unknown, env?: string): DebugState {
  if (cli === true) return { enabled: true, source: 'cli' }
  if (config === true) return { enabled: true, source: 'config' }
  if (env === '1' || env === 'true' || env === 'yes') return { enabled: true, source: 'env' }
  return { enabled: false, source: 'off' }
}

// 进程级单例（与 gui-bridge 同风格；跨连接共享一个 debug 记录器）
let state: DebugState = { enabled: false, source: 'off' }
let workspace = ''
let problemSeq = 0
let problemCount = 0
let lastProblems: { id: string; kind: ProblemKind; detail: string; ts: number }[] = []

/** 初始化（server 启动时调用一次）。 */
export function initDebug(ws: string, initial: DebugState): void {
  workspace = ws
  state = initial
  problemSeq = 0
  problemCount = 0
  lastProblems = []
}

/** 运行期切换（session 级；是否持久化由 server 决定）。 */
export function setDebug(enabled: boolean, source: DebugSource): DebugState {
  state = { enabled, source: enabled ? source : 'off' }
  return { ...state }
}

export function getDebugState(): DebugState {
  return { ...state }
}

/** debug 工件目录：<workspace>/.crystal/logs/debug/ */
export function debugDir(): string {
  return join(workspace, '.crystal', 'logs', 'debug')
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const SNIPPET_MAX = 600

function clip(s: unknown, max = SNIPPET_MAX): string {
  const t = typeof s === 'string' ? s : JSON.stringify(s)
  if (t == null) return ''
  return t.length > max ? t.slice(0, max) + '…(truncated)' : t
}

async function appendDebugLine(file: string, entry: Record<string, unknown>): Promise<void> {
  try {
    await mkdir(debugDir(), { recursive: true })
    await appendFile(join(debugDir(), file), JSON.stringify(entry) + '\n', 'utf-8')
  } catch (e) {
    process.stderr.write(`[crystal-mcp][debug] write failed: ${(e as Error).message}\n`)
  }
}

// ---------------------------------------------------------------------------
// 问题检测（纯函数，可单测；对 payload 形状宽容）
// ---------------------------------------------------------------------------

export type ProblemKind = 'error' | 'execution-failure' | 'health-incomplete'

export interface ProblemSignal {
  kind: ProblemKind
  /** 失败信号摘要（截断） */
  detail: string
}

/** 判定一次工具返回是否携带失败信号。三类：
 *  - error            顶层 error 字段（无效参数/硬门禁/抛异常/领域软失败）
 *  - execution-failure  result.success === false（solve/refine/collect 等真实执行失败）
 *  - health-incomplete  crystal_health 的 report.ok === false（环境缺件） */
export function detectProblem(payload: unknown): ProblemSignal | null {
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>
  if (typeof p.error === 'string' && p.error) return { kind: 'error', detail: clip(p.error) }
  const result = p.result as Record<string, unknown> | undefined
  if (result && typeof result === 'object' && result.success === false) {
    const msgs = Array.isArray(result.messages) ? result.messages.filter((m) => typeof m === 'string').slice(-3).join(' | ') : ''
    return { kind: 'execution-failure', detail: clip(result.error ?? msgs ?? '(success=false, no detail)') }
  }
  const report = p.report as Record<string, unknown> | undefined
  if (report && typeof report === 'object' && report.ok === false) {
    const missing = Array.isArray(report.binaries)
      ? (report.binaries as { program: string; status: string }[]).filter((b) => b.status === 'missing').map((b) => b.program).join(', ')
      : ''
    return { kind: 'health-incomplete', detail: clip(`environment incomplete${missing ? `: missing ${missing}` : ''}`) }
  }
  return null
}

// ---------------------------------------------------------------------------
// 捕获 + LLM 评估请求
// ---------------------------------------------------------------------------

export interface CaptureInput {
  tool: string
  args?: unknown
  /** 失败时的运行上下文快照（数据目录/任务/产物目录等，帮助新窗口复盘） */
  ctx?: Record<string, unknown>
  elapsedMs: number
  isError?: boolean
}

export interface CaptureResult {
  id: string
  kind: ProblemKind
  detail: string
  file: string
}

/** 捕获一次问题并落盘。关闭时返回 null（零副作用）。 */
export async function captureProblem(input: CaptureInput, signal: ProblemSignal): Promise<CaptureResult | null> {
  if (!state.enabled) return null
  const id = `p${++problemSeq}`
  problemCount++
  const ts = Date.now()
  lastProblems.unshift({ id, kind: signal.kind, detail: signal.detail, ts })
  lastProblems = lastProblems.slice(0, 10)
  const file = `debug-${ymd(new Date(ts))}.jsonl`
  await appendDebugLine(file, {
    kind: 'problem', id, ts: new Date(ts).toISOString(),
    tool: input.tool, args: clip(input.args, 400),
    problem: signal.kind, detail: signal.detail,
    elapsedMs: input.elapsedMs, isError: !!input.isError,
    ctx: input.ctx ?? {},
  })
  return { id, kind: signal.kind, detail: signal.detail, file: join(debugDir(), file) }
}

/** 按问题类别给出评估请求的侧重提示。 */
function assessmentHint(kind: ProblemKind): string {
  if (kind === 'health-incomplete') return 'state the missing pieces and your repair plan (reuse a local installation / ask the user to download / persist via crystal_config), or why you defer.'
  return 'state (1) what you were trying to do, (2) the failure signal in the returned data, (3) the most likely cause, (4) your next check or fix.'
}

/** 给响应载荷附加 debug 字段（评估请求）。只在已捕获问题时调用。 */
export function attachDebugAsk<T extends Record<string, unknown>>(payload: T, capture: CaptureResult): T {
  return {
    ...payload,
    debug: {
      mode: 'on',
      problemId: capture.id,
      kind: capture.kind,
      capturedTo: capture.file,
      assessmentRequest:
        `DEBUG MODE: this call hit a problem (${capture.kind}). ` +
        assessmentHint(capture.kind) +
        ` Submit your assessment via crystal_debug {action:"note", body:"…", ref:"${capture.id}"} so it is persisted for later windows.`,
    },
  }
}

/** LLM 提交的问题评估（落盘到同一 debug 日志，ref 关联问题 id）。关闭时返回 null。 */
export async function addAssessmentNote(body: string, ref?: string): Promise<{ file: string } | null> {
  if (!state.enabled) return null
  const ts = Date.now()
  const file = `debug-${ymd(new Date(ts))}.jsonl`
  await appendDebugLine(file, { kind: 'llm-note', ts: new Date(ts).toISOString(), ref: ref ?? lastProblems[0]?.id ?? null, body: clip(body, 4000) })
  return { file: join(debugDir(), file) }
}

// ---------------------------------------------------------------------------
// 追踪流（verbose：每次工具调用一行，诊断慢/卡/次序）
// ---------------------------------------------------------------------------

export async function debugTrace(event: Record<string, unknown>): Promise<void> {
  if (!state.enabled) return
  await appendDebugLine(`trace-${ymd(new Date())}.jsonl`, { kind: 'trace', ts: new Date().toISOString(), ...event })
}

// ---------------------------------------------------------------------------
// 状态 / 读回
// ---------------------------------------------------------------------------

export interface DebugStatus extends DebugState {
  dir: string
  problemCountThisProcess: number
  lastProblems: { id: string; kind: ProblemKind; detail: string; ts: number }[]
  enableHow: string
}

export function debugStatus(): DebugStatus {
  return {
    ...state,
    dir: debugDir(),
    problemCountThisProcess: problemCount,
    lastProblems: [...lastProblems],
    enableHow: 'crystal_debug {action:"enable", persist?:true} | CLI --debug | config.json {"debug":true} (via crystal_config set debug) | env CRYSTAL_DEBUG=1',
  }
}

/** 读回最近的问题+评估日志（跨天合并，按文件名倒序 → 行倒序），供 LLM/新窗口复盘。 */
export async function debugReport(limit = 20): Promise<{ entries: Record<string, unknown>[]; dir: string; files: string[] }> {
  let files: string[] = []
  try { files = (await readdir(debugDir())).filter((f) => f.startsWith('debug-') && f.endsWith('.jsonl')).sort().reverse() } catch { /* 空 */ }
  const entries: Record<string, unknown>[] = []
  for (const f of files) {
    let text = ''
    try { text = await readFile(join(debugDir(), f), 'utf-8') } catch { continue }
    const lines = text.split('\n').filter(Boolean).reverse()
    for (const l of lines) {
      if (entries.length >= limit) break
      try { entries.push(JSON.parse(l) as Record<string, unknown>) } catch { /* skip */ }
    }
    if (entries.length >= limit) break
  }
  return { entries, dir: debugDir(), files }
}
