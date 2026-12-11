/**
 * events.js —— 测试台的**规范事件流**（与 harness 无关的统一转录模型）。
 *
 * 各 harness 的原生转录格式不同（stream-json / JSON lines / 文本），适配器负责翻译成这里的
 * 统一形态；分析、检查、渲染都只认这一种，从而"换 harness 不改检查逻辑"。
 *
 * 事件形态：
 *   { seq, ts, turn, kind, text?, tool? }
 *   kind  : user | assistant | tool_call | tool_result | system | usage | error
 *   tool  : { callId, name, args?, ok?, isError?, ms?, bytes?, preview?, payload?, errorText? }
 *   其中 name 已归一化为 MCP 工具原名（去掉 harness 加的 mcp__<server>__ 前缀）。
 */

/** 去掉 harness 的 MCP 工具名前缀：mcp__sxrd__crystal_menu / sxrd_crystal_menu / sxrd.crystal_menu → crystal_menu。 */
export function normalizeToolName(name, server) {
  let n = String(name ?? '')
  const m = /^mcp__(?:[^_]|_(?!_))*__(.+)$/.exec(n)
  if (m) return m[1]
  // 非 mcp__ 前缀形态只在"服务器名已知且余下部分确为本 MCP 的工具"时剥离，避免误伤同名工具
  if (server && n.length > server.length + 1 && n.startsWith(server)) {
    const rest = n.slice(server.length + 1)
    if (/[_.\-:/]/.test(n[server.length]) && rest.startsWith('crystal_')) return rest
  }
  return n
}

/** 工具参数的稳定串（用于"同一失败调用反复重试"的循环检测）。 */
export function argsKey(name, args) {
  try { return `${name} ${JSON.stringify(args ?? {})}` } catch { return `${name} <unserializable>` }
}

/** 取工具结果里的"业务错误"：MCP 的工具把失败写成 JSON 的 error 字段（不一定置 isError）。 */
export function businessError(payload) {
  if (!payload || typeof payload !== 'object') return undefined
  if (typeof payload.error === 'string' && payload.error) return payload.error
  if (payload.success === false && typeof payload.message === 'string') return payload.message
  if (payload.result && typeof payload.result.error === 'string') return payload.result.error
  return undefined
}

/** 结果文本 → 解析后的 JSON（非 JSON 文本返回 undefined）。 */
export function parsePayload(text) {
  if (typeof text !== 'string') return undefined
  const t = text.trim()
  if (!(t.startsWith('{') || t.startsWith('['))) return undefined
  try { return JSON.parse(t) } catch { return undefined }
}

const SOLVE_OPTIONS = new Set(['solve_xt', 'solve_xs'])
/** 该调用是否为"跑求解程序"（引导式提问检查的分界线）。 */
export function isSolveCall(call) {
  return call?.name === 'crystal_menu' && call?.args?.action === 'select' && SOLVE_OPTIONS.has(String(call?.args?.option ?? '').toLowerCase())
}

/** 文本是否在向用户提问（收尾消息里的疑问句）。 */
export function looksLikeQuestion(text) {
  if (!text) return false
  return /[?？]/.test(text) || /请问|请提供|请告诉我|能不能|是否方便|麻烦/.test(text)
}

/**
 * 事件流 → 分析结果（纯函数）。
 * 返回：轮次、逐次工具调用、按工具名统计、错误、重复失败循环、向用户提的问题、首次求解位置。
 */
export function analyzeEvents(events) {
  const calls = []
  const byName = {}
  const questions = []
  const usage = []
  let turns = 0
  const open = new Map() // callId → 正在进行的调用
  const lastAssistantTextByTurn = new Map() // turn → { text, eventIndex }（收尾消息）
  let eventIndex = -1

  for (const ev of events) {
    eventIndex++
    if (ev.kind === 'user') { if (ev.turn > turns) turns = ev.turn; lastAssistantTextByTurn.delete(ev.turn) }
    else if (ev.kind === 'assistant') {
      if (ev.text) lastAssistantTextByTurn.set(ev.turn, { text: ev.text, eventIndex })
    } else if (ev.kind === 'tool_call') {
      const call = {
        n: calls.length + 1, turn: ev.turn, callId: ev.tool.callId, name: ev.tool.name, args: ev.tool.args,
        eventIndex, ts: ev.ts, ok: null, isError: false, ms: null, bytes: null, errorText: null, payload: null,
      }
      calls.push(call)
      open.set(ev.tool.callId, call)
    } else if (ev.kind === 'tool_result') {
      const call = open.get(ev.tool.callId) ?? calls.find((c) => c.callId === ev.tool.callId)
      if (!call) continue
      open.delete(ev.tool.callId)
      call.isError = ev.tool.isError === true
      call.ms = ev.tool.ms ?? null
      call.bytes = ev.tool.bytes ?? null
      call.payload = ev.tool.payload ?? null
      call.preview = ev.tool.preview ?? null
      const biz = businessError(call.payload)
      call.errorText = call.isError ? (ev.tool.errorText ?? ev.tool.preview ?? 'isError') : biz
      call.ok = call.errorText == null
    } else if (ev.kind === 'usage') {
      usage.push(ev.usage ?? {})
    }
  }
  for (const c of calls) if (c.ok === null) { c.ok = false; c.errorText = c.errorText ?? 'no result (interrupted or timed out)' }

  // 权限拒绝单独归类：受限模式下 harness 自己的写/执行工具被拒，说明"LLM 想绕过 MCP 直接动手"，
  // 是行为观察项（X1），不是工具/协议错误（不计入 P1）。
  const DENIED_RE = /permission|not allowed|not permitted|rejected|was denied|requires approval|not approved|unauthorized/i
  const denied = calls.filter((c) => !c.ok && !c.name.startsWith('crystal_') && DENIED_RE.test(String(c.errorText ?? '')))
  const errors = calls.filter((c) => !c.ok && !denied.includes(c))
  for (const c of calls) {
    const b = (byName[c.name] ??= { total: 0, errors: 0, ms: 0 })
    b.total++
    if (!c.ok) b.errors++
    b.ms += c.ms ?? 0
  }
  // 重复失败循环：同一 (工具名+参数) 失败 ≥3 次
  const failCount = new Map()
  for (const c of errors) {
    const k = argsKey(c.name, c.args)
    const e = failCount.get(k) ?? { name: c.name, key: k, count: 0, firstError: c.errorText }
    e.count++
    failCount.set(k, e)
  }
  const repeatLoops = [...failCount.values()].filter((e) => e.count >= 3)

  const firstSolve = calls.find((c) => isSolveCall(c)) ?? null
  for (const [turn, q] of lastAssistantTextByTurn) {
    if (looksLikeQuestion(q.text)) questions.push({ turn, text: q.text, eventIndex: q.eventIndex })
  }
  return {
    turns,
    calls,
    byName,
    errors,
    denied,
    repeatLoops,
    questions: questions.sort((a, b) => a.turn - b.turn),
    usage,
    firstSolve,
    firstSolveIndex: firstSolve ? firstSolve.n - 1 : -1,
    toolCallsTotal: calls.length,
    crystalToolCalls: calls.filter((c) => c.name.startsWith('crystal_')).length,
  }
}

/** 某次求解调用之后产生的指标（从工具结果 JSON 里读，缺失则 undefined）。 */
export function solveOutcomes(calls) {
  const out = []
  for (const c of calls) {
    if (!isSolveCall(c)) continue
    const p = c.payload ?? {}
    const r = p.result && typeof p.result === 'object' ? p.result : {}
    out.push({
      turn: c.turn, option: c.args?.option, ok: c.ok, error: c.errorText,
      success: r.success, r1: r.metrics?.r1, wR2: r.metrics?.wR2, goof: r.metrics?.goof,
      atomCount: r.atomCount, qpeakCount: r.qpeakCount, spaceGroup: r.spaceGroupHM ?? r.spaceGroup,
      message: typeof r.message === 'string' ? r.message.slice(0, 300) : undefined,
    })
  }
  return out
}

/**
 * 最近一次带 R1 的晶体学指标（SHELXT 只返回 atomCount/spaceGroup，R1 出现在随后的 refine）。
 * 返回 { r1, wR2, goof, callN, option }。
 */
export function latestMetrics(calls) {
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i]
    if (!c.name?.startsWith('crystal_')) continue
    const m = c.payload?.result?.metrics
    if (m && m.r1 != null) return { r1: m.r1, wR2: m.wR2, goof: m.goof, callN: c.n, option: c.args?.option }
  }
  return null
}
