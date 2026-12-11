import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadIndex, saveIndex, ensureTaskDir, loadLedger, saveLedger, appendOpLog, loadOpLog, writeNotes, loadNotes, ctxFor } from '../projectStore.ts'
import { findOrCreateProject, findOrCreateTask, createEmptyIndex } from '../project.ts'
import { createEmptyLedger, upsertEntry } from '../annotation.ts'

async function tmpRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'proj-'))
  return root
}

test('index：save→load 往返；缺文件默认空索引', async () => {
  const root = await tmpRoot()
  const idx = createEmptyIndex()
  const p = findOrCreateProject(idx, 'HNO3_auto')
  findOrCreateTask(idx, p.project.id, 'try1', { dataDir: '/data' })
  await saveIndex(root, idx)
  const loaded = await loadIndex(root)
  assert.equal(loaded.projects.length, 1)
  assert.equal(loaded.tasks.length, 1)
  assert.equal(findTaskName(loaded.tasks), 'try1')
  // 缺文件 → 空索引
  const empty = await loadIndex(join(root, 'nope'))
  assert.equal(empty.projects.length, 0)
})

test('ledger：save→load 往返；缺文件默认空账本', async () => {
  const root = await tmpRoot()
  const idx = createEmptyIndex()
  const p = findOrCreateProject(idx, 'HNO3_auto')
  const t = findOrCreateTask(idx, p.project.id, 'try1', { dataDir: '/data' })
  await saveIndex(root, idx)
  const ledger = createEmptyLedger()
  upsertEntry(ledger, { id: 'focus:CU1A', kind: 'focus', label: 'Cu2', atoms: ['CU1A', 'CU2A'], suggested: 'accepted', suggestedEvidence: [], decision: 'accepted', confidence: 0.999, ts: 1 })
  await saveLedger(root, p.project.id, t.task.id, ledger)
  const loaded = await loadLedger(root, p.project.id, t.task.id)
  assert.equal(loaded.entries.length, 1)
  assert.equal(loaded.entries[0].decision, 'accepted')
  // 缺文件 → 空账本
  const empty = await loadLedger(root, p.project.id, 'nonexistent-task')
  assert.equal(empty.entries.length, 0)
})

test('任务目录隔离：两任务的账本/日志/产物互不串（独立目录）', async () => {
  const root = await tmpRoot()
  const idx = createEmptyIndex()
  const proj = findOrCreateProject(idx, 'HNO3_auto')
  const t1 = findOrCreateTask(idx, proj.project.id, 'try1', { dataDir: '/data1' })
  const t2 = findOrCreateTask(idx, proj.project.id, 'try2', { dataDir: '/data2' })
  await saveIndex(root, idx)
  // 写两个任务的账本
  const l1 = createEmptyLedger(); upsertEntry(l1, { id: 'frag:A', kind: 'fragment', label: 'A', atoms: ['C1'], suggested: 'accepted', suggestedEvidence: [], decision: 'accepted', confidence: 0.9, ts: 1 })
  const l2 = createEmptyLedger(); upsertEntry(l2, { id: 'frag:B', kind: 'fragment', label: 'B', atoms: ['C2'], suggested: 'suspected', suggestedEvidence: [], decision: 'suspected', confidence: 0.5, ts: 1 })
  await saveLedger(root, proj.project.id, t1.task.id, l1)
  await saveLedger(root, proj.project.id, t2.task.id, l2)
  const r1 = await loadLedger(root, proj.project.id, t1.task.id)
  const r2 = await loadLedger(root, proj.project.id, t2.task.id)
  assert.equal(r1.entries[0].id, 'frag:A')
  assert.equal(r2.entries[0].id, 'frag:B')
  assert.notEqual(r1.entries[0].id, r2.entries[0].id)
  // 目录不同
  assert.ok((await ensureTaskDir(root, proj.project.id, t1.task.id)) !== (await ensureTaskDir(root, proj.project.id, t2.task.id)))
})

test('ops 日志：append→load；missing 默认空', async () => {
  const root = await tmpRoot()
  const idx = createEmptyIndex()
  const p = findOrCreateProject(idx, 'HNO3_auto')
  const t = findOrCreateTask(idx, p.project.id, 'try1')
  await saveIndex(root, idx)
  await appendOpLog(root, p.project.id, t.task.id, { type: 'mark_fragment', id: 'X', status: 'accepted' })
  await appendOpLog(root, p.project.id, t.task.id, { type: 'task_switch', taskId: t.task.id })
  const ops = await loadOpLog(root, p.project.id, t.task.id)
  assert.equal(ops.length, 2)
  assert.equal(ops[0].status, 'accepted')
  // 缺文件 → 空
  assert.equal((await loadOpLog(root, p.project.id, 'nonexistent')).length, 0)
})

test('notes：write→load 往返；missing 空串', async () => {
  const root = await tmpRoot()
  const idx = createEmptyIndex()
  const p = findOrCreateProject(idx, 'HNO3_auto')
  const t = findOrCreateTask(idx, p.project.id, 'try1')
  await saveIndex(root, idx)
  await writeNotes(root, p.project.id, t.task.id, '# Task try1\nconverged')
  assert.equal(await loadNotes(root, p.project.id, t.task.id), '# Task try1\nconverged')
  assert.equal(await loadNotes(root, p.project.id, 'nonexistent'), '')
})

test('ctxFor：生成指向任务目录的 Kctx（name=taskId, tempDir/outDir=taskDir）', async () => {
  const root = await tmpRoot()
  const idx = createEmptyIndex()
  const p = findOrCreateProject(idx, 'HNO3_auto')
  const { task: t } = findOrCreateTask(idx, p.project.id, 'try1', { dataDir: '/raw' })
  const ctx = ctxFor(root, t)
  assert.equal(ctx.name, 'try1')
  assert.equal(ctx.dataDir, '/raw')
  assert.equal(ctx.projectId, p.project.id)
  assert.equal(ctx.taskId, 'try1')
  assert.equal(ctx.rootDataDir, root)
  assert.ok(ctx.tempDir?.includes('try1'), 'tempDir 指向任务目录')
  assert.ok(ctx.outDir?.includes('try1'), 'outDir 指向任务目录')
})

/** helper：取出任务的 name */
function findTaskName(tasks: { id: string }[]): string {
  return tasks[0]?.id ?? ''
}
