/**
 * projectStore.ts —— 项目/任务存储在磁盘上的 IO 胶水（仅读/写文件，供菜单层调用）。
 *
 * 职责：把「项目/任务」数据结构落到 `<rootDataDir>/.crystal/projects/<project>/<task>/`，
 * 实现**任务级目录隔离**（每任务独立子目录，放 annotation-ledger.json / ops.jsonl /
 * notes.md / state.json / 产物），并提供 `ctxFor(task)` 生成指向该任务的 Kctx。
 *
 * 纯逻辑（数据模型/路径/索引）在 `project.ts`（零 IO，可单测）；本模块只做 Node `fs/promises`
 * 读写入返回，复用 `project.ts` 的 `taskDir`/`defaultXxx` 路径规则。运行时文本全英文。
 */

import { mkdir, readFile, writeFile, appendFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  projectsRoot, taskDir, defaultLedgerFile, defaultLogFile, defaultNotesFile, defaultStateFile,
  createEmptyIndex, findOrCreateProject, findOrCreateTask,
  type ProjectIndex, type TaskMeta, type ProjectMeta,
} from './project.ts'
import { createEmptyLedger, type AnnotationLedger } from './annotation.ts'
import type { Kctx } from './runcore.ts'

// ---------------------------------------------------------------------------
// JSON 净化（防 NaN/Infinity/函数导致 JSON 非标准）
// ---------------------------------------------------------------------------

/** 递归把 JSON 不允许的值改成 null（NaN/Infinity/undefined/函数/大整数）。 */
function sanitize(value: unknown): unknown {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return value
  }
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'function' || typeof value === 'undefined') return null
  if (Array.isArray(value)) return value.map(sanitize)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = sanitize(v)
    return out
  }
  return value
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(sanitize(value), null, 2), 'utf-8')
}

async function readJson<T>(path: string): Promise<T | null> {
  try { return JSON.parse(await readFile(path, 'utf-8')) as T } catch { return null }
}

// ---------------------------------------------------------------------------
// 索引（index.json）
// ---------------------------------------------------------------------------

/** 项目索引文件路径。 */
export function indexFile(rootDataDir: string): string {
  return join(projectsRoot(rootDataDir), 'index.json')
}

/** 加载项目索引（缺文件/损坏返回空索引）。 */
export async function loadIndex(rootDataDir: string): Promise<ProjectIndex> {
  const idx = await readJson<ProjectIndex>(indexFile(rootDataDir))
  return idx && Array.isArray(idx.projects) && Array.isArray(idx.tasks) ? idx : createEmptyIndex()
}

/** 索引写入串行链：loadIndex→修改→saveIndex 是无锁 read-modify-write，MCP 并发请求下
 *  会互相覆盖丢更新——用模块级 promise 链把 saveIndex 串行化（同进程内消除写-写竞态）。
 *  跨进程并发仍需文件锁（当前部署为单进程多连接，够用）。 */
let indexWriteChain: Promise<void> = Promise.resolve()

/** 保存项目索引（创建目录递归；写入按到达顺序串行）。 */
export async function saveIndex(rootDataDir: string, index: ProjectIndex): Promise<void> {
  const f = indexFile(rootDataDir)
  const run = indexWriteChain.catch(() => {}).then(async () => {
    await mkdir(join(f, '..'), { recursive: true })
    await writeJson(f, index)
  })
  indexWriteChain = run
  await run
}

// ---------------------------------------------------------------------------
// 任务文件（ledger / ops / notes / state）
// ---------------------------------------------------------------------------

/** 初始化一个任务的目录（mkdir 递归）。 */
export async function ensureTaskDir(rootDataDir: string, projectId: string, taskId: string): Promise<string> {
  const dir = taskDir(rootDataDir, projectId, taskId)
  await mkdir(dir, { recursive: true })
  return dir
}

/** 加载任务标注账本（缺文件返回空账本）。 */
export async function loadLedger(rootDataDir: string, projectId: string, taskId: string): Promise<AnnotationLedger> {
  const p = join(taskDir(rootDataDir, projectId, taskId), defaultLedgerFile())
  const l = await readJson<AnnotationLedger>(p)
  return l && Array.isArray(l.entries) ? l : createEmptyLedger()
}

/** 保存任务标注账本。 */
export async function saveLedger(rootDataDir: string, projectId: string, taskId: string, ledger: AnnotationLedger): Promise<void> {
  await ensureTaskDir(rootDataDir, projectId, taskId)
  await writeJson(join(taskDir(rootDataDir, projectId, taskId), defaultLedgerFile()), ledger)
}

/** 追加一条操作日志（JSONL）。 */
export async function appendOpLog(rootDataDir: string, projectId: string, taskId: string, entry: Record<string, unknown>): Promise<void> {
  const dir = await ensureTaskDir(rootDataDir, projectId, taskId)
  await appendFile(join(dir, defaultLogFile()), JSON.stringify(sanitize(entry)) + '\n', 'utf-8')
}

/** 读取任务操作日志（JSONL → 数组）。 */
export async function loadOpLog(rootDataDir: string, projectId: string, taskId: string): Promise<Record<string, unknown>[]> {
  try {
    const text = await readFile(join(taskDir(rootDataDir, projectId, taskId), defaultLogFile()), 'utf-8')
    return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) as Record<string, unknown> } catch { return null } }).filter((x): x is Record<string, unknown> => !!x)
  } catch { return [] }
}

/** 写任务经验笔记（markdown）。 */
export async function writeNotes(rootDataDir: string, projectId: string, taskId: string, notes: string): Promise<void> {
  const dir = await ensureTaskDir(rootDataDir, projectId, taskId)
  await writeFile(join(dir, defaultNotesFile()), notes, 'utf-8')
}

/** 读任务经验笔记（缺文件返回空串）。 */
export async function loadNotes(rootDataDir: string, projectId: string, taskId: string): Promise<string> {
  try { return await readFile(join(taskDir(rootDataDir, projectId, taskId), defaultNotesFile()), 'utf-8') } catch { return '' }
}

/** 读任务 state.json（通用感知层几何摘要状态；缺文件返回 null）。 */
export async function loadState(rootDataDir: string, projectId: string, taskId: string): Promise<Record<string, unknown> | null> {
  return readJson<Record<string, unknown>>(join(taskDir(rootDataDir, projectId, taskId), defaultStateFile()))
}

/** 写任务 state.json。 */
export async function saveState(rootDataDir: string, projectId: string, taskId: string, state: Record<string, unknown>): Promise<void> {
  await ensureTaskDir(rootDataDir, projectId, taskId)
  await writeJson(join(taskDir(rootDataDir, projectId, taskId), defaultStateFile()), state)
}

// ---------------------------------------------------------------------------
// Kctx 同步（任务 ↔ 上下文）
// ---------------------------------------------------------------------------

/** 任务目录下的产物名（同 ctx.name：SHELX 用基名，读 taskId.ins/.hkl/...）。
 *  任务目录既作为 tempDir（SHELX 工作区）也作为 outDir（产物拷回处）。 */
function taskDirAsKctx(rootDataDir: string, task: TaskMeta): Kctx {
  const dir = taskDir(rootDataDir, task.projectId, task.id)
  return {
    tempDir: dir,          // SHELX 工作区（.ins/.hkl 拷进跑）
    dataDir: task.dataDir, // 原始数据（.ins/.hkl 源）
    name: task.id,         // 文件名基名（taskId.ins/.hkl/...）
    outDir: dir,           // 产物拷回本任务目录
    projectId: task.projectId, taskId: task.id, rootDataDir,
  }
}

/** 生成一个任务指向的 Kctx（tempDir/outDir=任务目录，dataDir=任务原始数据，name=taskId）。 */
export function ctxFor(rootDataDir: string, task: TaskMeta): Kctx {
  return taskDirAsKctx(rootDataDir, task)
}

// ---------------------------------------------------------------------------
// 目录列举（回看过去任务）
// ---------------------------------------------------------------------------

/** 列出根目录下已有的项目 id（按目录扫描，补充索引缺失时的可见性）。 */
export async function listProjectDirs(rootDataDir: string): Promise<string[]> {
  const root = projectsRoot(rootDataDir)
  try { return (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return [] }
}

// 便于菜单层拿到类型
export type { TaskMeta, ProjectMeta }
