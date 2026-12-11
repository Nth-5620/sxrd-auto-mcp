/**
 * Claude Code 适配器（实测基线：2.1.341，npm 包 @anthropic-ai/claude-code）。
 *
 * 配置落点（项目级，全部在对话文件夹内，可入库）：
 *   .mcp.json                       MCP 注册（stdio）
 *   .claude/settings.json           enableAllProjectMcpServers —— 无头模式下项目级 server 免信任弹窗
 *   .claude/skills/<name>/SKILL.md  技能
 * 无头多轮：claude -p "<话>" --output-format stream-json --verbose [--resume <session_id>]
 * 文档：https://code.claude.com/docs/en/mcp · /headless · /skills · /cli-reference
 *
 * MCP 子进程的 cwd：官方文档**未规定**（只说会给 server 一个 CLAUDE_PROJECT_DIR 环境变量）。
 * 所以这里不做任何假设——测试台的 W1 检查项负责实测"工作区是否真的落在对话文件夹"。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeJson } from '../../fsx.js'
import { normalizeToolName, parsePayload } from '../../events.js'
import { probeVersion, runCli } from '../proc.js'
import { installSkills } from '../skills.js'

const GLOBAL_STATE = join(homedir(), '.claude.json')

/** 关掉一切非必要外联（遥测/更新检查/错误上报）：既保护数据，也避免慢链路拖慢每一轮。 */
const NONESSENTIAL_OFF = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
}

/** 受限模式放行的工具：本 MCP 的全部工具 + 只读工具。其余（Write/Edit/Bash/网络）在无头模式下自动被拒。 */
const READONLY_TOOLS = ['Read', 'Glob', 'Grep', 'Skill', 'TodoWrite']

export default {
  id: 'claude-code',
  displayName: 'Claude Code',

  async detect(env) {
    const v = await probeVersion('claude', env)
    if (v.exitCode !== 0 || !/claude\s*code/i.test(v.text)) {
      return { installed: false, detail: v.timedOut ? 'claude --version 超时' : (v.text || 'PATH 里找不到 claude'), installHint: 'npm install -g @anthropic-ai/claude-code' }
    }
    return { installed: true, version: v.text.trim() }
  },

  /** 凭据：Anthropic 兼容端点（如智谱 GLM coding plan）的 token，或订阅登录（OAuth 凭据文件）。 */
  async authRequirements(secrets) {
    if (secrets.ANTHROPIC_AUTH_TOKEN || secrets.ANTHROPIC_API_KEY) {
      if (!secrets.ANTHROPIC_BASE_URL) return { ok: false, missing: ['ANTHROPIC_BASE_URL'], hint: '第三方端点需要显式给 base URL，例如 https://open.bigmodel.cn/api/anthropic' }
      return { ok: true, missing: [] }
    }
    if (existsSync(join(homedir(), '.claude', '.credentials.json'))) return { ok: true, missing: [] }
    return {
      ok: false,
      missing: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN（或 ANTHROPIC_API_KEY）'],
      hint: '填入 Anthropic 兼容端点即可（智谱 GLM：ANTHROPIC_BASE_URL=https://open.bigmodel.cn/api/anthropic）；或在 WSL 里交互运行一次 claude 完成订阅登录',
    }
  },

  async writeProjectConfig(workspace, { mcp, skills }) {
    const files = []
    const watches = []
    const mcpJson = join(workspace, '.mcp.json')
    await writeJson(mcpJson, { mcpServers: { [mcp.name]: { type: 'stdio', command: mcp.command, args: mcp.args, env: mcp.env } } })
    files.push(mcpJson); watches.push({ file: mcpJson, path: ['mcpServers', mcp.name] })
    // 注意：这里刻意不写 .claude/settings.json 的 enableAllProjectMcpServers——实测（2.1.341）项目级设置
    // 无法给项目自己授权，用户级设置在无头模式下也不生效；无头加载项目级 server 的受支持做法是
    // runTurn 里的 --mcp-config（见那里的注释）。
    if (skills.length) files.push(...await installSkills(skills, join(workspace, '.claude', 'skills')))
    return { files, watches }
  },

  /** LLM-free 连接验证：init 事件在任何模型调用之前发出，所以没有凭据也能看到 MCP 的连接状态。 */
  async probeMcp({ workspace, mcpName, env }) {
    const r = await runCli({ cmd: 'claude', args: ['-p', 'hi', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--mcp-config', '.mcp.json'],
      cwd: workspace, env: { ...env, ...NONESSENTIAL_OFF }, timeoutMs: 120_000 })
    let init = null
    for (const line of r.lines) { try { const m = JSON.parse(line); if (m.type === 'system' && m.subtype === 'init') { init = m; break } } catch { /* skip */ } }
    const servers = init?.mcp_servers ?? []
    const mine = servers.find((s) => s.name === mcpName)
    return {
      connected: mine?.status === 'connected',
      status: mine?.status ?? (servers.length ? 'not-listed' : `no init event (exit=${r.exitCode})`),
      registeredTools: (init?.tools ?? []).filter((t) => t.startsWith(`mcp__${mcpName}__`)).length,
      detail: r.timedOut ? 'timeout' : r.stderrTail.split('\n').slice(-2).join(' | '),
    }
  },

  /** 用户级 MCP 注册：用官方 CLI 写（~/.claude.json 是 harness 自己频繁改写的大状态文件，不手改）。 */
  async registerGlobalMcp(mcp) {
    const env = { ...process.env, ...NONESSENTIAL_OFF }
    const args = ['mcp', 'add', '--scope', 'user', mcp.name, ...Object.entries(mcp.env).map(([k, v]) => `--env ${k}=${v}`), '--', mcp.command, ...mcp.args]
    const r = await runCli({ cmd: 'claude', args, env, timeoutMs: 60_000 })
    if (r.exitCode !== 0) throw new Error(`claude mcp add 失败：${r.stderrTail || r.lines.join('\n')}`)
    return { files: [GLOBAL_STATE], watches: [{ file: GLOBAL_STATE, path: ['mcpServers', mcp.name] }] }
  },

  async installGlobalSkills(skills) {
    return installSkills(skills, join(homedir(), '.claude', 'skills'))
  },

  async globalWatches(mcpName) {
    // 即使本次用的是项目级注册，也顺带盯住用户级注册子树：LLM 不该在解晶体时改它
    return { files: [], watches: [{ file: GLOBAL_STATE, path: ['mcpServers', mcpName] }] }
  },

  async runTurn({ workspace, prompt, sessionId, env, model, variant, mcpName, mcpScope, mcpTools, yolo, timeoutMs, rawFile }) {
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose']
    if (sessionId) args.push('--resume', sessionId)
    if (model) args.push('--model', model)
    if (yolo) args.push('--dangerously-skip-permissions')
    else {
      // 受限模式：显式列出本 MCP 的每个工具（mcp__<server>__<tool>）+ 只读工具；其余在无头模式下自动被拒
      const allow = (mcpTools?.length ? mcpTools.map((t) => `mcp__${mcpName}__${t}`) : [`mcp__${mcpName}`])
      args.push('--allowedTools', [...allow, ...READONLY_TOOLS].join(','))
    }
    // 项目级注册在无头模式下**不会**被自动批准（实测 2.1.341：项目 .mcp.json 恒为 pending，项目级/用户级
    // enableAllProjectMcpServers 均不生效）。--mcp-config 是官方的无头加载方式，等价于"用户已批准该项目 server"。
    if (mcpScope === 'project' && existsSync(join(workspace, '.mcp.json'))) args.push('--strict-mcp-config', '--mcp-config', '.mcp.json')

    const events = []
    let sessionIdOut = sessionId ?? null
    const starts = new Map() // callId → 收到 tool_use 的时刻（stream-json 不带时间戳，用到达间隔近似耗时）

    const r = await runCli({
      cmd: 'claude', args, cwd: workspace, env: { ...env, ...NONESSENTIAL_OFF }, timeoutMs, rawFile,
      onLine: (line) => {
        let m
        try { m = JSON.parse(line) } catch { return } // 非 JSON 行（告警/横幅）忽略，原样留在 raw 文件里
        if (m.session_id && !sessionIdOut) sessionIdOut = m.session_id
        const ts = new Date().toISOString()
        if (m.type === 'system' && m.subtype === 'init') {
          const mcpServers = (m.mcp_servers ?? []).map((s) => `${s.name}:${s.status}`).join(',')
          events.push({ ts, kind: 'system', text: `init：model=${m.model} permissionMode=${m.permissionMode} mcp=[${mcpServers}] cwd=${m.cwd}`,
            meta: { model: m.model, permissionMode: m.permissionMode, mcpServers: m.mcp_servers, cwd: m.cwd, tools: m.tools } })
          return
        }
        if (m.type === 'assistant' && Array.isArray(m.message?.content)) {
          for (const b of m.message.content) {
            if (b.type === 'text' && b.text) events.push({ ts, kind: 'assistant', text: b.text })
            else if (b.type === 'tool_use') {
              starts.set(b.id, Date.now())
              events.push({ ts, kind: 'tool_call', tool: { callId: b.id, name: normalizeToolName(b.name), args: b.input ?? {} } })
            }
          }
          return
        }
        if (m.type === 'user' && Array.isArray(m.message?.content)) {
          for (const b of m.message.content) {
            if (b.type !== 'tool_result') continue
            const text = typeof b.content === 'string'
              ? b.content
              : Array.isArray(b.content) ? b.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n') : ''
            const isError = b.is_error === true
            const callId = b.tool_use_id
            events.push({
              ts, kind: 'tool_result',
              tool: {
                callId, isError, ms: starts.has(callId) ? Date.now() - starts.get(callId) : null, bytes: Buffer.byteLength(text ?? ''),
                preview: (text ?? '').slice(0, 2000), payload: parsePayload(text),
                ...(isError ? { errorText: (text ?? '').slice(0, 1500) } : {}),
              },
            })
          }
          return
        }
        if (m.type === 'result') {
          events.push({ ts, kind: 'usage', usage: m.usage ?? {}, meta: { costUsd: m.total_cost_usd, numTurns: m.num_turns, durationMs: m.duration_ms } })
          if (m.subtype && m.subtype !== 'success') events.push({ ts, kind: 'error', text: `${m.subtype}: ${String(m.result ?? m.errors ?? '').slice(0, 800)}` })
          else if (m.is_error) events.push({ ts, kind: 'error', text: `is_error: ${String(m.result ?? '').slice(0, 800)}` })
          else if (m.subtype === 'success' && m.result) {
            // 最终文本通常已作为 assistant 事件发出；仅当此前没有任何 assistant 文本时补一条
            if (!events.some((e) => e.kind === 'assistant' && e.text)) events.push({ ts, kind: 'assistant', text: String(m.result) })
          }
        }
      },
    })
    return { sessionId: sessionIdOut, events, timedOut: r.timedOut, exitCode: r.exitCode ?? (r.signal ? -1 : 0), stderrTail: r.stderrTail }
  },
}
