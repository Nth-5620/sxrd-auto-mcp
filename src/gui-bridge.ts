/**
 * gui-bridge —— crystal-mcp 的事件桥：把「LLM ↔ MCP」之间发生的事实时推送给人类 GUI。
 *
 * 设计纪律（需求 4/6：无头优先、人类与 LLM 异步解耦）：
 *   - **纯旁路**：本模块的一切失败（无 GUI、GUI 崩溃、端口占用、写文件失败）都只落到
 *     stderr 日志，绝不影响 crystal_menu 的执行与返回；工具处理器里从不 await 本模块。
 *   - **惰性启动**：LLM 第一次调用 MCP 工具时才起 hub（127.0.0.1 随机端口）并写
 *     `<workspace>/.crystal/gui-link.json`（端口+令牌握手文件）→ 若已配置 GUI 路径则
 *     唤醒 GUI（独立窗口）；未配置时 MCP 保持完全无头。
 *   - **快照 + 流**：事件进环形缓冲；GUI 晚启动/断线重连时先 GET /state 拿全量快照，
 *     再走 /events 的 SSE 流补增量——乱序不丢帧。
 *   - **结构自动刷新**：每次 `select`（解单晶步骤）后重读当前结构文件（<data>/<name>.res
 *     优先，其次 .ins），内容有变才推 `structure` 事件；GUI 端据此刷新 3D 面板。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'

// ---------- 协议类型（与 crystal-mcp-gui/src/client/types.ts 对应） ----------

export interface GuiSessionInfo {
  workspace: string
  data: string
  name: string
  pid: number
  startedAt: string
}

export interface GuiCallEvent {
  id: number
  ts: number
  action: 'show' | 'select' | 'perceive' | 'log'
  option?: string
  index?: number
  inputs?: Record<string, unknown>
}

export interface GuiResultEvent {
  id: number
  ts: number
  ok: boolean
  elapsedMs: number
  message?: string
  payload: string
  truncated?: boolean
  error?: string
}

export interface GuiStructureEvent {
  path: string
  format: string
  content: string
  ts: number
  reason?: string
}

interface BufferedEvent {
  event: 'call' | 'result' | 'structure' | 'session'
  data: unknown
}

export interface GuiBridgeCallRef { id: number }

export interface GuiBridgeResultInput {
  ok: boolean
  result?: unknown
  error?: string
  elapsedMs: number
}

export interface GuiStatus {
  configured: boolean
  /** gui.json 中记录的原始路径（LLM 传入值）。 */
  path: string | null
  /** 解析出的 GUI server JS 入口。 */
  entry: string | null
  hubRunning: boolean
  hubPort: number | null
  linkFile: string | null
  guiSpawnedAt: number | null
}

// ---------- 桥 ----------

const MAX_EVENTS = 500
const MAX_PAYLOAD_CHARS = 200_000
const MAX_STRUCTURE_CHARS = 2_000_000
const GUI_SPAWN_DEBOUNCE_MS = 10_000

export interface GuiBridge {
  /** 工具调用前：记录调用并确保 hub/GUI 已唤醒（fire-and-forget）。 */
  onCall(args: { action: string; option?: string; index?: number; inputs?: Record<string, unknown> }): GuiBridgeCallRef
  /** 工具返回后：推送返回 + 求解步骤后刷新结构（fire-and-forget）。 */
  onResult(ref: GuiBridgeCallRef | null, input: GuiBridgeResultInput, opts?: { action?: string; option?: string }): void
  /** 任务切换/会话后更新结构文件定位（dataDir/name/outDir 来自会话 kctx）。 */
  noteSource(dataDir: string | undefined, name: string | undefined, outDir?: string): void
  /** crystal_gui 工具：配置 GUI 路径（目录或 server.js），保存 gui.json 并立即唤醒。 */
  configureGuiPath(path: string): Promise<GuiStatus>
  guiStatus(): GuiStatus
  openNow(): Promise<GuiStatus>
  close(): void
}

export interface GuiBridgeOptions {
  workspace: string
  data: string
  name: string
}

interface PersistedGuiConfig {
  path?: string
  resolved?: string
}

export function createGuiBridge(opts: GuiBridgeOptions): GuiBridge {
  const linkFile = join(opts.workspace, '.crystal', 'gui-link.json')
  const guiConfigFile = join(opts.workspace, '.crystal', 'gui.json')

  let hub: Server | null = null
  let hubPort: number | null = null
  let token = ''
  let hubPromise: Promise<void> | null = null
  let pingTimer: NodeJS.Timeout | null = null
  const clients = new Set<ServerResponse>()
  const buffer: BufferedEvent[] = []
  let nextId = 1
  let session: GuiSessionInfo = {
    workspace: opts.workspace,
    data: opts.data,
    name: opts.name,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }

  // 结构文件追踪：内容变化才推（每次 select 后检查一次）
  let srcDataDir: string | undefined = opts.data
  let srcName: string | undefined = opts.name
  // 产物目录（solve/refine 的 .res 落在这里，而非 dataDir）——结构追踪必须覆盖它，
  // 否则「解单晶步骤自动刷新 3D」在默认模式下收不到解出的结构（只推过原始 .ins）。
  let srcOutDir: string | undefined
  let lastStructure: { path: string; content: string } | null = null
  let structureTimer: ReturnType<typeof setTimeout> | null = null

  // GUI 唤醒去抖：LLM 连续调用时不要反复 spawn
  let guiSpawnedAt: number | null = null
  let guiEntry: string | null = null

  const note = (msg: string): void => { process.stderr.write(`[crystal-mcp][gui] ${msg}\n`) }

  // ---------- hub ----------

  function broadcast(event: BufferedEvent['event'], data: unknown): void {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of clients) {
      try { res.write(frame) } catch { clients.delete(res) }
    }
  }

  function push(event: BufferedEvent['event'], data: unknown): void {
    buffer.push({ event, data })
    if (buffer.length > MAX_EVENTS) buffer.splice(0, buffer.length - MAX_EVENTS)
    broadcast(event, data)
  }

  function checkToken(req: IncomingMessage, res: ServerResponse): boolean {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.searchParams.get('token') !== token) {
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end('forbidden')
      return false
    }
    return true
  }

  async function startHub(): Promise<void> {
    try {
      mkdirSync(join(opts.workspace, '.crystal'), { recursive: true })
      token = randomBytes(16).toString('hex')
      const server = createServer((req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          if (url.pathname === '/events' && checkToken(req, res)) {
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
              'access-control-allow-origin': '*',
            })
            res.write(': connected\n\n')
            // 补发历史（GUI 端按 id 去重，重放安全）
            for (const e of buffer) res.write(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`)
            clients.add(res)
            res.on('close', () => clients.delete(res))
            return
          }
          if (url.pathname === '/state' && checkToken(req, res)) {
            const body = JSON.stringify({
              connected: true,
              session,
              calls: buffer.filter((e) => e.event === 'call').map((e) => e.data),
              results: buffer.filter((e) => e.event === 'result').map((e) => e.data),
              structure: buffer.findLast((e) => e.event === 'structure')?.data ?? null,
            })
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' })
            res.end(body)
            return
          }
          res.writeHead(404, { 'content-type': 'text/plain' })
          res.end('crystal-mcp gui bridge')
        } catch (e) {
          note(`hub handler error: ${(e as Error).message}`)
          try { res.destroy() } catch { /* ignore */ }
        }
      })
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(0, '127.0.0.1', () => resolveListen())
      })
      const addr = server.address()
      hubPort = typeof addr === 'object' && addr ? addr.port : null
      hub = server
      // 握手文件（原子写：GUI 侧 watch + 轮询都以它为准）
      const link = {
        version: 1,
        port: hubPort,
        token,
        workspace: opts.workspace,
        data: opts.data,
        name: opts.name,
        pid: process.pid,
        startedAt: session.startedAt,
      }
      const tmp = `${linkFile}.tmp`
      writeFileSync(tmp, JSON.stringify(link, null, 2))
      renameSync(tmp, linkFile)
      note(`event hub on 127.0.0.1:${hubPort} (link: ${linkFile})`)
      // SSE 心跳：空闲时保活（GUI 端读超时 20s > ping 15s，不会误断）
      pingTimer = setInterval(() => {
        for (const res of clients) {
          try { res.write(': ping\n\n') } catch { clients.delete(res) }
        }
      }, 15_000)
      if (typeof pingTimer.unref === 'function') pingTimer.unref()

      push('session', session)
      scheduleStructureRefresh('session-start', 50)
    } catch (e) {
      note(`hub unavailable (GUI disabled for this session): ${(e as Error).message}`)
      try { hub?.close() } catch { /* ignore */ }
      hub = null
      hubPort = null
      throw e
    }
  }

  /** 惰性启动（幂等、并发安全）：所有调用方共享同一个 in-flight promise。 */
  function ensureHub(): Promise<void> {
    if (!hubPromise) {
      hubPromise = startHub().catch((e) => {
        hubPromise = null
        throw e
      })
    }
    return hubPromise
  }

  function close(): void {
    for (const res of clients) { try { res.end() } catch { /* ignore */ } }
    clients.clear()
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
    try { hub?.close() } catch { /* ignore */ }
    hub = null
    hubPort = null
  }

  // ---------- 结构文件追踪 ----------

  function currentStructureFile(): { path: string; format: 'res' | 'ins' } | null {
    const dir = srcDataDir ?? opts.data
    const out = srcOutDir
    const name = srcName ?? opts.name
    if (!name) return null
    // ① outDir 的 .res（当前会话最新解出/精修产物——自动刷新的主角）
    if (out && isAbsolute(out) && existsSync(join(out, `${name}.res`))) {
      return { path: join(out, `${name}.res`), format: 'res' }
    }
    if (!dir || !isAbsolute(dir)) return null
    // ② dataDir 的 .res（外部既有的精修模型）→ ③ dataDir 的 .ins（原始输入）
    for (const ext of ['res', 'ins'] as const) {
      const p = join(dir, `${name}.${ext}`)
      if (existsSync(p)) return { path: p, format: ext }
    }
    return null
  }

  function scheduleStructureRefresh(reason: string, delayMs = 250): void {
    if (structureTimer) clearTimeout(structureTimer)
    structureTimer = setTimeout(() => {
      structureTimer = null
      try {
        const found = currentStructureFile()
        if (!found) return
        const content = readFileSync(found.path, 'utf8')
        if (content.length > MAX_STRUCTURE_CHARS) {
          note(`structure file too large to push (${content.length} chars): ${found.path}`)
          return
        }
        if (lastStructure && lastStructure.path === found.path && lastStructure.content === content) return
        lastStructure = { path: found.path, content }
        const evt: GuiStructureEvent = { path: found.path, format: found.format, content, ts: Date.now(), reason }
        push('structure', evt)
      } catch (e) {
        note(`structure refresh failed: ${(e as Error).message}`)
      }
    }, delayMs)
    if (typeof structureTimer.unref === 'function') structureTimer.unref()
  }

  // ---------- GUI 唤醒 ----------

  function readGuiConfig(): PersistedGuiConfig | null {
    try { return JSON.parse(readFileSync(guiConfigFile, 'utf8')) as PersistedGuiConfig } catch { return null }
  }

  /** 解析 GUI 入口：返回 {kind:'native'|'js', entry}。原生二进制直接执行；.js 用 node 跑。 */
  function resolveGuiEntry(input: string): { kind: 'native' | 'js'; entry: string } | null {
    const p = resolve(input)
    try {
      const st = statSync(p)
      if (st.isFile()) {
        if (p.toLowerCase().endsWith('.js')) return { kind: 'js', entry: p }
        // Windows .exe / Linux 无后缀可执行文件 → 原生二进制
        return { kind: 'native', entry: p }
      }
      if (st.isDirectory()) {
        const exe = process.platform === 'win32' ? 'crystal-mcp-gui.exe' : 'crystal-mcp-gui'
        const candidates = [
          join(p, exe),
          join(p, 'target', 'release', exe),
          join(p, 'dist', 'server.js'),
          join(p, 'server.js'),
        ]
        for (const cand of candidates) {
          if (existsSync(cand)) return cand.endsWith('.js') ? { kind: 'js', entry: cand } : { kind: 'native', entry: cand }
        }
      }
    } catch { /* not found */ }
    return null
  }

  async function maybeSpawnGui(force = false): Promise<void> {
    const cfg = readGuiConfig()
    if (!cfg?.resolved && !cfg?.path) return
    const resolved = resolveGuiEntry(cfg.resolved ?? cfg.path!)
    if (!resolved) {
      note(`configured GUI path is gone: ${cfg.resolved ?? cfg.path}`)
      return
    }
    if (!force && guiSpawnedAt && Date.now() - guiSpawnedAt < GUI_SPAWN_DEBOUNCE_MS) return
    if (!hubPort) { await ensureHub(); if (!hubPort) return }
    guiSpawnedAt = Date.now()
    guiEntry = resolved.entry
    try {
      // 原生二进制：进程即窗口；JS 版：无头 host + 系统浏览器 app 窗口（--open）
      const args = resolved.kind === 'native'
        ? [resolved.entry, '--link', linkFile]
        : [resolved.entry, '--link', linkFile, '--open']
      const child = spawn(args.shift()!, args, { detached: true, stdio: 'ignore' })
      child.unref()
      note(`GUI launched (${resolved.kind}): ${resolved.entry} (link ${linkFile})`)
    } catch (e) {
      note(`GUI launch failed (solving continues unaffected): ${(e as Error).message}`)
    }
  }

  function status(): GuiStatus {
    const cfg = readGuiConfig()
    const raw = cfg?.path ?? null
    return {
      configured: !!(raw || cfg?.resolved),
      path: raw,
      entry: guiEntry ?? (cfg?.resolved ?? null),
      hubRunning: !!hub,
      hubPort,
      linkFile,
      guiSpawnedAt,
    }
  }

  // ---------- 事件入口 ----------

  function onCall(args: { action: string; option?: string; index?: number; inputs?: Record<string, unknown> }): GuiBridgeCallRef {
    const id = nextId++
    const evt: GuiCallEvent = {
      id,
      ts: Date.now(),
      action: args.action as GuiCallEvent['action'],
      option: args.option,
      index: args.index,
      inputs: args.inputs,
    }
    void ensureHub()
      .then(() => { push('call', evt); return maybeSpawnGui() })
      .catch((e) => note(`onCall bridge error: ${(e as Error).message}`))
    return { id }
  }

  function onResult(ref: GuiBridgeCallRef | null, input: GuiBridgeResultInput, hook?: { action?: string; option?: string }): void {
    void (async () => {
      try {
        await ensureHub()
        let payload = ''
        let message: string | undefined
        let truncated = false
        if (input.error !== undefined) {
          payload = input.error
          message = input.error
        } else {
          try {
            payload = JSON.stringify(input.result, null, 2) ?? 'null'
          } catch { payload = String(input.result) }
          if (payload.length > MAX_PAYLOAD_CHARS) {
            payload = payload.slice(0, MAX_PAYLOAD_CHARS)
            truncated = true
          }
          const r = input.result as { message?: unknown } | null
          if (r && typeof r.message === 'string') message = r.message
        }
        const evt: GuiResultEvent = {
          id: ref?.id ?? nextId++,
          ts: Date.now(),
          ok: input.ok,
          elapsedMs: input.elapsedMs,
          message,
          payload,
          truncated,
          error: input.error,
        }
        push('result', evt)
        // 每次求解/编辑步骤（select）后刷新 3D 结构面板的数据源
        if (hook?.action === 'select') scheduleStructureRefresh(`after ${hook.option ?? 'select'}`)
      } catch (e) {
        note(`onResult push failed: ${(e as Error).message}`)
      }
    })()
  }

  function noteSource(dataDir: string | undefined, name: string | undefined, outDir?: string): void {
    if (!dataDir && !name && !outDir) return
    srcDataDir = dataDir ?? srcDataDir
    srcName = name ?? srcName
    srcOutDir = outDir ?? srcOutDir
    lastStructure = null   // 数据目录变了：强制重推
    scheduleStructureRefresh('task-switch', 100)
  }

  async function configureGuiPath(path: string): Promise<GuiStatus> {
    const resolved = resolveGuiEntry(path)
    if (!resolved) {
      throw new Error(`No GUI entry found at "${path}". Pass the crystal-mcp-gui package directory, its native executable (crystal-mcp-gui.exe), or a GUI server.js path.`)
    }
    mkdirSync(join(opts.workspace, '.crystal'), { recursive: true })
    writeFileSync(guiConfigFile, JSON.stringify({ path: resolve(path), resolved: resolved.entry }, null, 2))
    note(`GUI path configured (${resolved.kind}): ${resolved.entry}`)
    await ensureHub()
    await maybeSpawnGui(true)
    return status()
  }

  async function openNow(): Promise<GuiStatus> {
    await ensureHub()
    await maybeSpawnGui(true)
    return status()
  }

  return { onCall, onResult, noteSource, configureGuiPath, guiStatus: status, openNow, close }
}
