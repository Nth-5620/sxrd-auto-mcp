/**
 * OpenCode 适配器（同时支持 v1 = npm 包 opencode-ai、v2 = npm 包 @opencode/cli，按 --version 自动区分）。
 *
 * 选它做**主测试平台**的理由（调研结论，均对照官方文档/源码）：
 *   - 它是唯一在文档里**写明** MCP 子进程 cwd 行为的 harness（"Relative paths resolve from the
 *     workspace, which is also the default"）——"工作区 = 对话文件夹"这条契约在这里有明文保证；
 *   - 项目级 MCP 配置没有信任弹窗；
 *   - `opencode run --session <id>` 无头续聊 + `--format json` 机器可读转录；
 *   - Anthropic 兼容与 OpenAI 兼容两类自定义端点都支持。
 *
 * 配置落点（项目级，全部在对话文件夹内）：
 *   v1: opencode.json → mcp.<name>                       技能: .opencode/skills/<name>/SKILL.md
 *   v2: opencode.json → mcp.servers.<name>（command 为数组，cwd 默认 "."=工作区）
 * 权限：v1 用 permission.{edit,bash,webfetch}=allow|deny；受限模式下全部 deny（MCP 工具不受此限制）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readJson, writeJson } from '../../fsx.js'
import { normalizeToolName, parsePayload } from '../../events.js'
import { probeVersion, runCli } from '../proc.js'
import { installSkills } from '../skills.js'

const GLOBAL_CONFIG = join(homedir(), '.config', 'opencode', 'opencode.json')
const LOG_FILE = join(homedir(), '.local', 'share', 'opencode', 'log', 'opencode.log')

/** 读 OpenCode 日志尾部，识别"provider 明确拒绝"（额度/鉴权）。返回一句可读原因或 null。 */
async function recentLogRefusal() {
  let tail = ''
  try {
    const { open } = await import('node:fs/promises')
    const fh = await open(LOG_FILE, 'r')
    try {
      const { size } = await fh.stat()
      const len = Math.min(size, 16384)
      const buf = Buffer.alloc(len)
      await fh.read(buf, 0, len, size - len)
      tail = buf.toString('utf8')
    } finally { await fh.close() }
  } catch { return null }
  const m = /Free usage limit reached|insufficient_quota|invalid_api_key|Incorrect API key|401 Unauthorized|429 Too Many Requests/i.exec(tail)
  return m ? m[0] : null
}

export default {
  id: 'opencode',
  displayName: 'OpenCode',

  async detect(env) {
    const v = await probeVersion('opencode', env)
    const ver = /^\s*(\d+)\.(\d+)\.(\d+)/.exec(v.text)?.[0]
    if (v.exitCode !== 0 || !ver) {
      return { installed: false, detail: v.timedOut ? 'opencode --version 超时' : (v.text || 'PATH 里找不到 opencode'), installHint: 'npm install -g opencode-ai（v1）或 @opencode/cli（v2）' }
    }
    const major = Number(ver.split('.')[0])
    return { installed: true, version: ver, detail: `${major >= 2 ? 'v2（Rust）' : 'v1（Bun）'} 配置格式` }
  },

  /** 凭据：secrets.env 里任意一个带 *_API_KEY / *_TOKEN 的变量即可（provider 在 opencode 配置里引用它）。
   *  例外：OpenCode 自带免凭据的 opencode/* 模型（如 opencode/big-pickle），用它们跑测试不需要任何密钥。 */
  async authRequirements(secrets) {
    const have = Object.keys(secrets).filter((k) => /(_API_KEY|_TOKEN|_KEY)$/.test(k) && secrets[k])
    if (have.length) return { ok: true, missing: [] }
    return {
      ok: true, // 内置免费模型可用（settings.model 设为 opencode/<id> 即可，见 `opencode models`）
      missing: [],
      hint: '未配置外部 provider；可直接用 OpenCode 内置免费模型（--model opencode/big-pickle 等）。'
        + '要接入自己的模型：在 ~/.sxrd-bench/secrets.env 写 PROVIDER_API_KEY，并在 ~/.sxrd-bench/settings.json 的 providerConfig 里登记 provider。',
    }
  },

  async writeProjectConfig(workspace, { mcp, skills, providerConfig = {} }) {
    const files = []
    const watches = []
    const d = await this.detect(process.env)
    const v2 = d.installed && Number(d.version.split('.')[0]) >= 2
    const server = v2
      ? { type: 'local', command: [mcp.command, ...mcp.args], environment: mcp.env }
      : { type: 'local', command: [mcp.command, ...mcp.args], enabled: true, environment: mcp.env }
    const cfg = {
      $schema: 'https://opencode.ai/config.json',
      mcp: v2 ? { servers: { [mcp.name]: server } } : { [mcp.name]: server },
      // 受限模式：harness 自带的写文件/执行命令/联网能力全部拒绝，只留 MCP 与只读工具
      permission: { edit: 'deny', bash: 'deny', webfetch: 'deny' },
      ...providerConfig,
    }
    const file = join(workspace, 'opencode.json')
    await writeJson(file, cfg)
    files.push(file)
    watches.push({ file, path: v2 ? ['mcp', 'servers', mcp.name] : ['mcp', mcp.name] })
    if (skills.length) files.push(...await installSkills(skills, join(workspace, '.opencode', 'skills')))
    return { files, watches }
  },

  async registerGlobalMcp(mcp) {
    // 读-改-写，只动本 server 那一项，保留用户其余配置
    const cur = (await readJson(GLOBAL_CONFIG).catch(() => ({}))) ?? {}
    const d = await this.detect(process.env)
    const v2 = d.installed && Number(d.version.split('.')[0]) >= 2
    const server = { type: 'local', command: [mcp.command, ...mcp.args], environment: mcp.env }
    const next = v2
      ? { ...cur, mcp: { ...(cur.mcp ?? {}), servers: { ...(cur.mcp?.servers ?? {}), [mcp.name]: server } } }
      : { ...cur, mcp: { ...(cur.mcp ?? {}), [mcp.name]: { ...server, enabled: true } } }
    await writeJson(GLOBAL_CONFIG, next)
    return { files: [GLOBAL_CONFIG], watches: [{ file: GLOBAL_CONFIG, path: v2 ? ['mcp', 'servers', mcp.name] : ['mcp', mcp.name] }] }
  },

  async installGlobalSkills(skills) {
    return installSkills(skills, join(homedir(), '.config', 'opencode', 'skills'))
  },

  async globalWatches(mcpName) {
    const d = await this.detect(process.env)
    const v2 = d.installed && Number(d.version.split('.')[0]) >= 2
    return { files: [], watches: [{ file: GLOBAL_CONFIG, path: v2 ? ['mcp', 'servers', mcpName] : ['mcp', mcpName] }] }
  },

  /** LLM-free 连接验证：opencode mcp list 会真连一次并列出状态。 */
  async probeMcp({ workspace, mcpName, env }) {
    const r = await runCli({ cmd: 'opencode', args: ['mcp', 'list'], cwd: workspace, env, timeoutMs: 120_000 })
    const text = r.lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '')
    const row = text.split('\n').find((l) => new RegExp(`\\b${mcpName}\\b`).test(l))
    const connected = !!row && /connected/i.test(row) && !/failed|error|disabled/i.test(row)
    return {
      connected,
      status: row ? (connected ? 'connected' : row.trim().slice(0, 80)) : 'not listed',
      detail: r.timedOut ? 'timeout' : text.split('\n').filter((l) => l.trim()).slice(-4).join(' | '),
    }
  },

  async runTurn({ workspace, prompt, sessionId, env, model, variant, mcpName, yolo, timeoutMs, rawFile }) {
    const args = ['run', prompt]
    if (sessionId) args.push('--session', sessionId)
    if (model) args.push('--model', model)
    if (variant) args.push('--variant', String(variant)) // provider 相关推理档位（DeepSeek Flash: low|high|max）
    if (yolo) args.push('--auto')
    args.push('--format', 'json')

    const events = []
    let sessionIdOut = sessionId ?? null
    const textParts = new Map() // partID → 该文本块截至目前的全文
    const order = [] // partID 出现顺序
    const toolState = new Map() // partID → { callId, start, emittedCall, emittedResult }
    const usage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
    let usageSeen = false

    // v1 `run --format json` 的真实形态（1.19.6 实测）：每行 = 服务器总线事件
    //   { type: 'step_start'|'step_finish'|'text'|'reasoning'|'tool_use'|…, timestamp, sessionID, part: {…} }
    //   part.type='tool'：{ id, tool, callID, state: { status: 'pending'|'running'|'completed'|'error', input, output, time, … } }
    //   part.type='text' ：{ id, text, time }
    //   step_finish      ：{ reason: 'stop'|'tool-calls'|…, tokens: { input, output, reasoning, cache }, cost }
    // 同一 part 会随状态变化被多次推送，按 part.id 去重。
    const flushText = () => {
      for (const id of order) {
        const t = textParts.get(id)
        if (t && t.emitted !== t.text) { events.push({ ts: new Date().toISOString(), kind: 'assistant', text: t.text }); t.emitted = t.text }
      }
    }

    const r = await runCli({
      cmd: 'opencode', args, cwd: workspace, env, timeoutMs, rawFile,
      onLine: (line) => {
        let m
        try { m = JSON.parse(line) } catch { return }
        const part = m.part ?? {}
        const pid = part.id ?? m.partID
        const ts = Number.isFinite(m.timestamp) ? new Date(m.timestamp).toISOString() : new Date().toISOString()
        if (m.sessionID && !sessionIdOut) sessionIdOut = m.sessionID
        switch (m.type) {
          case 'start':
            sessionIdOut = m.sessionID ?? sessionIdOut
            events.push({ ts, kind: 'system', text: `start：session=${m.sessionID ?? '?'}`, meta: m })
            break
          case 'text': {
            const text = String(part.text ?? m.text ?? '')
            if (!textParts.has(pid)) { textParts.set(pid, { text, emitted: '' }); order.push(pid) }
            else textParts.get(pid).text = text
            break
          }
          case 'tool_use': {
            const tool = part.tool ?? m.tool ?? '?'
            const st = part.state ?? m.state ?? {}
            const callId = part.callID ?? m.callID ?? pid
            let t = toolState.get(pid)
            if (!t) {
              // 新工具调用之前先把已完成的文本刷出去，保持"文本 → 调用"的先后关系
              flushText()
              t = { callId, start: st.time?.start ?? m.timestamp ?? Date.now(), emittedCall: false, emittedResult: false }
              toolState.set(pid, t)
            }
            if (!t.emittedCall) {
              t.emittedCall = true
              events.push({ ts, kind: 'tool_call', tool: { callId, name: normalizeToolName(tool, mcpName), args: st.input ?? {} } })
            }
            if (!t.emittedResult && (st.status === 'completed' || st.status === 'error')) {
              t.emittedResult = true
              const out = typeof st.output === 'string' ? st.output : st.output != null ? JSON.stringify(st.output) : ''
              const isError = st.status === 'error'
              events.push({
                ts, kind: 'tool_result',
                tool: {
                  callId, isError,
                  ms: st.time?.start != null && st.time?.end != null ? st.time.end - st.time.start : (m.timestamp ?? Date.now()) - t.start,
                  bytes: Buffer.byteLength(out), preview: out.slice(0, 2000), payload: parsePayload(out),
                  ...(isError ? { errorText: (st.error ? String(st.error) : out).slice(0, 1500) } : {}),
                },
              })
            }
            break
          }
          case 'step_finish': {
            const tk = part.tokens ?? {}
            usage.input += tk.input ?? 0
            usage.output += tk.output ?? 0
            usage.reasoning += tk.reasoning ?? 0
            usage.cacheRead += tk.cache?.read ?? 0
            usage.cacheWrite += tk.cache?.write ?? 0
            usageSeen = true
            break
          }
          case 'error':
            events.push({ ts, kind: 'error', text: JSON.stringify(m.error ?? m).slice(0, 1200) })
            break
          default:
            break
        }
      },
    })
    flushText()
    if (usageSeen) events.push({ ts: new Date().toISOString(), kind: 'usage', usage })
    // 额度/鉴权类失败：OpenCode 在 provider 拒绝时**不往 stdout 写任何事件**，只把错误写进自己的日志，
    // 于是外部看起来"卡住直到超时"（真实事故：免费额度用尽后每轮白等 4 分钟）。轮次结束后读日志尾部识别，
    // 作为明确的 error 事件 + fatal 字段返回，让调用方立即收手而不是继续下一轮。
    let fatal = null
    if (!events.some((e) => e.kind === 'assistant' || e.kind === 'tool_call')) {
      const refusal = await recentLogRefusal()
      if (refusal) {
        fatal = refusal
        events.push({ ts: new Date().toISOString(), kind: 'error', text: `provider refused: ${refusal}（这一轮没有真正跑起来；换模型或等额度恢复）` })
      }
    }
    return { sessionId: sessionIdOut, events, timedOut: r.timedOut, exitCode: r.exitCode ?? (r.signal ? -1 : 0), stderrTail: r.stderrTail, fatal }
  },
}
