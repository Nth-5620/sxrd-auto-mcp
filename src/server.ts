#!/usr/bin/env node
/**
 * sxrd-auto-mcp —— SXRD 自动解单晶 MCP server（stdio 传输）。
 *
 * 由 crystal-plugin（DeepSeek Harness 插件形态）独立化而来：领域核心 src/olex2 + src/adapter
 * 零修改迁入，本文件是唯一的接口层——把 crystal_menu 披露式菜单（稳定 option id + 硬门禁 +
 * 操作日志）以 MCP tool 暴露给任何支持 MCP 的 agent（ZCode/Claude/Cline/自研）。
 *
 * 形态（docs/48 §4.2 + docs/wiki/08 工作区与自检）：
 *   - stdio 传输：本地 agent 事实标准；SHELX/数据文件都是本地资源，本地语义天然匹配。
 *   - 每连接一个会话（MenuToolState + 当前任务 ctx）：根治旧插件"全局单例状态"的并发缺陷。
 *   - workspace 沙箱：`--workspace <dir>` 之外不读不写；项目产物全部落 <workspace>/.crystal/
 *     （origindata/cache/output/backup/logs/projects + README + config.json），绝不写进包本体目录。
 *   - 启动自检：每个连接首次工具调用时注入 startup 健康摘要（bin 依赖/工作区/数据）；
 *     缺件时给"本地发现→下载→crystal_config 持久化→crystal_health 复检"的分步引导。
 *   - 文档三层披露：docs/wiki（参考手册）/ skills（操作手册）/ examples（实例），
 *     经 crystal_docs 工具按环节自取；工具描述与 startup 载荷负责在合适环节给指针。
 *
 * 用法：
 *   sxrd-auto-mcp --workspace <dir> [--shelx-dir <dir>] [--name <basename>] [--data <dir>] [--doctor]
 *   环境变量等价：CRYSTAL_WORKSPACE / SHELX_DIR / CRYSTAL_GUI。
 *   配置优先级：CLI 显式参数 > <workspace>/.crystal/config.json > 默认值；
 *   crystal_config 在运行期写 config.json 并即刻生效（重启后 CLI 仍优先）。
 */
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMenuToolState, executeMenuAction, type MenuToolArgs, type TaskCtxResolver } from './olex2/menu-tool.ts'
import { createGuiBridge, type GuiBridge } from './gui-bridge.ts'
import type { Kctx } from './olex2/runcore.ts'
import { killRunningShelx } from './olex2/runcore.ts'
import { isOfflineMode } from './adapter/checkcif.ts'
import { detectSkillDirs, installSkills } from './skills.ts'
import {
  SERVER_VERSION, findPackageRoot, runHealthCheck, discoverShelxDirs, formatHealthSummary,
  BINARY_SPECS, findExeInDir, type HealthReport,
} from './doctor.ts'
import {
  crystalLayout, ensureLayout, loadConfig, saveConfig, collectWorkspaceState, regenerateReadme,
  appendSessionLog, importOriginData, archiveProducts, type CrystalConfig,
} from './workspace.ts'
// [debug] 可选 debug 模式（默认关；剥离 = 删本文件 + grep '[debug]' 的行 + crystal_debug 注册块）
import {
  initDebug, setDebug, getDebugState, debugStatus, debugReport, debugDir,
  resolveDebug, detectProblem, captureProblem, attachDebugAsk, addAssessmentNote, debugTrace,
  type DebugState,
} from './debug.ts'

// ---------- CLI 参数（记录显式性，供与 config.json 按优先级合并） ----------

interface CliArgs {
  workspace: string
  /** 以下为 undefined = 用户未显式给出（回落 config.json/默认值） */
  data?: string
  name?: string
  shelxDir?: string
  gui?: string
  doctor?: boolean
  /** 安装随包 Agent Skills（全局技能目录或 --skills-dir 指定的目录）后退出 */
  installSkills?: boolean
  skillsDirs?: string[]
  /** [debug] */
  debug?: boolean
}

function printHelp(): void {
  process.stderr.write(`sxrd-auto-mcp — SXRD single-crystal solving MCP server (stdio)

Usage:
  sxrd-auto-mcp --workspace <dir> [options]

Options:
  --workspace <dir>   Your project folder (sandbox root). ALL sxrd-auto-mcp artifacts
                      (origindata/cache/output/backup/logs/projects, README.md,
                      config.json) live under <dir>/.crystal/ — nothing is written
                      into this package's own directory. Default: CWD.
  --data <dir>        Directory holding the data files. Default: config.json dataDir,
                      else <workspace> (origindata is used automatically when it
                      holds the data and the workspace root does not).
  --name <basename>   Data base name (e.g. "HNO3_auto"). Default: config.json name,
                      else auto-detect the single *.ins (else *.res) base name.
  --shelx-dir <dir>   SHELX binaries directory. Default: config.json shelxDir, else
                      SHELX_DIR env, else this package's ./bin. Missing binaries?
                      The first tool call reports a startup self-check with repair
                      guidance (crystal_config persists a fix at runtime).
  --gui <path>        crystal-mcp-gui package/executable path (optional human viewer).
  --debug             Debug mode: tool responses that hit a problem record it under
                      <workspace>/.crystal/logs/debug/ and ask the agent for a short
                      assessment (submitted via the crystal_debug tool). Off by default;
                      also: config.json {"debug":true} or env CRYSTAL_DEBUG=1; runtime
                      toggle via crystal_debug {action:"enable"/"disable"}.
  --doctor            Run the startup self-check, print the JSON report, exit.
  --install-skills    Copy the bundled Agent Skills (agent-skills/<name>/SKILL.md) into the
                      global skill directories of installed harnesses (Claude Code
                      ~/.claude/skills, OpenCode ~/.config/opencode/skills, Codex ~/.codex/skills).
                      Without this flag the skills are only discoverable via crystal_docs.
  --skills-dir <dir>  Install skills into an explicit directory (repeatable; implies --install-skills).
  --version           Print version.
  -h, --help          This help.

MCP client config example (JSON):
  { "mcpServers": { "crystal": {
      "command": "npx", "args": ["-y", "@sxrd-auto/mcp", "--workspace", "/path/to/project"],
      "env": { "SHELX_DIR": "/path/to/shelx-bin" } } } }

Agent-facing tools: crystal_menu (solve pipeline), crystal_health (self-check),
crystal_config (runtime config), crystal_workspace (project workspace upkeep),
crystal_docs (read docs/wiki + skills + examples), crystal_gui (human viewer).
`)
}

function parseArgs(argv: string[]): CliArgs {
  const env = process.env
  let workspace: string | undefined
  let data: string | undefined
  let name: string | undefined
  let shelxDir: string | undefined
  let gui: string | undefined
  let doctor = false
  let installSkills = false
  const skillsDirs: string[] = []
  let debug = false // [debug]
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { printHelp(); process.exit(0) }
    // --version 走 stdout（标准约定；stderr 是 MCP 协议的日志通道，脚本/CI 抓版本时应读 stdout）
    if (a === '--version') { process.stdout.write(`sxrd-auto-mcp ${SERVER_VERSION}\n`); process.exit(0) }
    if (a === '--doctor') { doctor = true; continue }
    if (a === '--install-skills') { installSkills = true; continue }
    if (a === '--debug') { debug = true; continue } // [debug]
    const val = () => { const v = argv[++i]; if (!v) { process.stderr.write(`Missing value for ${a}\n`); process.exit(2) } return v }
    if (a === '--workspace') workspace = val()
    else if (a === '--data') data = val()
    else if (a === '--name') name = val()
    else if (a === '--shelx-dir') shelxDir = val()
    else if (a === '--gui') gui = val()
    else if (a === '--skills-dir') { skillsDirs.push(resolve(val())); installSkills = true }
    else { process.stderr.write(`Unknown argument: ${a} (see --help)\n`); process.exit(2) }
  }
  return {
    workspace: resolve(workspace ?? env.CRYSTAL_WORKSPACE ?? process.cwd()),
    data: data ? resolve(data) : undefined,
    name,
    shelxDir: shelxDir ?? (env.SHELX_DIR && isAbsolute(env.SHELX_DIR) ? env.SHELX_DIR : undefined),
    gui: gui ?? env.CRYSTAL_GUI,
    doctor,
    installSkills,
    skillsDirs,
    debug, // [debug]
  }
}

/** 数据基名自动探测：唯一 *.ins 基名 > 唯一 *.res 基名 > "crystal"。 */
function detectDataName(dataDir: string): string {
  let entries: string[]
  try { entries = readdirSync(dataDir) } catch { return 'crystal' }
  const basesWith = (ext: string) =>
    new Set(entries.filter((f) => f.toLowerCase().endsWith(ext) && !f.startsWith('.')).map((f) => f.slice(0, -ext.length)))
  const ins = basesWith('.ins')
  if (ins.size === 1) return [...ins][0]
  const res = basesWith('.res')
  if (res.size === 1) return [...res][0]
  return 'crystal'
}

// ---------- 生效设置（CLI > config.json > 默认；crystal_config 运行期改写后即刻生效） ----------

const PKG_ROOT = findPackageRoot(fileURLToPath(import.meta.url))
const PKG_BIN = join(PKG_ROOT, 'bin')

interface Settings {
  workspace: string
  dataDir: string
  name: string
  shelxDir?: string
  gui?: string
  debug: DebugState // [debug]
}

let settings: Settings

/** 生效数据目录：显式配置目录原样；默认=workspace 根时，若根里没有该基名的数据而
 *  origindata/ 有 → 自动改用 origindata（自愈：LLM 把数据导入 origindata 后无需改配置）。 */
function effectiveDataDir(): string {
  const l = crystalLayout(settings.workspace)
  const hasData = (dir: string) =>
    existsSync(join(dir, `${settings.name}.ins`)) || existsSync(join(dir, `${settings.name}.res`)) || existsSync(join(dir, `${settings.name}.hkl`))
  if ((settings.dataDir === settings.workspace) && !hasData(settings.workspace) && hasData(l.origindata)) return l.origindata
  return settings.dataDir
}

/** 从 CLI + config.json 合成生效设置（优先级：CLI 显式 > config.json > 默认/自动探测）。 */
async function initSettings(cli: CliArgs): Promise<Settings> {
  mkdirSync(cli.workspace, { recursive: true })
  const cfg: CrystalConfig = await loadConfig(cli.workspace)
  let dataDir = cli.data ?? cfg.dataDir ?? cli.workspace
  let name = cli.name ?? cfg.name ?? ''
  let shelxDir = cli.shelxDir ?? cfg.shelxDir
  let gui = cli.gui ?? cfg.gui
  if (!shelxDir) {
    // 默认 bin：包自带 bin（安装即用）→ 启动目录 bin（兼容旧约定）
    for (const cand of [PKG_BIN, resolve(process.cwd(), 'bin')]) {
      try { if (statSync(cand).isDirectory()) { shelxDir = cand; break } } catch { /* next */ }
    }
  }
  // name 探测：先试配置/默认数据目录，再试 origindata（导入后的规范位置）
  if (!name) {
    name = detectDataName(dataDir)
    if (name === 'crystal') {
      const origin = join(cli.workspace, '.crystal', 'origindata')
      const n2 = detectDataName(origin)
      if (n2 !== 'crystal') { name = n2; dataDir = origin }
    }
  }
  return { workspace: cli.workspace, dataDir: resolve(dataDir), name, shelxDir, gui, debug: resolveDebug(cli.debug, cfg.debug, process.env.CRYSTAL_DEBUG) } // [debug] resolveDebug
}

// ---------- 健康自检（进程级缓存 + 按需重算） ----------

function computeHealth(): HealthReport {
  return runHealthCheck({
    workspace: settings.workspace,
    dataDir: effectiveDataDir(),
    name: settings.name,
    shelxDir: settings.shelxDir,
    pkgRoot: PKG_ROOT,
  })
}

/** 文档三层披露指针（随 startup 载荷与 crystal_health 一起发给 LLM）。 */
function docsPointer(): Record<string, unknown> {
  return {
    tiers: {
      manual: 'docs/wiki/00_index.md — full reference: every option, param, response field, interpretation rule',
      skills: 'skills/00_index.md — operational playbooks for recurring scenarios',
      examples: 'examples/README.md — worked end-to-end cases',
    },
    howToRead: 'call the crystal_docs tool: {action:"list"} or {action:"read", path:"skills/00_index.md"}',
    whenToRead: {
      'missing binaries / broken setup': 'skills/environment-setup.md',
      'first time with a new dataset': 'skills/new-dataset.md',
      'resuming in a new window/session': 'skills/resume-session.md',
      'unsure about an option or returned field': 'docs/wiki/00_index.md',
    },
  }
}

/** startup 自检载荷（每连接首次工具调用注入一次）。 */
function startupPayload(): Record<string, unknown> {
  const report = computeHealth()
  const out: Record<string, unknown> = {
    summary: formatHealthSummary(report),
    ok: report.ok,
    workspace: report.workspace,
    binaries: report.binaries,
    warnings: report.warnings,
    docs: docsPointer(),
  }
  if (!report.ok) {
    out.guidance = report.guidance
    out.readNext = 'skills/environment-setup.md (via crystal_docs)'
  }
  if (settings.debug.enabled) {
    out.debug = { mode: 'on', source: settings.debug.source, contract: 'tool responses carrying a failure (error / success:false / incomplete environment) get a "debug" field asking for a short assessment; submit via crystal_debug {action:"note", body:"…"}; read history via {action:"report"}' } // [debug]
  }
  return out
}

// ---------- 会话（每 MCP 连接一套，互不干扰） ----------

interface Session {
  state: ReturnType<typeof createMenuToolState>
  /** 当前活动任务 ctx（docs/47 任务切换后非空；makeKctx 优先返回它） */
  activeTaskKctx: Kctx | null
  /** 连接级子目录名：cache 下按连接隔离的 tmp+out（此前多连接共享 tmp，同名数据并发互踩） */
  connDir: string
  /** 首调用自检是否已注入（每连接一次） */
  startupSent: boolean
}

let connSeq = 0

/** 组装会话内的内核上下文（cache 按连接隔离：tmp 为 SHELX 工作区，out 为产物收集处；
 *  任务切换后 activeTaskKctx 优先——一切路径随任务走）。
 *  rootDataDir 恒等于 workspace：项目/任务存储固定在 <workspace>/.crystal/projects/，
 *  不随 dataDir（如 origindata）漂移。 */
function makeSessionKctx(session: Session): Kctx {
  if (session.activeTaskKctx) return session.activeTaskKctx
  const conn = join(settings.workspace, '.crystal', 'cache', session.connDir)
  return {
    tempDir: join(conn, 'tmp'),
    dataDir: effectiveDataDir(),
    name: settings.name,
    shelxDir: settings.shelxDir,
    outDir: join(conn, 'out'),
    rootDataDir: settings.workspace,
  }
}

/** 项目/任务 ctx 解析（docs/47；与旧 DSH 插件 index.ts 的接线等价，零宿主依赖）。 */
function makeTaskHooks(session: Session): { resolveTaskCtx: TaskCtxResolver; onTaskChanged: (p: string, t: string, r: string) => Promise<void> } {
  const projectStoreMod = () => import('./olex2/projectStore.ts')
  const findTask = async (rootDataDir: string, taskId: string) => {
    const s = await projectStoreMod()
    const index = await s.loadIndex(rootDataDir)
    return index.tasks.find((t) => t.id === taskId) ?? null
  }
  return {
    resolveTaskCtx: async (rootDataDir, taskId) => {
      const task = await findTask(rootDataDir, taskId)
      if (!task) return null
      const s = await projectStoreMod()
      // 关键：taskDirAsKctx 不含 shelxDir（存储层不知道会话配置）——必须把会话的
      // SHELX 目录注入任务 ctx，否则切任务后 solve/refine 报 "shelx not found"
      //（真实事故：TPB_1048 会话 p1/p2，见 .crystal/logs/debug）。
      return { ...s.ctxFor(rootDataDir, task), shelxDir: settings.shelxDir }
    },
    onTaskChanged: async (projectId, taskId, rootDataDir) => {
      const task = await findTask(rootDataDir, taskId)
      const s = await projectStoreMod()
      session.activeTaskKctx = task ? { ...s.ctxFor(rootDataDir, task), shelxDir: settings.shelxDir } : null
    },
  }
}

// ---------- README/进度联动 + 产物收集 ----------

/** 这些 option 执行成功后刷新 README 自动区（项目/任务状态或产物可能已变化）。 */
const README_REFRESH_OPTIONS = new Set([
  'project_new', 'project_list', 'task_switch', 'task_notes', 'task_finish', 'past_notes',
  'collect', 'report_summary', 'mark_fragment', 'reset_ledger',
])
const TASK_DONE_OPTIONS = new Set(['task_finish'])

function binariesForState(): { program: string; status: string; path?: string }[] {
  return BINARY_SPECS.map((spec) => {
    const path = settings.shelxDir ? findExeInDir(settings.shelxDir, spec.program) ?? findExeInDir(PKG_BIN, spec.program) : findExeInDir(PKG_BIN, spec.program)
    return { program: spec.program, status: path ? 'ok' : (spec.required ? 'missing' : 'optional-missing'), path: path ?? undefined }
  })
}

async function refreshReadme(): Promise<void> {
  try {
    const state = await collectWorkspaceState(settings.workspace, {
      dataDir: effectiveDataDir(),
      name: settings.name,
      shelxDir: settings.shelxDir,
      binaries: binariesForState(),
    })
    await regenerateReadme(settings.workspace, state)
  } catch (e) {
    process.stderr.write(`[sxrd-auto-mcp][workspace] README refresh failed: ${(e as Error).message}\n`)
  }
}

/** 收集当前 ctx（任务或连接）下已存在的产物文件（备份/交付归档用）。 */
function gatherProductFiles(kctx: Kctx): string[] {
  const bases = [kctx.name, `${kctx.name}_a`, `${kctx.name}_b`]
  const exts = ['.res', '.lst', '.cif', '.fcf', '.lxt', '.mat']
  const dirs = [...new Set([kctx.outDir, kctx.tempDir, kctx.dataDir].filter((d): d is string => !!d))]
  const out: string[] = []
  const seen = new Set<string>()
  for (const d of dirs) {
    for (const b of bases) for (const e of exts) {
      const p = join(d, b + e)
      if (seen.has(p)) continue
      seen.add(p)
      if (existsSync(p)) out.push(p)
    }
  }
  // 任务作用域：把笔记/账本一并归档
  if (kctx.projectId && kctx.taskId && kctx.rootDataDir) {
    for (const f of ['notes.md', 'annotation-ledger.json', 'ops.jsonl']) {
      const p = join(kctx.rootDataDir, '.crystal', 'projects', kctx.projectId, kctx.taskId, f)
      if (existsSync(p)) out.push(p)
    }
  }
  return out
}

// ---------- 工具响应统一收尾（会话日志 + [debug] 捕获/追踪） ----------

/** 当前会话/进程的运行上下文快照（debug 问题条目的复盘素材）。 */
function ctxSnapshot(session: Session | null): Record<string, unknown> {
  const k = session ? makeSessionKctx(session) : null
  return {
    workspace: settings.workspace,
    dataDir: k?.dataDir ?? effectiveDataDir(),
    name: k?.name ?? settings.name,
    tempDir: k?.tempDir, outDir: k?.outDir,
    projectId: k?.projectId, taskId: k?.taskId,
    shelxDir: settings.shelxDir ?? null,
    debug: settings.debug.enabled,
  }
}

/** 每个工具处理器的唯一出口：写会话日志；[debug] 开启时捕获失败信号并在响应上附加 LLM 评估请求；写追踪流。 */
async function finishTool(
  session: Session | null,
  tool: string,
  args: unknown,
  startedAt: number,
  payload: Record<string, unknown>,
  opts: { isError?: boolean } = {},
): Promise<{ content: [{ type: 'text'; text: string }]; isError?: boolean }> {
  const ms = Date.now() - startedAt
  const a = (args ?? {}) as { action?: string; option?: string }
  void appendSessionLog(settings.workspace, session?.connDir ?? 'shared', {
    ts: startedAt, tool, action: a.action, option: a.option,
    ok: !opts.isError, ms,
    error: typeof payload.error === 'string' ? payload.error : undefined,
    args: JSON.stringify(args ?? {}),
  })
  // [debug] 失败信号 → 问题捕获 + 评估请求；关闭时 detect/capture 立即返回 null/零副作用
  let out = payload
  const problem = detectProblem(payload)
  if (problem) {
    const cap = await captureProblem({ tool, args: JSON.stringify(args ?? {}), elapsedMs: ms, isError: opts.isError, ctx: ctxSnapshot(session) }, problem)
    if (cap) out = attachDebugAsk(payload, cap)
  }
  await debugTrace({ tool, action: a.action, option: a.option, ok: !opts.isError, ms, digest: String(payload.message ?? payload.error ?? '').slice(0, 400) })
  const text = JSON.stringify(out, null, 2)
  return opts.isError
    ? { isError: true, content: [{ type: 'text', text }] }
    : { content: [{ type: 'text', text }] }
}

// ---------- 主入口 ----------

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2))
  settings = await initSettings(cli)

  // 工作区布局就位（origindata/cache/output/backup/logs/projects + config.json 已由 initSettings 读过）
  await ensureLayout(settings.workspace)

  process.stderr.write(`[sxrd-auto-mcp] v${SERVER_VERSION} workspace=${settings.workspace}\n`)
  process.stderr.write(`[sxrd-auto-mcp] data=${settings.dataDir} name=${settings.name}\n`)
  process.stderr.write(`[sxrd-auto-mcp] shelxDir=${settings.shelxDir ?? '(unset — crystal_health will guide)'}\n`)
  if (settings.debug.enabled) process.stderr.write(`[sxrd-auto-mcp] debug=on (source=${settings.debug.source}; artifacts in ${debugDir()})\n`) // [debug]

  // [debug] debug 记录器就位（关闭时零开销、零落盘）
  initDebug(settings.workspace, settings.debug)

  // 初始 README（拓扑 + 进度 + 续跑指引）；此后在项目/任务变动后自动刷新
  await refreshReadme()

  // --doctor：人类/CI 自检通道（打印 JSON 报告后退出，不启动 stdio 服务）
  if (cli.doctor) {
    const report = computeHealth(true)
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    process.exit(report.ok ? 0 : 1)
  }

  // --install-skills：把 agent-skills/ 安装进 harness 的全局技能目录（安装后退出，不进入 stdio 服务）
  if (cli.installSkills) {
    const targets = cli.skillsDirs?.length ? cli.skillsDirs.map((dir) => ({ harness: 'custom', dir })) : await detectSkillDirs()
    if (!targets.length) {
      process.stdout.write('No harness skill directory found (looked for ~/.claude, ~/.config/opencode, ~/.codex).\nUse --skills-dir <dir> to install into an explicit directory.\n')
      process.exit(1)
    }
    const r = await installSkills(targets.map((t) => t.dir))
    process.stdout.write(JSON.stringify({ installed: r.installed, targets: targets.map((t) => `${t.harness}: ${t.dir}`) }, null, 2) + '\n')
    process.exit(0)
  }

  // ---------- GUI 事件桥（人类用户窗口；纯旁路，失败不影响求解） ----------

  // 进程级单例：跨 MCP 连接共享一个事件 hub（GUI 只有一个窗口，事件按会话信息归属即可）。
  const gui: GuiBridge = createGuiBridge({ workspace: settings.workspace, data: effectiveDataDir(), name: settings.name })

  if (settings.gui) {
    try {
      writeFileSync(join(settings.workspace, '.crystal', 'gui.json'), JSON.stringify({ path: resolve(settings.gui) }, null, 2))
      process.stderr.write(`[sxrd-auto-mcp] gui path configured: ${resolve(settings.gui)}\n`)
    } catch (e) {
      process.stderr.write(`[sxrd-auto-mcp][gui] failed to persist gui.json: ${(e as Error).message}\n`)
    }
  }

  const handle = serveStdio(() => {
    const session: Session = {
      state: createMenuToolState(),
      activeTaskKctx: null,
      connDir: `conn-${Date.now().toString(36)}-${++connSeq}`,
      startupSent: false,
    }
    // 连接级 cache 子目录（tmp/out）就位
    const conn = join(settings.workspace, '.crystal', 'cache', session.connDir)
    mkdirSync(join(conn, 'tmp'), { recursive: true })
    mkdirSync(join(conn, 'out'), { recursive: true })

    const hooks = makeTaskHooks(session)

    const server = new McpServer(
      { name: 'sxrd-auto-mcp', version: SERVER_VERSION },
      {
        capabilities: { tools: {} },
        // docs/49 §6.4：instructions 只描述能力与不变量，不预设工作路线；方法优劣评价留给 LLM。
        // 输出契约（data/verdict 分层）在此声明一次；文档三层与自检机制在此点名。
        instructions:
          'Crystal-structure solving server. The solve pipeline is driven by "crystal_menu": action "show" lists the current menu level with stable option ids, "select" executes one option, "perceive" returns the current-level context, "log" shows the audit trail. ' +
          'Supporting tools: "crystal_health" (environment self-check: SHELX binaries, workspace, data), ' +
          '"crystal_config" (persist runtime config such as shelxDir to <workspace>/.crystal/config.json), ' +
          '"crystal_workspace" (project workspace upkeep: status/refresh_readme/backup/finalize/import_data), ' +
          '"crystal_docs" (read the bundled docs: docs/wiki manual, skills playbooks, examples), ' +
          '"crystal_gui" (passive human-facing viewer window, optional). ' +
          'On your first call of a connection, the response carries a "startup" field: a self-check of binaries/workspace/data — read it before solving and repair via the guidance if incomplete. ' +
          'All artifacts of this project live under <workspace>/.crystal/ (see its README.md: topology, progress, resume instructions); keep them there, never assume the package directory. ' +
          'Invariants: selection is by the stable string "option" id (the integer index is only a position hint); ' +
          'items with unmet file prerequisites are hidden or hard-rejected. ' +
          'Optional debug mode (crystal_debug tool; default off): when enabled, responses that hit a problem carry a "debug" field ' +
          'asking for a short written assessment — comply, it is persisted for later windows. ' +
          'Output contract: "message" is a one-line program summary; "result" holds the measurement data ' +
          '(coordinates, distances, tables); "verdict" (when present) holds rule-based program classifications — ' +
          'each verdict item names its rule and thresholds, is advisory only, and can be wrong for incomplete models; ' +
          'recompute from data when it matters.',
      },
    )

    server.registerTool(
      'crystal_menu',
      {
        title: 'Crystal solve menu',
        description:
          'Disclosure-style crystal solve menu: drives OLEX2-derived solve/refine mechanisms (headless, real SHELX binaries) ' +
          'AND exposes the full domain toolbox (periodicity overview, structure analysis/focus/extend, geometric confidence, ' +
          'disorder, INS decisions/edits, data health, symmetry, template match). ' +
          'Each level only exposes currently-available actions plus a metric summary; locked items (hard gate) are rejected. ' +
          'Meta: index -1 saves product snapshot, -2 ends session. ' +
          'The FIRST response of a connection also carries a "startup" self-check (binaries/workspace/data) — honor it. ' +
          'Full operation manual for agents: read docs/wiki/00_index.md via the crystal_docs tool ' +
          '(operational playbooks: skills/00_index.md) — read before first use and when unsure about an option or a returned field.' +
          // 离线部署在工具描述里就说清楚（而不是等 agent 调了 checkcif 才知道）：这是唯一会外发数据的操作
          (isOfflineMode()
            ? ' This deployment runs OFFLINE (CRYSTAL_OFFLINE=1): online CheckCIF is disabled — never attempt to upload structure data anywhere (no CheckCIF, no web upload); validate locally instead.'
            : ''),
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['show', 'select', 'perceive', 'log'],
              description: 'show=current-level menu with stable option ids; select=execute by option id (or index); perceive=structure summary; log=operation history',
            },
            option: { type: 'string', description: 'Stable string menu-item id (e.g. "prep", "solve_xs", "structure_focus"). Use this instead of index: it never shifts.' },
            index: { type: 'integer', description: 'Integer index for select (positive=current visible action, 0=back to parent, negative=meta -1 save / -2 end).' },
            inputs: { type: 'object', additionalProperties: true, description: 'Parameters for the menu item (e.g. refine_n {cycles:20}; structure_focus {atom:"CU1A", mode:"initial"}; solve_xt {hand:"a"|"b"|"auto"})' },
          },
          required: ['action'],
          additionalProperties: false,
        }),
      },
      async (args) => {
        // GUI 旁路：每次调用都推给人类窗口；从不 await、从不影响执行与返回。
        const callRef = gui.onCall(args as MenuToolArgs)
        const startedAt = Date.now()
        // 首调用注入 startup 自检（需求：对话内第一次调用主动反馈状态）
        let startup: Record<string, unknown> | undefined
        if (!session.startupSent) {
          session.startupSent = true
          startup = startupPayload()
        }
        try {
          const result = await executeMenuAction(session.state, args as MenuToolArgs, () => makeSessionKctx(session), hooks)
          gui.onResult(callRef, { ok: true, result, elapsedMs: Date.now() - startedAt }, { action: args.action, option: args.option })
          // 任务切换后同步结构文件定位（dataDir/name 可能随任务变化）
          const kctx = makeSessionKctx(session)
          gui.noteSource(kctx.dataDir, kctx.name, kctx.outDir)
          // 项目/任务/产物变动 → 刷新 README 自动区（程序侧维护；task_finish 额外归档交付）
          const opt = typeof args.option === 'string' ? args.option : ''
          if (args.action === 'select' && opt && README_REFRESH_OPTIONS.has(opt)) {
            await refreshReadme()
            if (TASK_DONE_OPTIONS.has(opt) && !result.error) {
              try {
                // 任务作用域产物 + 连接级 cache 产物（先 solve 后立项的场景）一并归档
                const files = new Set(gatherProductFiles(makeSessionKctx(session)))
                const conn = join(settings.workspace, '.crystal', 'cache', session.connDir)
                for (const f of gatherProductFiles({ tempDir: join(conn, 'tmp'), outDir: join(conn, 'out'), dataDir: effectiveDataDir(), name: settings.name })) files.add(f)
                await archiveProducts(settings.workspace, 'output', [...files], opt)
              } catch { /* 归档失败不影响主流程 */ }
            }
          }
          const payload = startup ? { ...result, startup } : result
          return await finishTool(session, 'crystal_menu', args, startedAt, payload)
        } catch (e) {
          const msg = `crystal_menu failed: ${(e as Error).message}`
          gui.onResult(callRef, { ok: false, error: msg, elapsedMs: Date.now() - startedAt })
          const payload: Record<string, unknown> = { error: msg }
          if (startup) payload.startup = startup
          return await finishTool(session, 'crystal_menu', args, startedAt, payload, { isError: true })
        }
      },
    )

    // crystal_health —— 环境自检入口（需求 #1）：完整报告 + 缺件修复引导 + 复检。
    server.registerTool(
      'crystal_health',
      {
        title: 'Crystal environment health check',
        description:
          'Self-check of this server\'s runtime environment: SHELX suite binaries (shelxt/shelxl required; shelxs/shelxd/platon optional), ' +
          'workspace layout, and data files. When binaries are missing, the response includes step-by-step guidance: ' +
          'reuse a discovered local installation (dirs scanned), or download (SHELX is academic-free after registration at shelx.uni-goettingen.de), ' +
          'then persist the fix with crystal_config {action:"set", shelxDir:...} and call this tool again to confirm. ' +
          'Playbook: crystal_docs read skills/environment-setup.md.',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            scan: { type: 'boolean', description: 'Also run the local-discovery scan even when required binaries are present (default: only when missing)' },
          },
          additionalProperties: false,
        }),
      },
      async (args) => {
        const startedAt = Date.now()
        try {
          const report = computeHealth()
          const needScan = !report.ok || (args as { scan?: boolean } | undefined)?.scan === true
          const discovered = needScan ? discoverShelxDirs(settings.workspace) : []
          const payload: Record<string, unknown> = {
            message: formatHealthSummary(report),
            report,
            docs: docsPointer(),
          }
          if (!report.ok) payload.guidance = report.guidance
          if (discovered.length) payload.discoveredDirs = discovered
          await refreshReadme()
          return await finishTool(session, 'crystal_health', args, startedAt, payload)
        } catch (e) {
          return await finishTool(session, 'crystal_health', args, startedAt, { error: (e as Error).message }, { isError: true })
        }
      },
    )

    // crystal_config —— 运行期配置（需求 #1 的"修改配置文件确保完整运行"落点）。
    server.registerTool(
      'crystal_config',
      {
        title: 'Crystal runtime config',
        description:
          'Read or persist runtime configuration to <workspace>/.crystal/config.json. ' +
          'action "get": show current effective settings and their source (CLI / config.json / default). ' +
          'action "set": write fields {shelxDir?, dataDir?, name?, gui?, debug?} — shelxDir points at a directory containing ' +
          'shelxt/shelxl(/shelxs/shelxd/platon) executables; it takes effect immediately for all subsequent calls and survives restarts ' +
          '(a CLI --shelx-dir still overrides it at launch); debug=true/false turns the optional debug mode on/off. ' +
          'After setting shelxDir, verify with crystal_health.',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['get', 'set'], description: 'get=show effective settings; set=persist fields' },
            shelxDir: { type: 'string', description: 'set: directory holding shelxt/shelxl/... executables' },
            dataDir: { type: 'string', description: 'set: directory holding the data files' },
            name: { type: 'string', description: 'set: data base name (<name>.ins/.hkl)' },
            gui: { type: 'string', description: 'set: crystal-mcp-gui package/executable path' },
            debug: { type: 'boolean', description: 'set: debug mode on/off (problem capture + LLM assessment requests; artifacts in .crystal/logs/debug/)' },
          },
          required: ['action'],
          additionalProperties: false,
        }),
      },
      async (args) => {
        const a = args as { action: 'get' | 'set'; shelxDir?: string; dataDir?: string; name?: string; gui?: string; debug?: boolean }
        const startedAt = Date.now()
        try {
          if (a.action === 'get') {
            const cfg = await loadConfig(settings.workspace)
            return await finishTool(session, 'crystal_config', args, startedAt, {
              message: 'Current effective settings (source: CLI > config.json > default).',
              effective: {
                workspace: settings.workspace, dataDir: effectiveDataDir(), name: settings.name,
                shelxDir: settings.shelxDir ?? null, gui: settings.gui ?? null, debug: settings.debug,
              },
              configFile: crystalLayout(settings.workspace).config,
              configContent: cfg,
              precedence: 'CLI explicit flags > config.json (this file, editable at runtime via action "set") > defaults/auto-detection',
            })
          }
          // set
          const patch: Partial<CrystalConfig> = {}
          const messages: string[] = []
          if (a.shelxDir != null) {
            const dir = resolve(a.shelxDir)
            if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
              return await finishTool(session, 'crystal_config', args, startedAt, { error: `shelxDir is not an existing directory: ${dir}` }, { isError: true })
            }
            const found = BINARY_SPECS.map((s) => ({ program: s.program, path: findExeInDir(dir, s.program) }))
            const any = found.some((f) => f.path)
            if (!any) messages.push(`warning: no recognized executable (${BINARY_SPECS.map((s) => s.program).join('/')}) found in ${dir} — the path was saved anyway, crystal_health will still report these programs missing`)
            else messages.push(`found: ${found.filter((f) => f.path).map((f) => `${f.program} → ${f.path}`).join(', ')}`)
            patch.shelxDir = dir
            settings.shelxDir = dir
          }
          if (a.dataDir != null) { patch.dataDir = resolve(a.dataDir); settings.dataDir = patch.dataDir }
          if (a.name != null) { patch.name = a.name; settings.name = a.name }
          if (a.gui != null) { patch.gui = resolve(a.gui); settings.gui = patch.gui }
          if (a.debug != null) { // [debug]
            patch.debug = a.debug
            settings.debug = setDebug(a.debug, 'config')
            messages.push(`debug mode ${a.debug ? 'ON' : 'OFF'}${a.debug ? ' — failing responses now record problems under .crystal/logs/debug/ and ask for your assessment (crystal_debug note)' : ''}.`)
          }
          if (Object.keys(patch).length === 0) {
            return await finishTool(session, 'crystal_config', args, startedAt, { error: 'set needs at least one of shelxDir/dataDir/name/gui/debug' }, { isError: true })
          }
          const saved = await saveConfig(settings.workspace, patch)
          messages.unshift(`Saved to ${crystalLayout(settings.workspace).config}: ${Object.keys(patch).join(', ')} — effective immediately.`)
          messages.push('Next: call crystal_health to confirm the environment is READY before solving.')
          await refreshReadme()
          return await finishTool(session, 'crystal_config', args, startedAt, { message: messages.join(' '), effective: { dataDir: effectiveDataDir(), name: settings.name, shelxDir: settings.shelxDir, gui: settings.gui, debug: settings.debug }, config: saved })
        } catch (e) {
          return await finishTool(session, 'crystal_config', args, startedAt, { error: (e as Error).message }, { isError: true })
        }
      },
    )

    // crystal_workspace —— 项目工作区维护（需求 #2 的 LLM 侧入口；程序侧=自动布局/README/日志）。
    server.registerTool(
      'crystal_workspace',
      {
        title: 'Crystal project workspace',
        description:
          'Upkeep of the crystal-mcp workspace inside YOUR project folder (<workspace>/.crystal/ with origindata/cache/output/backup/logs/projects + README.md). ' +
          'action "status": layout paths, config, environment summary, project/task progress. ' +
          'action "refresh_readme": regenerate the README auto zone (topology/environment/progress); the free zone you may have written is preserved. ' +
          'action "backup" {label?}: snapshot the current task/session products into backup/<label>-<timestamp>/. ' +
          'action "finalize" {label?}: archive current products as the deliverable into output/<label>-<timestamp>/. ' +
          'action "import_data" {from?}: copy data files (.ins/.hkl/.res/...) from a directory (default: workspace root) into origindata/ and point dataDir there. ' +
          'Prefer working under a task (crystal_menu → project → project_new/task_switch) so products/logs stay isolated per crystal; the README documents topology, progress and how a fresh window resumes.',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'refresh_readme', 'backup', 'finalize', 'import_data'], description: 'status=report; refresh_readme=regenerate README auto zone; backup=snapshot products; finalize=archive deliverable; import_data=copy raw data into origindata' },
            label: { type: 'string', description: 'backup/finalize: short label for the archive directory' },
            from: { type: 'string', description: 'import_data: source directory (default: workspace root)' },
          },
          required: ['action'],
          additionalProperties: false,
        }),
      },
      async (args) => {
        const a = args as { action: 'status' | 'refresh_readme' | 'backup' | 'finalize' | 'import_data'; label?: string; from?: string }
        const startedAt = Date.now()
        try {
          const l = crystalLayout(settings.workspace)
          if (a.action === 'status') {
            const report = computeHealth()
            const state = await collectWorkspaceState(settings.workspace, {
              dataDir: effectiveDataDir(), name: settings.name, shelxDir: settings.shelxDir, binaries: binariesForState(),
            })
            const payload = {
              message: `Workspace ${settings.workspace}/.crystal — layout ready; ${state.projects.length} project(s). See ${l.readme}.`,
              layout: { ...l },
              data: { dataDir: effectiveDataDir(), name: settings.name },
              health: { ok: report.ok, summary: formatHealthSummary(report) },
              projects: state.projects,
              resume: 'In a fresh window: read the README, call crystal_health, then crystal_menu → project → project_list / task_switch.',
            }
            return await finishTool(session, 'crystal_workspace', args, startedAt, payload)
          }
          if (a.action === 'refresh_readme') {
            await refreshReadme()
            return await finishTool(session, 'crystal_workspace', args, startedAt, { message: `README regenerated: ${l.readme} (auto zone refreshed; free zone preserved).` })
          }
          if (a.action === 'backup' || a.action === 'finalize') {
            const files = gatherProductFiles(makeSessionKctx(session))
            if (!files.length) {
              return await finishTool(session, 'crystal_workspace', args, startedAt, { message: 'No products to archive yet (run prep/solve/refine first, or switch to the task that holds them).' })
            }
            const r = await archiveProducts(settings.workspace, a.action === 'backup' ? 'backup' : 'output', files, a.label)
            await refreshReadme()
            const msg = `${a.action} archived ${r.copied.length} file(s) → ${r.dir}${r.missing.length ? ` (${r.missing.length} missing skipped)` : ''}`
            return await finishTool(session, 'crystal_workspace', args, startedAt, { message: msg, ...r })
          }
          // import_data
          const r = await importOriginData(settings.workspace, a.from)
          if (!r.copied.length) {
            return await finishTool(session, 'crystal_workspace', args, startedAt, { message: `No data files (.ins/.hkl/.res/…) found in ${a.from ?? settings.workspace} — nothing imported.`, ...r })
          }
          // 自愈：把 dataDir 指向 origindata；name 若唯一则一并更新
          const patch: Partial<CrystalConfig> = { dataDir: r.dir }
          if (r.suggestedName) patch.name = r.suggestedName
          await saveConfig(settings.workspace, patch)
          settings.dataDir = r.dir
          if (r.suggestedName) settings.name = r.suggestedName
          await refreshReadme()
          const msg = `Imported ${r.copied.length} file(s) into origindata/: ${r.copied.join(', ')}${r.suggestedName ? `; dataDir→origindata, name=${r.suggestedName}` : ''}. Next: crystal_menu select prep, then solve.`
          return await finishTool(session, 'crystal_workspace', args, startedAt, { message: msg, ...r, effective: { dataDir: effectiveDataDir(), name: settings.name } })
        } catch (e) {
          return await finishTool(session, 'crystal_workspace', args, startedAt, { error: (e as Error).message }, { isError: true })
        }
      },
    )

    // crystal_docs —— 文档三层披露（需求 #3）：wiki=参考手册 / skills=操作手册 / examples=实例。
    server.registerTool(
      'crystal_docs',
      {
        title: 'Crystal documentation reader',
        description:
          'Read the documentation bundled with this server. Three tiers: ' +
          'docs/wiki/ — REFERENCE MANUAL (every tool/option/param/response field and interpretation rule; read 00_index.md first); ' +
          'skills/ — OPERATIONAL PLAYBOOKS for recurring scenarios (environment-setup, new-dataset, resume-session; read skills/00_index.md for the trigger table); ' +
          'examples/ — WORKED CASES on real data. ' +
          'action "list": enumerate all documents. action "read" {path}: return one document\'s text (path relative to the package root, e.g. "skills/environment-setup.md"). ' +
          'Read a playbook whenever its trigger applies instead of guessing at parameters.',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'read'], description: 'list=enumerate all docs; read=return one doc' },
            path: { type: 'string', description: 'read: doc path relative to the package root (e.g. "docs/wiki/00_index.md", "skills/00_index.md")' },
          },
          required: ['action'],
          additionalProperties: false,
        }),
      },
      async (args) => {
        const a = args as { action: 'list' | 'read'; path?: string }
        const startedAt = Date.now()
        const roots = ['docs/wiki', 'skills', 'examples']
        try {
          if (a.action === 'list') {
            const docs: { tier: string; path: string; bytes: number }[] = []
            for (const root of roots) {
              const abs = join(PKG_ROOT, root)
              const walk = (dir: string) => {
                let entries: string[] = []
                try { entries = readdirSync(dir) } catch { return }
                for (const e of entries) {
                  const p = join(dir, e)
                  const st = statSync(p, { throwIfNoEntry: false })
                  if (!st) continue
                  if (st.isDirectory()) walk(p)
                  else if (e.toLowerCase().endsWith('.md')) {
                    docs.push({ tier: root, path: relative(PKG_ROOT, p).replaceAll('\\', '/'), bytes: st.size })
                  }
                }
              }
              walk(abs)
            }
            return await finishTool(session, 'crystal_docs', args, startedAt, {
              message: `${docs.length} documents across tiers: docs/wiki (reference manual) / skills (playbooks) / examples (worked cases).`,
              docs,
              startHere: { manual: 'docs/wiki/00_index.md', skills: 'skills/00_index.md', examples: 'examples/README.md' },
            })
          }
          // read
          const rel = a.path ?? ''
          if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
            return await finishTool(session, 'crystal_docs', args, startedAt, { error: 'read needs a relative "path" inside docs/wiki, skills, or examples (no ..)' }, { isError: true })
          }
          const allowed = roots.some((r) => (rel.replaceAll('\\', '/')).startsWith(`${r}/`))
          if (!allowed) {
            return await finishTool(session, 'crystal_docs', args, startedAt, { error: `path must be inside one of: ${roots.join(', ')}` }, { isError: true })
          }
          const abs = join(PKG_ROOT, rel)
          const st = statSync(abs, { throwIfNoEntry: false })
          if (!st?.isFile()) {
            return await finishTool(session, 'crystal_docs', args, startedAt, { error: `document not found: ${rel} — call action "list" to see available docs` }, { isError: true })
          }
          if (st.size > 512 * 1024) {
            return await finishTool(session, 'crystal_docs', args, startedAt, { error: `document too large (${st.size} bytes)` }, { isError: true })
          }
          return await finishTool(session, 'crystal_docs', args, startedAt, { message: `${rel} (${st.size} bytes)`, path: rel, content: readFileSync(abs, 'utf-8') })
        } catch (e) {
          return await finishTool(session, 'crystal_docs', args, startedAt, { error: (e as Error).message }, { isError: true })
        }
      },
    )

    // crystal_gui —— LLM 配置/唤醒人类 GUI 的入口。server 本体保持无头：
    // 不配置 GUI 时一切照旧；配置后每次工具调用都会自动唤醒独立窗口。
    server.registerTool(
      'crystal_gui',
      {
        title: 'Crystal GUI control',
        description:
          'Control the human-facing GUI window (crystal-mcp-gui) for this server. ' +
          'action "configure" {path}: point at the crystal-mcp-gui package directory, its native executable ' +
          '(crystal-mcp-gui.exe on Windows), or a GUI server.js path; persisted and woken up immediately, ' +
          'then auto-woken on every subsequent tool call. ' +
          'action "status": report GUI config / event-hub / link-file state. ' +
          'action "open": wake the GUI window now (also works before configure if already configured). ' +
          'The GUI is a passive human viewer (3D structure + LLM activity feeds); it never talks back to the solve loop.',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['configure', 'status', 'open'], description: 'configure=set GUI path (needs "path"); status=report state; open=wake the window now' },
            path: { type: 'string', description: 'Path to the crystal-mcp-gui package directory, its native executable, or the GUI server.js file' },
          },
          required: ['action'],
          additionalProperties: false,
        }),
      },
      async (args) => {
        const a = args as { action: 'configure' | 'status' | 'open'; path?: string }
        const startedAt = Date.now()
        try {
          if (a.action === 'configure') {
            if (!a.path) return await finishTool(session, 'crystal_gui', args, startedAt, { error: 'configure needs "path" (crystal-mcp-gui package dir, native exe, or GUI server.js)' }, { isError: true })
            const status = await gui.configureGuiPath(a.path)
            await saveConfig(settings.workspace, { gui: resolve(a.path) })
            return await finishTool(session, 'crystal_gui', args, startedAt, { message: `GUI configured: ${status.entry}; window woken up.`, ...status })
          }
          if (a.action === 'open') {
            const status = await gui.openNow()
            return await finishTool(session, 'crystal_gui', args, startedAt, { message: status.configured ? 'GUI wake-up requested.' : 'GUI not configured yet — call configure {path} first.', ...status })
          }
          return await finishTool(session, 'crystal_gui', args, startedAt, { ...gui.guiStatus() })
        } catch (e) {
          return await finishTool(session, 'crystal_gui', args, startedAt, { error: (e as Error).message }, { isError: true })
        }
      },
    )

    // [debug] crystal_debug —— 可选 debug 模式的运行期入口（默认关；剥离 = 删除本注册块 + src/debug.ts + 其余 [debug] 行）。
    server.registerTool(
      'crystal_debug',
      {
        title: 'Crystal debug mode',
        description:
          'Optional debug mode. While OFF (default) this server adds nothing and records nothing extra. ' +
          'While ON: any tool response that carries a failure (error / success:false / incomplete environment) records a problem entry ' +
          'under <workspace>/.crystal/logs/debug/ AND adds a "debug" field to that response asking you to submit a short assessment. ' +
          'Actions: "status" — current state, problems captured this process, log locations; ' +
          '"enable" {persist?} / "disable" {persist?} — toggle for this session; persist:true also writes config.json {"debug":true/false} so it survives restarts; ' +
          '"note" {body, ref?} — persist YOUR assessment of a problem (what you attempted / failure signal / likely cause / next fix); ' +
          '"report" {limit?} — read back recent problems + assessments (useful when resuming a misbehaving project in a new window).',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'enable', 'disable', 'note', 'report'], description: 'status=state+captured problems; enable/disable=toggle (persist:true also writes config.json); note=persist your assessment; report=read recent problems+notes' },
            body: { type: 'string', description: 'note: your assessment text (what was attempted / failure signal / likely cause / next fix)' },
            ref: { type: 'string', description: 'note: problem id this assessment refers to (e.g. "p3"); defaults to the latest problem' },
            persist: { type: 'boolean', description: 'enable/disable: also persist to config.json' },
            limit: { type: 'integer', description: 'report: max entries (default 20)' },
          },
          required: ['action'],
          additionalProperties: false,
        }),
      },
      async (args) => {
        const a = args as { action: 'status' | 'enable' | 'disable' | 'note' | 'report'; body?: string; ref?: string; persist?: boolean; limit?: number }
        const startedAt = Date.now()
        try {
          if (a.action === 'status') {
            return await finishTool(session, 'crystal_debug', args, startedAt, { message: `Debug mode ${getDebugState().enabled ? 'ON' : 'OFF'}.`, ...debugStatus() })
          }
          if (a.action === 'enable' || a.action === 'disable') {
            const on = a.action === 'enable'
            const st = setDebug(on, 'session')
            settings.debug = st
            let persisted = false
            if (a.persist) { await saveConfig(settings.workspace, { debug: on }); persisted = true }
            await refreshReadme()
            const msg = on
              ? `Debug mode ON (source=${st.source}${persisted ? ', persisted to config.json' : ', this session only — pass persist:true to survive restarts'}). Failing responses will now carry a "debug" field asking for your assessment.`
              : `Debug mode OFF${persisted ? ' (persisted to config.json)' : ''}. No problems are recorded and no "debug" fields are added while off.`
            return await finishTool(session, 'crystal_debug', args, startedAt, { message: msg, ...st, persisted, dir: debugDir() })
          }
          if (a.action === 'note') {
            if (!getDebugState().enabled) {
              return await finishTool(session, 'crystal_debug', args, startedAt, { error: 'debug mode is off — enable it first (crystal_debug {action:"enable"} or crystal_config set debug:true); notes are only recorded while on' }, { isError: true })
            }
            if (!a.body) {
              return await finishTool(session, 'crystal_debug', args, startedAt, { error: 'note needs "body" (your assessment: what was attempted / failure signal / likely cause / next fix)' }, { isError: true })
            }
            const r = await addAssessmentNote(a.body, a.ref)
            return await finishTool(session, 'crystal_debug', args, startedAt, { message: `Assessment recorded${a.ref ? ` (ref ${a.ref})` : ''} → ${r?.file}. It will be visible to later windows via crystal_debug {action:"report"}.`, ...r })
          }
          // report
          const r = await debugReport(Math.max(1, Math.min(200, a.limit ?? 20)))
          const summary = r.entries.filter((e) => e.kind === 'problem').length
          return await finishTool(session, 'crystal_debug', args, startedAt, {
            message: `${r.entries.length} recent debug entr(y|ies) (${summary} problem(s), rest = assessments); dir=${r.dir}`,
            entries: r.entries, files: r.files,
          })
        } catch (e) {
          return await finishTool(session, 'crystal_debug', args, startedAt, { error: (e as Error).message }, { isError: true })
        }
      },
    )

    return server
  }, {
    onerror: (e) => process.stderr.write(`[sxrd-auto-mcp] transport error: ${e.message}\n`),
  })

  // 优雅退出：先杀仍在运行的 SHELX 子进程（孤儿进程会继续写 temp），
  // 再关 GUI 事件桥与 transport。
  process.on('SIGINT', () => { killRunningShelx(); gui.close(); void handle.close().then(() => process.exit(0)) })
  process.on('SIGTERM', () => { killRunningShelx(); gui.close(); void handle.close().then(() => process.exit(0)) })
}

void main().catch((e) => {
  process.stderr.write(`[sxrd-auto-mcp] fatal: ${e.stack ?? e.message}\n`)
  process.exit(1)
})
