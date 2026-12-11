/**
 * workspace.ts —— 「agent 划定的项目文件夹」内的 crystal-mcp 专属工作区（<workspace>/.crystal/）。
 *
 * 职责（对应三项改进里的 #2 工作区管理）：
 *   - 布局：origindata / cache / output / backup / logs / projects(/tasks) + README + config.json；
 *   - README.md「程序 + LLM 结合维护」：自动区（拓扑/环境/数据/项目进度，程序每次刷新）+
 *     自由区（LLM/人类手写，重新生成时原样保留）——双区用 HTML 注释标记切分；
 *   - config.json：运行期可改配置的持久化（shelxDir/dataDir/name/gui），LLM 经 crystal_config 修改；
 *   - 会话日志：每次工具调用追加 JSONL（logs/<日期>/session-<连接>.jsonl），供"新开窗口续跑"；
 *   - origindata 导入与产物归档（backup/ output/）。
 *
 * 纪律：本模块所有写入都发生在 <workspace>/.crystal/ 内——项目产生的日志/缓存一律跟
 * agent 划定的工作区走，绝不落进 MCP 包本体目录（doctor.looksLikePackageDir 负责守卫提示）。
 */

import { appendFile, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SERVER_VERSION } from './doctor.ts'
import { loadIndex } from './olex2/projectStore.ts'
import type { ProjectIndex } from './olex2/project.ts'

// ---------------------------------------------------------------------------
// 布局
// ---------------------------------------------------------------------------

export interface CrystalLayout {
  /** <workspace>/.crystal */
  root: string
  readme: string
  config: string
  origindata: string
  cache: string
  output: string
  backup: string
  logs: string
  projects: string
}

export function crystalLayout(workspace: string): CrystalLayout {
  const root = join(workspace, '.crystal')
  return {
    root,
    readme: join(root, 'README.md'),
    config: join(root, 'config.json'),
    origindata: join(root, 'origindata'),
    cache: join(root, 'cache'),
    output: join(root, 'output'),
    backup: join(root, 'backup'),
    logs: join(root, 'logs'),
    projects: join(root, 'projects'),
  }
}

/** 确保布局目录全部就位（幂等）。返回布局。 */
export async function ensureLayout(workspace: string): Promise<CrystalLayout> {
  const l = crystalLayout(workspace)
  await mkdir(l.root, { recursive: true })
  await Promise.all(
    [l.origindata, l.cache, l.output, l.backup, l.logs, l.projects].map((d) => mkdir(d, { recursive: true })),
  )
  return l
}

// ---------------------------------------------------------------------------
// config.json（运行期可改配置的持久化）
// ---------------------------------------------------------------------------

export interface CrystalConfig {
  version: string
  /** SHELX/PLATON 可执行目录（crystal_health 报缺件后由 LLM 经 crystal_config 写入） */
  shelxDir?: string
  /** 原始数据目录（默认 <workspace>；常指向 origindata） */
  dataDir?: string
  /** 数据基名（<name>.ins/.hkl） */
  name?: string
  /** crystal-mcp-gui 路径（与 .crystal/gui.json 同步维护） */
  gui?: string
  /** [debug] debug 模式开关（默认关；优先级 CLI > 本字段 > CRYSTAL_DEBUG env） */
  debug?: boolean
  updatedAt?: string
}

/** 读取 config.json（缺文件/损坏 → 空配置）。 */
export async function loadConfig(workspace: string): Promise<CrystalConfig> {
  const p = crystalLayout(workspace).config
  try {
    const raw = JSON.parse(await readFile(p, 'utf-8')) as CrystalConfig
    return raw && typeof raw === 'object' ? raw : { version: SERVER_VERSION }
  } catch { return { version: SERVER_VERSION } }
}

/** 合并写入 config.json（patch 覆盖同名键；undefined 不清除——用空串显式清除）。 */
export async function saveConfig(workspace: string, patch: Partial<CrystalConfig>): Promise<CrystalConfig> {
  const l = crystalLayout(workspace)
  const cur = await loadConfig(workspace)
  const next: CrystalConfig = { ...cur, ...patch, version: SERVER_VERSION, updatedAt: new Date().toISOString() }
  for (const k of ['shelxDir', 'dataDir', 'name', 'gui'] as const) {
    if (next[k] === undefined) delete next[k]
  }
  await mkdir(l.root, { recursive: true })
  await writeFile(l.config, JSON.stringify(next, null, 2) + '\n', 'utf-8')
  return next
}

// ---------------------------------------------------------------------------
// 会话日志（新开窗口续跑的一手材料）
// ---------------------------------------------------------------------------

export interface SessionLogEntry {
  ts: number
  tool: string
  action?: string
  option?: string
  ok: boolean
  ms: number
  error?: string
  /** 入参快照（截断，避免日志膨胀） */
  args?: string
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const ARG_SNIPPET_MAX = 2048

/** 追加一条工具调用日志：logs/<YYYY-MM-DD>/session-<connId>.jsonl。失败只落 stderr，绝不影响工具返回。 */
export async function appendSessionLog(workspace: string, connId: string, entry: SessionLogEntry): Promise<void> {
  try {
    const l = crystalLayout(workspace)
    const dir = join(l.logs, ymd(new Date(entry.ts)))
    await mkdir(dir, { recursive: true })
    const rec = { ...entry }
    if (rec.args && rec.args.length > ARG_SNIPPET_MAX) rec.args = rec.args.slice(0, ARG_SNIPPET_MAX) + '…(truncated)'
    await appendFile(join(dir, `session-${connId}.jsonl`), JSON.stringify(rec) + '\n', 'utf-8')
  } catch (e) {
    process.stderr.write(`[crystal-mcp][workspace] session log write failed: ${(e as Error).message}\n`)
  }
}

// ---------------------------------------------------------------------------
// README.md：自动区（程序维护）+ 自由区（LLM/人类维护）
// ---------------------------------------------------------------------------

// ⚠️ 冻结格式：这两个标记串会被写进 **用户工作区的持久化文件**（<workspace>/.crystal/README.md）。
// 产品从 crystal-mcp 更名为 sxrd-auto-mcp 时，此处**故意不改**——已经存在的工作区用的是旧标记，
// 一旦改串，regenerateReadme 找不到边界，会整篇重写、把用户手写的自由区一起抹掉。
// 若将来确需改名：必须先写迁移逻辑（读旧标记 → 改写为新标记 → 保留自由区），而不是直接换常量。
// 同时也别在 E2E 里断言这个串以外的拼写（scripts/e2e-mcp-client.mjs 仅校验前缀存在性）。
export const README_AUTO_BEGIN = '<!-- crystal-mcp:auto:begin（自动区：程序维护，勿手改） -->'
export const README_AUTO_END = '<!-- crystal-mcp:auto:end（自动区结束；以下为自由区，重新生成时原样保留） -->'

/** README 顶部标题/引言（固定 head，首次生成时写入；刷新时保留旧 head 不再重复）。 */
export function renderReadmeHeader(): string {
  return [
    '# crystal-mcp 项目工作区（.crystal）',
    '',
    '> 本目录是 crystal-mcp（AI 解单晶 MCP server）在**当前项目**里的专属工作区：',
    '> 项目产生的日志/缓存/产物全部在这里，与 MCP 本体安装目录无关。',
    '> 「自动区」（标记内）由程序刷新；标记以下是**自由区**，LLM/人类可自由追加（刷新时保留）。',
    '',
  ].join('\n')
}

/** 自动区内容（拓扑/环境/进度/续跑指引/维护约定；不含标题 head 与标记，标记由 regenerateReadme 管理）。 */
export function renderReadmeAutoZone(s: WorkspaceState): string {
  const lines: string[] = []
  lines.push('## 1. 工作区拓扑')
  lines.push('')
  lines.push('```')
  lines.push(`${s.workspace}/`)
  lines.push('├── <你的项目文件>                     # agent 的项目内容（MCP 不触碰）')
  lines.push('└── .crystal/                          # crystal-mcp 工作区（本目录）')
  lines.push('    ├── README.md                      # 本文件：拓扑 + 进度 + 续跑指引')
  lines.push('    ├── config.json                    # 运行期配置（shelxDir/dataDir/name；crystal_config 修改）')
  lines.push('    ├── origindata/                    # 原始数据 (.ins/.hkl/.res…) 的规范存放处')
  lines.push('    ├── cache/                         # SHELX 运行临时区（cache/conn-*/tmp+out，每连接隔离）')
  lines.push('    ├── output/                        # 最终交付产物（crystal_workspace finalize 归档）')
  lines.push('    ├── backup/                        # 阶段快照（crystal_workspace backup 归档）')
  lines.push('    ├── logs/                          # 会话日志 logs/<日期>/session-<连接>.jsonl（debug 模式的排查日志在 logs/debug/，仅开启时产生）')
  lines.push('    └── projects/                      # 任务级隔离：index.json + <项目>/<任务>/{账本,notes,ops,产物}')
  lines.push('```')
  lines.push('')
  lines.push('## 2. 环境（最近一次自检）')
  lines.push('')
  lines.push(`- server: crystal-mcp v${s.version}`)
  lines.push(`- 数据: dir=${s.dataDir}  name=${s.name}`)
  lines.push(`- SHELX 目录: ${s.shelxDir ?? '(未配置 — 见 crystal_health)'}`)
  lines.push(`- 程序: ${s.binaries.map((b) => `${b.program}=${b.status}${b.path ? ` (${b.path})` : ''}`).join('  ')}`)
  lines.push('')
  lines.push('## 3. 项目进度')
  lines.push('')
  if (s.projects.length === 0) {
    lines.push('- （暂无项目 — 在 crystal_menu 里 select project → project_new 创建；之后此处自动更新）')
  } else {
    for (const p of s.projects) {
      lines.push(`### ${p.name} (${p.id})`)
      for (const t of p.tasks) {
        const met: string[] = []
        if (t.r1 != null) met.push(`R1=${t.r1}`)
        if (t.wR2 != null) met.push(`wR2=${t.wR2}`)
        if (t.sg) met.push(`sg=${t.sg}`)
        met.push(`status=${t.status}`)
        if (t.hasNotes) met.push('notes✓')
        lines.push(`- ${t.id}: ${met.join(', ')}`)
      }
      if (p.tasks.length === 0) lines.push('- （无任务）')
    }
  }
  lines.push('')
  lines.push('## 4. 如何继续（新窗口 / 新会话）')
  lines.push('')
  lines.push('1. 读本 README（自动区=事实状态；自由区=历史经验）。')
  lines.push('2. 调 `crystal_health` 复检环境（缺件按其 guidance 修）。')
  lines.push('3. 调 `crystal_menu` `select project` → `project_list` 看任务；`task_switch` 切到要续的任务。')
  lines.push('4. 需要细节时看 `logs/` 最新 JSONL（上次每一步调了什么）与任务目录内 `notes.md` / `ops.jsonl`。')
  lines.push('5. 不确定操作方法 → 用 `crystal_docs` 读 skills/（操作手册）与 docs/wiki/（参考手册）。')
  lines.push('')
  lines.push('## 5. 维护约定（LLM 请遵守）')
  lines.push('')
  lines.push('- 一个晶体的解算 = 一个任务：先 `project_new` 再干活，产物/账本/笔记自动隔离到任务目录。')
  lines.push('- 任务收尾调 `task_finish`（写 notes、记状态）；server 会自动把 README 进度与 output/ 归档刷新。')
  lines.push('- 关键里程碑：`crystal_workspace backup {label}` 存快照；最终交付：`crystal_workspace finalize {label}`。')
  lines.push('- 原始数据放 `origindata/`（`crystal_workspace import_data` 可代拷并把 dataDir 指过去）。')
  lines.push('- 自由区写给人看的过程记录/结论（追加即可，不要改自动区）。')
  lines.push('')
  return lines.join('\n')
}

export interface WorkspaceState {
  workspace: string
  version: string
  dataDir: string
  name: string
  shelxDir?: string
  binaries: { program: string; status: string; path?: string }[]
  projects: { id: string; name: string; tasks: { id: string; status: string; r1?: number; wR2?: number; sg?: string; hasNotes: boolean }[] }[]
  updatedAt: number
}

/** 从项目索引收集进度（loadIndex 缺文件=空索引，天然兼容新工作区）。 */
export function progressFromIndex(index: ProjectIndex): WorkspaceState['projects'] {
  return index.projects.map((p) => ({
    id: p.id,
    name: p.name,
    tasks: p.taskIds
      .map((id) => index.tasks.find((t) => t.id === id))
      .filter((t): t is NonNullable<typeof t> => !!t)
      .map((t) => ({
        id: t.id,
        status: t.status,
        r1: t.lastResult?.r1,
        wR2: t.lastResult?.wR2,
        sg: t.lastResult?.spaceGroupHM ?? t.lastResult?.spaceGroup,
        hasNotes: !!t.notes,
      })),
  }))
}

/** 组装 WorkspaceState（server 与测试共用）。 */
export async function collectWorkspaceState(
  workspace: string,
  opts: { dataDir: string; name: string; shelxDir?: string; binaries: { program: string; status: string; path?: string }[] },
): Promise<WorkspaceState> {
  const index = await loadIndex(workspace)
  return {
    workspace,
    version: SERVER_VERSION,
    dataDir: opts.dataDir,
    name: opts.name,
    shelxDir: opts.shelxDir,
    binaries: opts.binaries,
    projects: progressFromIndex(index),
    updatedAt: Date.now(),
  }
}

/**
 * 重新生成 README：head（标题/引言，首次写入）+ 自动区（替换）+ 自由区（保留）。
 * 返回写入的完整文本。
 */
export async function regenerateReadme(workspace: string, state: WorkspaceState): Promise<string> {
  const l = crystalLayout(workspace)
  let old = ''
  try { old = await readFile(l.readme, 'utf-8') } catch { /* 首次 */ }
  let head = renderReadmeHeader()
  let tail = ''
  const b = old.indexOf(README_AUTO_BEGIN)
  const e = old.indexOf(README_AUTO_END)
  if (b >= 0 && e > b) {
    head = old.slice(0, b)          // 保留既有 head（标题/引言），避免重复累积
    tail = old.slice(e + README_AUTO_END.length)
  } else {
    tail = [
      '<!-- 自由区：LLM/人类在这里追加过程记录、结论、给下一个窗口的留言。 -->',
      '',
    ].join('\n')
  }
  const text = `${head}${README_AUTO_BEGIN}\n${renderReadmeAutoZone(state)}${README_AUTO_END}\n${tail}`
  await mkdir(l.root, { recursive: true })
  await writeFile(l.readme, text, 'utf-8')
  return text
}

// ---------------------------------------------------------------------------
// origindata 导入
// ---------------------------------------------------------------------------

/** 视作原始数据/工作侧车的扩展名（顶层单层拷贝，不递归）。 */
const ORIGIN_EXTS = ['.ins', '.hkl', '.hklf', '.res', '.xld', '.cif', '.fcf', '.pcr', '.sum', '.mat']

export interface OriginImportResult {
  dir: string
  copied: string[]
  skipped: string[]
  /** 发现的唯一 .ins 基名（帮助 LLM 确认 name） */
  suggestedName?: string
}

/** 把 fromDir（默认 workspace 根）下的数据文件拷进 origindata/（不删源文件）。 */
export async function importOriginData(workspace: string, fromDir?: string): Promise<OriginImportResult> {
  const l = crystalLayout(workspace)
  const src = fromDir ?? workspace
  await mkdir(l.origindata, { recursive: true })
  let entries: string[] = []
  try { entries = await readdir(src) } catch { /* 目录不存在 */ }
  const copied: string[] = []
  const skipped: string[] = []
  for (const f of entries) {
    if (f.startsWith('.')) continue
    if (!ORIGIN_EXTS.some((e) => f.toLowerCase().endsWith(e))) continue
    try {
      await copyFile(join(src, f), join(l.origindata, f))
      copied.push(f)
    } catch { skipped.push(f) }
  }
  const insBases = new Set(copied.filter((f) => f.toLowerCase().endsWith('.ins')).map((f) => f.slice(0, -4)))
  return { dir: l.origindata, copied, skipped, suggestedName: insBases.size === 1 ? [...insBases][0] : undefined }
}

// ---------------------------------------------------------------------------
// 归档：backup/（阶段快照）与 output/（最终交付）
// ---------------------------------------------------------------------------

export interface ArchiveResult {
  kind: 'backup' | 'output'
  dir: string
  copied: string[]
  missing: string[]
}

/** 把一组文件归档到 backup/<label>-<ts>/ 或 output/<label>-<ts>/。文件不存在则记入 missing。 */
export async function archiveProducts(
  workspace: string,
  kind: 'backup' | 'output',
  files: string[],
  label?: string,
): Promise<ArchiveResult> {
  const l = crystalLayout(workspace)
  const base = kind === 'backup' ? l.backup : l.output
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const dir = join(base, `${label ? label.replace(/[^\w.-]+/g, '_') : kind}-${ts}`)
  await mkdir(dir, { recursive: true })
  const copied: string[] = []
  const missing: string[] = []
  for (const f of files) {
    if (!existsSync(f)) { missing.push(f); continue }
    const dst = join(dir, f.split(/[\\/]/).pop() ?? f)
    try { await copyFile(f, dst); copied.push(dst) } catch { missing.push(f) }
  }
  return { kind, dir, copied, missing }
}
