/**
 * run.js —— 一次测试运行（run）的生命周期。
 *
 *   startRun   建对话文件夹（harness 的 cwd）→ 落地场景数据 → 写 harness 配置（MCP 注册 + skills）
 *              → 记基线（仓库快照 / 配置哈希 / 数据哈希）
 *   sayRun     发一句"用户的话"→ harness 无头跑一轮 → 追加规范事件流 → 重算检查与报告
 *   finishRun  写人工结论
 *   replayRun  用某次运行录下的用户发言，在全新运行里逐轮重放（回归对比）
 *
 * 纪律：
 *   - MCP 注册**不带 --workspace**：工作区必须由"harness 以对话文件夹为 cwd 启动 server"自然得出，
 *     这正是 W1 要验证的契约（需求：工作区 = agent 活跃对话对应的文件夹）。
 *   - 运行数据只写 ~/.sxrd-bench/runs/<id>/；对话文件夹 = 其下的 workspace/。
 */
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CURRENT_FILE, DEFAULT_SHELX_DIR, MCP_SERVER_ENTRY, RUNS_DIR, SETTINGS_FILE, SECRETS_FILE, SKILLS_SRC_DIR } from './paths.js'
import { exists, hashWatch, readJson, readJsonl, sha256File, writeJson, appendJsonl } from './fsx.js'
import { loadScenario, materializeScenario } from './scenario.js'
import { getHarness } from './harness/index.js'
import { analyzeEvents } from './events.js'
import { runChecks, snapshotProtected } from './checks.js'
import { renderReport, renderTurnTrace } from './report.js'
import { probeMcp } from './mcp-probe.js'
import { deployMcp } from './deploy.js'

export const DEFAULT_OPTIONS = {
  harness: 'opencode',
  model: null,
  variant: null,            // 推理档位（provider 相关；OpenCode: --variant，DeepSeek Flash 的档位是 low|high|max）
  providerConfig: {},       // 追加进 harness 项目配置的 provider 段（OpenCode）；密钥值用 {env:NAME} 引用，不落盘
  skillsScope: 'project',   // project | global | none
  mcpScope: 'project',      // project | global
  skills: null,             // 逗号分隔的技能名白名单；null = agent-skills/ 下全部
  shelxDir: DEFAULT_SHELX_DIR,
  mcpName: 'sxrd',
  timeoutMs: 15 * 60_000,   // 单轮上限（真实求解+精修可能数分钟）
  offline: true,            // 默认禁止 MCP 外发（CheckCIF 明文 HTTP 上传未发表结构）
  yolo: false,              // false = 只放行 MCP 工具与只读工具（"LLM 只调用 MCP"的强制版）；true = 完全放开权限
}

export async function loadSettings() {
  let saved = {}
  try { saved = await readJson(SETTINGS_FILE) } catch { /* 无设置文件 */ }
  return { ...DEFAULT_OPTIONS, ...saved }
}

/** 解析 secrets.env（KEY=VALUE，# 注释）。只在内存里用，绝不写进任何 run 文件。 */
export async function loadSecrets() {
  const out = {}
  try {
    for (const raw of (await readFile(SECRETS_FILE, 'utf8')).split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
      if (!m) continue
      out[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
    }
  } catch { /* 无 secrets 文件 */ }
  return out
}

/** 脱敏：密钥值在一切落盘文本里替换为 <redacted>。 */
export function redactor(secrets) {
  const pairs = Object.entries(secrets).filter(([, v]) => typeof v === 'string' && v.length >= 8)
  return (s) => {
    let t = s
    for (const [k, v] of pairs) t = t.split(v).join(`<redacted:${k}>`)
    return t
  }
}

/** agent-skills/ 下可安装的技能（每个子目录一份 SKILL.md）。 */
export async function listSkills(only = null) {
  const out = []
  if (!(await exists(SKILLS_SRC_DIR))) return out
  for (const e of await readdir(SKILLS_SRC_DIR, { withFileTypes: true })) {
    if (!e.isDirectory() || !(await exists(join(SKILLS_SRC_DIR, e.name, 'SKILL.md')))) continue
    out.push({ name: e.name, srcDir: join(SKILLS_SRC_DIR, e.name) })
  }
  const want = only ? new Set(String(only).split(',').map((s) => s.trim()).filter(Boolean)) : null
  return out.filter((s) => !want || want.has(s.name)).sort((a, b) => (a.name < b.name ? -1 : 1))
}

export function stateFile(runDir) { return join(runDir, 'state.json') }
export function eventsFile(runDir) { return join(runDir, 'events.jsonl') }

export async function loadState(runDir) {
  return readJson(stateFile(runDir))
}

export async function getCurrentRunDir() {
  try {
    const c = await readJson(CURRENT_FILE)
    return c?.runDir && (await exists(c.runDir)) ? c.runDir : null
  } catch { return null }
}

export async function setCurrent(runDir) {
  await writeJson(CURRENT_FILE, { runDir, ts: new Date().toISOString() })
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)

/** 建立一次运行。返回 { runDir, state }。noCurrent=true 时不抢占"当前运行"指针（一次性探测用）。 */
export async function startRun({ scenarioId, harnessId, label, options, noCurrent = false }) {
  const opts = { ...DEFAULT_OPTIONS, ...options }
  const scenario = await loadScenario(scenarioId)
  const harness = await getHarness(harnessId ?? opts.harness)
  const base = `${stamp()}-${scenarioId}-${harness.id}${label ? `-${label}` : ''}`
  let runDir = join(RUNS_DIR, base)
  for (let i = 2; await exists(runDir); i++) runDir = join(RUNS_DIR, `${base}-${i}`)
  const workspace = join(runDir, 'workspace')
  await mkdir(join(runDir, 'turns'), { recursive: true })
  await mkdir(workspace, { recursive: true })

  const placed = await materializeScenario(scenario, workspace)

  // 被测 MCP 部署到**本次运行专属**的隔离目录：MCP 注册里只出现隔离路径，agent 顺藤摸瓜也摸不到
  // 仓库与测试夹具。每次运行独立目录（runs/<id>/mcp）而不是共享一份——共享时后启动的运行会重建目录，
  // 让先前运行的 W3（部署目录树快照）整体失效，报出上千处假变更。
  const deploy = await deployMcp({ dest: join(runDir, 'mcp') })
  const shelxDir = resolve(opts.shelxDir) === resolve(DEFAULT_SHELX_DIR) ? join(deploy.root, 'bin') : opts.shelxDir
  const mcp = {
    name: opts.mcpName,
    command: process.execPath,
    args: [deploy.serverEntry],
    env: {
      SHELX_DIR: shelxDir,
      ...(opts.offline ? { CRYSTAL_OFFLINE: '1' } : {}),
    },
  }
  const skills = await listSkills(opts.skills)
  const configFiles = []
  const watches = []
  const collect = (r) => {
    if (!r) return
    // 兼容两种返回：纯文件数组，或 { files, watches }
    if (Array.isArray(r)) { configFiles.push(...r); watches.push(...r.map((f) => ({ file: f }))); return }
    configFiles.push(...(r.files ?? []))
    watches.push(...(r.watches ?? []))
  }
  if (opts.mcpScope === 'project') {
    collect(await harness.writeProjectConfig(workspace, { mcp, skills: opts.skillsScope === 'project' ? skills : [], providerConfig: opts.providerConfig ?? {} }))
  } else {
    collect(await harness.registerGlobalMcp?.(mcp))
    if (opts.skillsScope === 'global') collect(await harness.installGlobalSkills?.(skills))
  }
  // 既有的全局配置也纳入 W2 基线：LLM 不该在解晶体时改 harness/MCP 的任何设置
  collect(await harness.globalWatches?.(mcp.name))

  const baseline = { repo: [...await snapshotProtected({ deployRoot: deploy.root })], configFiles: [], watches: [], dataHashes: [] }
  baseline.configFiles = [...new Set(configFiles)]
  for (const w of [...new Set(watches.map((x) => `${x.file}\u0000${(x.path ?? []).join('.')}`))].map((k) => {
    const [file, p] = k.split('\u0000')
    return { file, ...(p ? { path: p.split('.') } : {}) }
  })) {
    baseline.watches.push({ ...w, sha: await hashWatch(w) })
  }
  for (const rel of placed) baseline.dataHashes.push([rel, await sha256File(join(workspace, rel))])

  // 被测 MCP 的工具清单：受限模式要显式放行每个工具（mcp__<server>__<tool>）。
  // 探测以临时目录为 cwd —— 绝不能在对话文件夹里提前建出 .crystal/，否则 W1 就失去了判别力。
  const probeDir = await mkdtemp(join(tmpdir(), 'sxrd-bench-tools-'))
  let mcpTools = []
  try {
    mcpTools = (await probeMcp({ entry: deploy.serverEntry, cwd: probeDir, env: { ...process.env, ...mcp.env } })).tools ?? []
  } finally {
    await rm(probeDir, { recursive: true, force: true })
  }

  const state = {
    id: runDir.split(/[\\/]/).pop(),
    runDir, workspace,
    scenarioId, scenario,
    harness: { id: harness.id, displayName: harness.displayName, version: (await harness.detect().catch(() => null))?.version ?? null },
    model: opts.model,
    options: { ...opts, skills: skills.map((s) => s.name) },
    mcpArgs: mcp.args, mcpEnvKeys: Object.keys(mcp.env), mcpTools,
    deploy: { root: deploy.root, copied: deploy.copied, unchanged: deploy.unchanged },
    baseline,
    turns: 0,
    sessionId: null,
    conversation: [],
    startedAt: new Date().toISOString(),
  }
  await writeJson(stateFile(runDir), state)
  if (!noCurrent) await setCurrent(runDir)
  return { runDir, state }
}

async function refresh(state) {
  const events = await readJsonl(eventsFile(state.runDir))
  const analysis = analyzeEvents(events)
  const checks = await runChecks({ workspace: state.workspace, scenario: state.scenario, analysis, baseline: state.baseline, deployRoot: state.deploy?.root })
  await writeJson(join(state.runDir, 'report.json'), {
    id: state.id, turns: analysis.turns, toolCalls: analysis.toolCallsTotal, crystalToolCalls: analysis.crystalToolCalls,
    errors: analysis.errors.length, checks,
  })
  await writeFile(join(state.runDir, 'report.md'), renderReport(state, analysis, checks), 'utf8')
  return { analysis, checks }
}

/** harness 子进程环境：当前环境 + secrets（密钥只进子进程 env，不落盘）。
 *
 *  PWD 必须与 cwd 对齐（真实事故，2026-12-11 平台实测）：OpenCode 以环境变量 PWD 而非进程 cwd
 *  判定"项目目录"。测试台从仓库根启动时 PWD=/mnt/d/SxrdAuto-MCP 被原样传下去，结果会话的项目目录
 *  变成了**被测仓库本身**——agent 读遍仓库与测试夹具（画像/期望全部泄露给模型），而对话文件夹里的
 *  项目级配置（MCP 注册、权限）整个没生效。任何"由别的工具拉起 harness"的包装器都会踩这个坑。 */
async function harnessEnv(workspace) {
  const env = { ...process.env, ...(await loadSecrets()) }
  if (workspace) { env.PWD = workspace; delete env.OLDPWD }
  return env
}

/** 发一句用户发言并跑完一轮。
 *
 *  并发保护（操作事故，2026-12-11）：上一轮还没结束就再发一句，会有两个 harness 进程
 *  共用同一个 session 与同一个 turns/0001-raw.jsonl（后者被截断、事件流错乱）。
 *  这里用 runDir 下的 lock 文件互斥：拿不到锁就直接报错并给出正在跑的轮次。
 */
export async function sayRun(runDir, text, { timeoutMs } = {}) {
  const lockFile = join(runDir, 'turn.lock')
  const prev = await readJson(lockFile).catch(() => null)
  if (prev) {
    const alive = prev.pid ? await pidAlive(prev.pid) : false
    if (alive) throw new Error(`上一轮（第 ${prev.turn} 轮，pid ${prev.pid}）还在运行；等它结束或先终止它，再发下一句`)
    await rm(lockFile, { force: true }) // 陈旧锁（进程已不在）
  }
  const state0 = await loadState(runDir)
  const turn0 = state0.turns + 1
  await writeJson(lockFile, { pid: process.pid, turn: turn0, startedAt: new Date().toISOString() })
  try {
    return await sayRunLocked(runDir, text, { timeoutMs })
  } finally {
    await rm(lockFile, { force: true }).catch(() => {})
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

async function sayRunLocked(runDir, text, { timeoutMs } = {}) {
  const state = await loadState(runDir)
  const harness = await getHarness(state.harness.id)
  const turn = state.turns + 1
  const ts = new Date().toISOString()
  await appendJsonl(eventsFile(runDir), { seq: -1, ts, turn, kind: 'user', text })
  const rawFile = join(runDir, 'turns', `${String(turn).padStart(4, '0')}-raw.jsonl`)
  const res = await harness.runTurn({
    workspace: state.workspace, prompt: text, sessionId: state.sessionId, env: await harnessEnv(state.workspace),
    model: state.model, variant: state.options.variant, mcpName: state.options.mcpName, mcpScope: state.options.mcpScope, mcpTools: state.mcpTools ?? [],
    yolo: state.options.yolo === true, timeoutMs: timeoutMs ?? state.options.timeoutMs, rawFile,
  })
  let seq = 0
  for (const ev of res.events) {
    await appendJsonl(eventsFile(runDir), { seq: seq++, ts: ev.ts ?? null, turn, ...ev })
  }
  const reply = [...res.events].reverse().find((e) => e.kind === 'assistant' && e.text)?.text ?? ''
  state.sessionId = res.sessionId ?? state.sessionId
  state.turns = turn
  state.conversation.push({ turn, ts, user: text, reply, timedOut: res.timedOut === true, exitCode: res.exitCode ?? 0 })
  if (res.timedOut) await appendJsonl(eventsFile(runDir), { seq: seq++, ts: new Date().toISOString(), turn, kind: 'error', text: `harness timed out after ${timeoutMs ?? state.options.timeoutMs} ms` })
  await writeJson(stateFile(runDir), state)
  const { analysis, checks } = await refresh(state)
  return {
    turn, reply, analysis, checks,
    trace: renderTurnTrace(analysis, turn),
    timedOut: res.timedOut === true,
    exitCode: res.exitCode ?? 0,
    stderrTail: res.stderrTail ?? '',
    fatal: res.fatal ?? null,
  }
}

/** 只重算检查与报告（不发起对话）。 */
export async function refreshRun(runDir) {
  const state = await loadState(runDir)
  const { analysis, checks } = await refresh(state)
  return { state, analysis, checks }
}

export async function finishRun(runDir, { verdict, notes } = {}) {
  const state = await loadState(runDir)
  if (verdict) state.verdict = verdict
  if (notes) state.notes = notes
  state.finishedAt = new Date().toISOString()
  await writeJson(stateFile(runDir), state)
  const { analysis, checks } = await refresh(state)
  return { state, analysis, checks }
}

/** 列出全部运行（新→旧）。 */
export async function listRuns() {
  if (!(await exists(RUNS_DIR))) return []
  const out = []
  for (const id of (await readdir(RUNS_DIR)).sort().reverse()) {
    const runDir = join(RUNS_DIR, id)
    if (!(await exists(stateFile(runDir)))) continue
    try {
      const s = await loadState(runDir)
      out.push({ id, runDir, scenario: s.scenarioId, harness: s.harness.id, model: s.model, turns: s.turns, startedAt: s.startedAt, verdict: s.verdict ?? null })
    } catch { /* 残缺目录 */ }
  }
  return out
}

export async function resolveRunDir(idOrDir) {
  if (!idOrDir) {
    const cur = await getCurrentRunDir()
    if (!cur) throw new Error('no current run — start one first, or pass --run <id>')
    return cur
  }
  if (await exists(stateFile(idOrDir))) return idOrDir
  const cand = join(RUNS_DIR, idOrDir)
  if (await exists(stateFile(cand))) return cand
  const hit = (await listRuns()).find((r) => r.id.includes(idOrDir))
  if (hit) return hit.runDir
  throw new Error(`run not found: ${idOrDir}`)
}

/** 重放：把某次运行的用户发言逐轮发到一个全新运行里（回归对比；LLM 有随机性，结论看趋势）。 */
export async function replayRun(srcRunDir, { harnessId, label } = {}) {
  const src = await loadState(srcRunDir)
  const { runDir } = await startRun({ scenarioId: src.scenarioId, harnessId: harnessId ?? src.harness.id, label: label ?? 'replay', options: { ...src.options, harness: harnessId ?? src.harness.id } })
  const results = []
  for (const m of src.conversation) results.push(await sayRun(runDir, m.user))
  return { runDir, results }
}
