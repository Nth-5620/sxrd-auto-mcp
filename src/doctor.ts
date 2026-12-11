/**
 * doctor.ts —— 启动自检（self-check）：bin 依赖完整性 / 工作区可写性 / 数据就位情况，
 * 以及缺件时的「本地发现 → 配置 → 复检」修复引导（写给驱动 MCP 的 LLM）。
 *
 * 设计纪律：
 *   - 纯 stat 级检查（无子进程、无网络），可在每次连接首次调用时同步完成。
 *   - 缺件时才做本地扫描（discoverShelxDirs，有界：候选目录逐一 stat，不递归全盘），
 *     扫描结果作为"本地已有程序"线索回给 LLM——LLM 优先复用本地安装，
 *     其次引导用户下载（SHELX 学术免费但需在其官网接受许可，程序不代下载），
 *     最后经 crystal_config 把 shelxDir 写入 <workspace>/.crystal/config.json 完成修复。
 *   - 全部运行时文本英文（面向 LLM），注释中文（面向维护者）。
 */

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isOfflineMode } from './adapter/checkcif.ts'

/** 版本唯一来源 = package.json。此前硬编码字符串曾与 package.json 漂移（0.3.1 vs 0.4.0），
 *  serverInfo.version 因此不可信；现改为运行时读取，读不到才回退。 */
function readServerVersion(): string {
  try {
    const pkgRoot = findPackageRoot(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf-8')) as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version
  } catch { /* 回退到 unknown：不让版本读取失败拖垮启动 */ }
  return '0.0.0-unknown'
}

export const SERVER_VERSION = readServerVersion()

/** SHELX 套件程序清单：required=核心流程（solve_xt/refine）必需；optional 缺失只降级提示。 */
export interface BinarySpec {
  program: string
  required: boolean
  /** 下载/许可一句话（给 LLM 的引导素材；SHELX 许可不允许本包随附再分发） */
  hint: string
}

export const BINARY_SPECS: BinarySpec[] = [
  { program: 'shelxt', required: true, hint: 'SHELXT structure solution — academic free after registration at https://shelx.uni-goettingen.de/' },
  { program: 'shelxl', required: true, hint: 'SHELXL refinement — academic free after registration at https://shelx.uni-goettingen.de/' },
  { program: 'shelxs', required: false, hint: 'SHELXS direct methods (optional; solve_xs uses it) — same download site' },
  { program: 'shelxd', required: false, hint: 'SHELXD (optional, dual-space/ab initio) — same download site' },
  { program: 'platon', required: false, hint: 'PLATON (optional; local SQUEEZE/CheckCIF utilities) — https://www.platonsoft.nl/' },
]

// ---------- 可执行查找（与 runcore.resolveShelx 的候选顺序保持一致） ----------

function exeNames(program: string): string[] {
  return process.platform === 'win32' ? [`${program}.exe`, program] : [program, `${program}.exe`]
}

/** PATH 目录切分：Windows 用 ';'，POSIX 用 ':'（'C:\\x' 含冒号，不能混用）。 */
function pathDirs(): string[] {
  return (process.env.PATH ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .map((d) => d.trim())
    .filter(Boolean)
}

/** 在单个目录下找某程序，返回命中路径或 null。 */
export function findExeInDir(dir: string, program: string): string | null {
  for (const name of exeNames(program)) {
    const p = join(dir, name)
    try { if (statSync(p).isFile()) return resolve(p) } catch { /* next */ }
  }
  return null
}

/** 单程序查找：shelxDir → SHLEXE 同目录 → PATH（与运行期 resolveShelx 同序，保证自检结论=运行期行为）。 */
export function locateBinary(program: string, shelxDir: string | undefined, pkgBin: string): string | null {
  const candidates: string[] = []
  if (shelxDir) candidates.push(shelxDir)
  candidates.push(pkgBin)
  const envShelxe = process.env.SHLEXE
  if (envShelxe) candidates.push(dirname(envShelxe))
  candidates.push(...pathDirs())
  for (const dir of candidates) {
    const hit = findExeInDir(dir, program)
    if (hit) return hit
  }
  return null
}

export type CheckStatus = 'ok' | 'missing'

export interface BinaryCheck {
  program: string
  required: boolean
  status: CheckStatus
  /** 命中路径（missing 时缺省） */
  path?: string
  /** optional 程序的一句话来源提示（missing 时带出） */
  hint?: string
}

export interface HealthInput {
  workspace: string
  /** 生效的数据目录（已按 config/CLI 解析后的值） */
  dataDir: string
  name: string
  /** 生效的 SHELX 目录（config/CLI/env 解析后的值；可为空=未配置） */
  shelxDir?: string
  /** 本包根目录（dist/.. 或 src/..），用于默认 bin/ 查找与"勿把项目产物写进包目录"守卫 */
  pkgRoot: string
}

export interface HealthReport {
  ok: boolean
  version: string
  workspace: {
    path: string
    writable: boolean
    layoutReady: boolean
    /** 工作区疑似 crystal-mcp 包目录本身——项目产物会污染安装目录，须提示改 --workspace */
    isPackageDir: boolean
    dataDir: string
    name: string
    dataFiles: { ins: boolean; hkl: boolean; res: boolean }
  }
  binaries: BinaryCheck[]
  configPath: string
  /** 离线模式（CRYSTAL_OFFLINE=1）：在线 CheckCIF 被禁用，结构数据不会被上传 */
  offline: boolean
  warnings: string[]
  /** 仅 !ok 时非空：写给 LLM 的分步修复引导 */
  guidance: string[]
}

/** 包根目录推断：dist/server.js → dist/..；src/server.ts（--experimental-strip-types）→ src/..。 */
export function findPackageRoot(fromFile: string): string {
  const dir = dirname(fromFile)
  const base = dir.split(/[\\/]/).pop() ?? ''
  return base === 'dist' || base === 'src' ? dirname(dir) : dir
}

// ---------- 工作区检查 ----------

function dirWritableSync(dir: string): boolean {
  try {
    const probe = join(dir, `.write-probe-${process.pid}-${Date.now()}`)
    writeFileSync(probe, '')
    try { unlinkSync(probe) } catch { /* ignore */ }
    return true
  } catch { return false }
}

/** 本包 package.json 的 name 标识（改名后此处必须同步，否则"工作区误指安装目录"守卫会静默失效）。
 *  同时保留历史包名，兼容用户从 crystal-mcp 升级上来、旧目录仍被当作 workspace 的场景。 */
const PACKAGE_NAMES = ['@sxrd-auto/mcp', '@crystal-agent/crystal-mcp']

/** 疑似包目录守卫：workspace 下有本包特征文件（package.json name 命中 / src/server.ts）。
 * 用途：拦截"项目日志/缓存写进 MCP 本体文件夹"（用户硬性要求）。 */
export function looksLikePackageDir(ws: string): boolean {
  try {
    const pkgJson = join(ws, 'package.json')
    if (existsSync(pkgJson)) {
      const text = statSync(pkgJson).isFile() ? readFileSync(pkgJson, 'utf-8') : ''
      if (PACKAGE_NAMES.some((n) => text.includes(n))) return true
    }
  } catch { /* ignore */ }
  return existsSync(join(ws, 'src', 'server.ts')) && existsSync(join(ws, 'dist', 'server.js'))
}

// ---------- 自检主入口（同步、纯 stat） ----------

export function runHealthCheck(input: HealthInput): HealthReport {
  const pkgBin = join(input.pkgRoot, 'bin')
  const warnings: string[] = []
  const binaries = BINARY_SPECS.map((spec) => {
    const path = locateBinary(spec.program, input.shelxDir, pkgBin)
    return path
      ? { program: spec.program, required: spec.required, status: 'ok' as const, path }
      : { program: spec.program, required: spec.required, status: 'missing' as const, hint: spec.hint }
  })
  const missingRequired = binaries.filter((b) => b.required && b.status === 'missing')
  const missingOptional = binaries.filter((b) => !b.required && b.status === 'missing')
  if (missingOptional.length) warnings.push(`optional programs not found: ${missingOptional.map((b) => b.program).join(', ')} (only some solve paths / local PLATON utilities are limited)`)
  // 离线模式在自检里披露：agent 在第一次调用时就知道 CheckCIF 不可用，而不是尝试后才得知
  const offline = isOfflineMode()
  if (offline) warnings.push('offline mode (CRYSTAL_OFFLINE=1): online CheckCIF is disabled and no structure data is ever uploaded — validate locally with the structure analysis options instead')

  let writable = false
  try { writable = statSync(input.workspace).isDirectory() } catch { /* not created yet */ }
  const layoutReady = existsSync(join(input.workspace, '.crystal'))
  const isPackageDir = looksLikePackageDir(input.workspace)
  if (isPackageDir) warnings.push(`workspace "${input.workspace}" looks like the crystal-mcp package directory itself — project artifacts (logs/cache/products) would pollute the installation; launch with --workspace pointing at YOUR project folder`)
  if (input.dataDir === input.pkgRoot) warnings.push(`data dir resolves to the package directory — place data in your project workspace or set --data`)

  const dataFiles = {
    ins: existsSync(join(input.dataDir, `${input.name}.ins`)),
    hkl: existsSync(join(input.dataDir, `${input.name}.hkl`)),
    res: existsSync(join(input.dataDir, `${input.name}.res`)),
  }

  const report: HealthReport = {
    ok: missingRequired.length === 0,
    version: SERVER_VERSION,
    workspace: {
      path: resolve(input.workspace),
      writable,
      layoutReady,
      isPackageDir,
      dataDir: resolve(input.dataDir),
      name: input.name,
      dataFiles,
    },
    binaries,
    configPath: join(input.workspace, '.crystal', 'config.json'),
    offline,
    warnings,
    guidance: [],
  }
  if (!report.ok) report.guidance = buildGuidance(report, { workspace: input.workspace, pkgBin, shelxDir: input.shelxDir })
  return report
}

// ---------- 缺件时的本地发现（有界扫描） ----------

export interface DiscoveredDir { dir: string; found: string[] }

/** 候选扫描根：环境变量、包 bin、工作区 bin、常见 OLEX2/SHELX 安装点、各盘符常见目录、
 *  用户 Downloads/Desktop（用户常把下载的 exe 放这）。每一项都是单层 stat/readdir，不递归。 */
function candidateRoots(workspace: string): string[] {
  const roots: string[] = []
  const push = (d?: string | null) => { if (d && isAbsolute(d)) roots.push(d) }
  push(process.env.SHELX_DIR)
  const shelxe = process.env.SHLEXE
  if (shelxe) push(dirname(shelxe))
  roots.push(workspace, join(workspace, 'bin'))
  const home = process.env.USERPROFILE ?? process.env.HOME
  if (home) {
    for (const sub of ['Downloads', 'Desktop', 'Documents']) roots.push(join(home, sub))
    for (const sub of ['OLEX2', 'olex2']) roots.push(join(home, sub), join(home, sub, 'olex2'))
  }
  if (process.platform === 'win32') {
    for (let c = 67; c <= 90; c++) { // C..Z
      const drive = `${String.fromCharCode(c)}:\\`
      try { if (statSync(drive).isDirectory()) {
        for (const sub of ['OLEX2\\olex2', 'olex2', 'shelx', 'SHELX', 'Program Files\\OLEX2', 'Program Files (x86)\\OLEX2']) roots.push(join(drive, sub))
      } } catch { /* 盘不存在 */ }
    }
  } else {
    for (const sub of ['/usr/local/bin', '/opt/shelx', '/opt/olex2/olex2', join(home ?? '', '.local/bin')]) roots.push(sub)
  }
  return [...new Set(roots)]
}

/** 扫描候选目录，返回含 ≥1 个 SHELX/PLATON 可执行文件的目录及命中名。仅缺件时调用。 */
export function discoverShelxDirs(workspace: string): DiscoveredDir[] {
  const names = BINARY_SPECS.map((s) => s.program)
  const out: DiscoveredDir[] = []
  for (const root of candidateRoots(workspace)) {
    let entries: string[]
    try { entries = readdirSync(root) } catch { continue }
    const lower = new Set(entries.map((e) => e.toLowerCase()))
    const found = names.filter((n) => lower.has(`${n}.exe`) || lower.has(n))
    if (found.length) out.push({ dir: resolve(root), found })
  }
  return out
}

// ---------- 修复引导（写给 LLM 的分步指示） ----------

export function buildGuidance(
  report: HealthReport,
  scan: { workspace: string; pkgBin: string; shelxDir?: string },
  discovered?: DiscoveredDir[],
): string[] {
  const missingReq = report.binaries.filter((b) => b.required && b.status === 'missing').map((b) => b.program)
  const steps: string[] = []
  steps.push(`Required SHELX programs missing: ${missingReq.join(', ')}. crystal-mcp cannot ship them (their licenses forbid redistribution). Fix with the following steps, then re-check by calling the "crystal_health" tool.`)
  const found = discovered ?? discoverShelxDirs(scan.workspace)
  if (found.length) {
    const lines = found.slice(0, 8).map((d) => `  - ${d.dir} → ${d.found.join(', ')}`)
    steps.push(`STEP 1 (preferred — reuse a local installation). These existing directories already contain matching executables:\n${lines.join('\n')}\nThen call "crystal_config" with {"action":"set","shelxDir":"<that directory>"} — the value is persisted to ${report.configPath} and takes effect immediately.`)
  } else {
    steps.push(`STEP 1: search the machine for existing SHELX binaries (they often ship inside an OLEX2 installation, e.g. <olex2>/olex2/, or were downloaded separately). Typical names: shelxt.exe / shelxl.exe / shelxs.exe. If you have shell access, look in common install roots (OLEX2 dirs, Downloads); otherwise ask the user where SHELX is installed.`)
  }
  steps.push(`STEP 2 (no local copy exists): ask the user to download SHELX (academic free, registration required) from https://shelx.uni-goettingen.de/ and place shelxt/shelxl (optionally shelxs/shelxd) either into this package's bin/ (${scan.pkgBin}) or into any directory you can point the config at. Do NOT fetch binaries from unofficial mirrors.`)
  steps.push(`STEP 3: persist the directory via "crystal_config" {"action":"set","shelxDir":"<dir with the executables>"} — this writes ${report.configPath} so every new session/connection reuses it (CLI --shelx-dir still overrides it when explicitly passed at launch).`)
  steps.push(`STEP 4: call "crystal_health" again to confirm status=ok before running solve/refine. Full playbook: skills/environment-setup.md (read it with the "crystal_docs" tool).`)
  return steps
}

// ---------- 紧凑摘要（首调用注入用） ----------

/** 多行紧凑文本摘要（放 startup 字段的 summary；完整结构化报告经 crystal_health 获取）。 */
export function formatHealthSummary(report: HealthReport): string {
  const bins = report.binaries.map((b) => `${b.program}:${b.status === 'ok' ? 'ok' : 'MISSING'}`).join(' ')
  const d = report.workspace.dataFiles
  const data = `ins=${d.ins ? 'y' : 'n'} hkl=${d.hkl ? 'y' : 'n'} res=${d.res ? 'y' : 'n'}`
  const lines = [
    `[startup self-check v${report.version}] ${report.ok ? 'READY' : 'INCOMPLETE'}`,
    `workspace=${report.workspace.path} (layout=${report.workspace.layoutReady ? 'ready' : 'missing'}, writable=${report.workspace.writable})`,
    `data dir=${report.workspace.dataDir} name=${report.workspace.name} (${data})`,
    `binaries: ${bins}`,
  ]
  for (const w of report.warnings) lines.push(`warning: ${w}`)
  if (!report.ok) {
    lines.push(`action needed: follow the "guidance" steps in this payload; re-check with the crystal_health tool.`)
  }
  return lines.join('\n')
}
