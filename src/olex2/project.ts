/**
 * project.ts —— 项目/任务两级目录隔离的数据模型 + 索引 + 路径规则（纯逻辑，零 IO，可单测）。
 *
 * 动机（docs/47）：解单晶插件之前**没有任务级项目管理**——`Kctx.name` 恒为常量 'crystal' 且
 * 只是文件名基名，所有任务跑在唯一 `cwd/.crystal/tmp` + `cwd` 平面目录；唯一"历史"是内存态
 * oplog（不落盘、不跨会话）。本模块（docs/47 存储层抽象）定义「项目→多任务」结构、任务目录
 * 路径规则、以及经验笔记检索，让不同解单晶任务的日志/标注账本/关键信息/产物**彼此隔离、可索引**，
 * 并可回看过去经验。
 *
 * 三级决策（用户选定）：
 *   1. 任务级目录隔离（每任务一个独立目录，默认以数据基名为任务名）。
 *   2. 项目→多任务两级（一个项目管理同一晶体的多次解尝试）。
 *   3. 完工写 markdown 经验笔记（摘要 + 结果 + 坑点，可跨任务检索）。
 *
 * 职责边界：本模块**不含磁盘 IO**（读/写 index/ledger/ops/notes 由 `projectStore.ts` 负责），
 * 只定义数据模型 + 纯函数（findOrCreate/list/getPastNotes/path），便于单元测试与跨复用。
 */

// ---------------------------------------------------------------------------
// 数据模型
// ---------------------------------------------------------------------------

export type TasStatus = 'queued' | 'running' | 'converged' | 'failed' | 'abandoned'

/** 项目元数据：一个项目管理同一晶体的多次解尝试。 */
export interface ProjectMeta {
  /** 项目 id（稳定，如 slug 化晶体名 + 短哈希；不含路径分隔符） */
  id: string
  /** 项目显示名（晶体名，如 "HNO3_auto" / "Cu-BTB"） */
  name: string
  /** 目标晶体（可选长名/备注） */
  crystal?: string
  createdAt: number
  /** 属于该项目的任务 id 列表 */
  taskIds: string[]
}

/** 关键结果快照（来自 .lst/.res，供索引卡片/经验笔记用）。 */
export interface TaskResultSnapshot {
  r1?: number
  wR2?: number
  goof?: number
  atomCount?: number
  spaceGroup?: string
}

/** 任务元数据：一次解单晶尝试，落在独立目录内的所有文件以该任务为作用域。 */
export interface TaskMeta {
  /** 任务 id（默认 = 数据基名，如 "HNO3_auto"；不含路径分隔符） */
  id: string
  /** 所属项目 id */
  projectId: string
  /** 该任务的原始数据目录（.ins/.hkl/.res 所在） */
  dataDir: string
  createdAt: number
  status: TasStatus
  /** 最近一次精修/求解结果快照（供索引/经验笔记） */
  lastResult?: TaskResultSnapshot
  /** 关键信息索引（空间群、分子式、晶胞参数、溶剂化等，供回看/检索） */
  keyInfo: Record<string, string>
  /** 任务目录内各文件名（相对路径，隔离在本任务目录内） */
  ledgerFile: string
  logFile: string
  notesFile: string
  stateFile: string
  /** 选填：完工经验笔记正文（markdown），也持久化到 notesFile */
  notes?: string
}

/** 整个项目的索引（含项目与任务两个维度），读写于 <rootDataDir>/.crystal/projects/index.json。 */
export interface ProjectIndex {
  projects: ProjectMeta[]
  tasks: TaskMeta[]
}

/** 经验笔记检索过滤条件。 */
export interface NotesFilter {
  /** 按晶体名（项目名，子串匹配，忽略大小写） */
  crystal?: string
  /** 按任务状态 */
  status?: TasStatus
  /** 按关键信息键值（如 'sg' == 'Im-3'） */
  keyInfo?: Record<string, string>
}

// ---------------------------------------------------------------------------
// 路径规则（决定任务目录隔离）
// ---------------------------------------------------------------------------

/** 项目/任务工作区根目录：<rootDataDir>/.crystal/projects/ */
export function projectsRoot(rootDataDir: string): string {
  return `${rootDataDir}/.crystal/projects`
}

/** 单个任务的目录：<rootDataDir>/.crystal/projects/<projectId>/<taskId>/ */
export function taskDir(rootDataDir: string, projectId: string, taskId: string): string {
  return `${projectsRoot(rootDataDir)}/${projectId}/${taskId}`
}

/** 任务内各文件名（默认相对路径，隔离在本任务目录内）。 */
export function defaultLedgerFile(): string { return 'annotation-ledger.json' }
export function defaultLogFile(): string { return 'ops.jsonl' }
export function defaultNotesFile(): string { return 'notes.md' }
export function defaultStateFile(): string { return 'state.json' }

// ---------------------------------------------------------------------------
// 纯函数：查找/创建/列出/检索
// ---------------------------------------------------------------------------

/** 把任意名字 slug 化为安全的 id（仅保留字母数字-_，避免路径分隔/非 ASCII 问题）。 */
export function slugId(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[_]+|[_]+$/g, '') || 'task'
}

/** 查找项目；不存在返回 null。按 id 或 name（晶体名）匹配。 */
export function findProject(index: ProjectIndex, projectId: string): ProjectMeta | null {
  return index.projects.find((p) => p.id === projectId || p.name === projectId) ?? null
}

/** 查找任务；不存在返回 null。按 id 匹配（同一项目下）。 */
export function findTask(index: ProjectIndex, taskId: string): TaskMeta | null {
  return index.tasks.find((t) => t.id === taskId) ?? null
}

/** 查找（或创建，含落地任务目录文件名）一个项目。返回项目 + 是否新建。 */
export function findOrCreateProject(
  index: ProjectIndex,
  crystalName: string,
  opts: { crystal?: string; createdAt?: number } = {},
): { project: ProjectMeta; created: boolean } {
  const id = slugId(crystalName)
  const existing = index.projects.find((p) => p.id === id)
  if (existing) {
    // 补显示名/晶体备注（若用户给新值）
    if (opts.crystal && !existing.crystal) existing.crystal = opts.crystal
    return { project: existing, created: false }
  }
  const project: ProjectMeta = { id, name: crystalName, crystal: opts.crystal, createdAt: opts.createdAt ?? Date.now(), taskIds: [] }
  index.projects.push(project)
  return { project, created: true }
}

/** 查找（或创建）一个任务；默认以数据基名为任务名。新建时校验任务名不与已有冲突。 */
export function findOrCreateTask(
  index: ProjectIndex,
  projectId: string,
  taskId: string,
  opts: { dataDir?: string; createdAt?: number; keyInfo?: Record<string, string> } = {},
): { task: TaskMeta; created: boolean } {
  const id = slugId(taskId)
  // **任务 id 按项目作用域唯一**：同名任务在不同项目下是不同任务（如两个项目都可能有 "try1"）。
  // 若不限定 projectId，会误复用其它项目的同名任务（跨项目串账），破坏隔离。
  const existing = index.tasks.find((t) => t.id === id && t.projectId === projectId)
  if (existing) {
    if (opts.dataDir) existing.dataDir = opts.dataDir
    if (opts.keyInfo) existing.keyInfo = { ...existing.keyInfo, ...opts.keyInfo }
    // 确保 project 的 taskIds 含它（防索引不一致）
    const proj = index.projects.find((p) => p.id === existing.projectId)
    if (proj && !proj.taskIds.includes(id)) proj.taskIds.push(id)
    return { task: existing, created: false }
  }
  const project = index.projects.find((p) => p.id === projectId)
  if (!project) throw new Error(`project.ts: project '${projectId}' not found for task '${id}'`)
  const task: TaskMeta = {
    id, projectId,
    dataDir: opts.dataDir ?? '',
    createdAt: opts.createdAt ?? Date.now(),
    status: 'queued',
    keyInfo: opts.keyInfo ?? {},
    ledgerFile: defaultLedgerFile(), logFile: defaultLogFile(),
    notesFile: defaultNotesFile(), stateFile: defaultStateFile(),
  }
  index.tasks.push(task)
  project.taskIds.push(id)
  return { task, created: true }
}

/** 列出所有项目（新建的在前，按 id 排序稳定）。 */
export function listProjects(index: ProjectIndex): ProjectMeta[] {
  return [...index.projects].sort((a, b) => a.id.localeCompare(b.id))
}

/** 列出某项目下的所有任务（按创建时间升序）。 */
export function listTasks(index: ProjectIndex, projectId: string): TaskMeta[] {
  const proj = findProject(index, projectId)
  if (!proj) return []
  return proj.taskIds
    .map((id) => index.tasks.find((t) => t.id === id))
    .filter((t): t is TaskMeta => !!t)
    .sort((a, b) => a.createdAt - b.createdAt)
}

/** 检索过去经验笔记（按晶体名/状态/关键信息过滤）。返回含笔记的任务（有 notes 才入选）。 */
export function getPastNotes(index: ProjectIndex, filter: NotesFilter = {}): TaskMeta[] {
  const out: TaskMeta[] = []
  for (const t of index.tasks) {
    if (filter.status && t.status !== filter.status) continue
    if (filter.keyInfo) {
      const ok = Object.entries(filter.keyInfo).every(([k, v]) => String(t.keyInfo[k] ?? '') === String(v))
      if (!ok) continue
    }
    if (filter.crystal) {
      const proj = index.projects.find((p) => p.id === t.projectId)
      const name = `${proj?.name ?? t.projectId}`.toLowerCase()
      const keyInfoName = String(t.keyInfo.crystal ?? '').toLowerCase()
      if (!name.includes(filter.crystal.toLowerCase()) && !keyInfoName.includes(filter.crystal.toLowerCase())) continue
    }
    if (t.notes) out.push(t)
  }
  // 按创建时间降序（最近的经验在前）
  return out.sort((a, b) => b.createdAt - a.createdAt)
}

// ---------------------------------------------------------------------------
// 索引工厂（缺省空索引）
// ---------------------------------------------------------------------------

/** 创建一个空索引。 */
export function createEmptyIndex(): ProjectIndex {
  return { projects: [], tasks: [] }
}
