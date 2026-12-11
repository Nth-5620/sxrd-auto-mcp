import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createEmptyIndex, findOrCreateProject, findOrCreateTask, findProject, findTask,
  listProjects, listTasks, getPastNotes, taskDir, projectsRoot, slugId,
} from '../project.ts'

test('slugId：清除非字母数字，防路径分隔/非 ASCII', () => {
  assert.equal(slugId('HNO3_auto'), 'HNO3_auto')
  assert.equal(slugId('Cu-BTB'), 'Cu-BTB')
  assert.equal(slugId('a/b c!'), 'a_b_c')
})

test('findOrCreateProject：新建一次，再找复用；listProjects 稳定排序', () => {
  const index = createEmptyIndex()
  const a = findOrCreateProject(index, 'HNO3_auto')
  assert.equal(a.created, true)
  const b = findOrCreateProject(index, 'HNO3_auto')
  assert.equal(b.created, false)
  assert.equal(index.projects.length, 1)
  findOrCreateProject(index, 'Cu-BTB')
  assert.equal(listProjects(index).length, 2)
  assert.equal(findProject(index, 'HNO3_auto')?.name, 'HNO3_auto')
})

test('findOrCreateTask：默认任务名=dataDir 基名，且落在项目下；listTasks 升序', () => {
  const index = createEmptyIndex()
  const { project } = findOrCreateProject(index, 'HNO3_auto')
  const t1 = findOrCreateTask(index, project.id, 'try1', { dataDir: '/data/hno3' })
  assert.equal(t1.created, true)
  const t2 = findOrCreateTask(index, project.id, 'try1', { dataDir: '/data/hno3' })
  assert.equal(t2.created, false)
  assert.equal(findTask(index, 'try1')?.projectId, project.id)
  findOrCreateTask(index, project.id, 'try2')
  const tasks = listTasks(index, project.id)
  assert.equal(tasks.length, 2)
  assert.deepEqual(tasks.map((t) => t.id), ['try1', 'try2'])
})

test('taskDir/projectsRoot：任务级目录隔离路径规则', () => {
  assert.equal(projectsRoot('/root'), '/root/.crystal/projects')
  assert.equal(taskDir('/root', 'HNO3_auto', 'try1'), '/root/.crystal/projects/HNO3_auto/try1')
})

test('findOrCreateTask：项目不存在抛错', () => {
  const index = createEmptyIndex()
  assert.throws(() => findOrCreateTask(index, 'NOPE', 'try1'), /not found/)
})

test('getPastNotes：按晶体名/状态/关键信息检索过去经验，仅返回有笔记的任务', () => {
  const index = createEmptyIndex()
  const p1 = findOrCreateProject(index, 'HNO3_auto')
  const { task: t1 } = findOrCreateTask(index, p1.project.id, 'try1', { keyInfo: { sg: 'Im-3', formula: 'C35Cu2N8O11' } })
  t1.status = 'converged'; t1.lastResult = { r1: 0.082 }; t1.notes = 'converged nicely with SQUEEZE'
  // 无笔记的任务不入选
  const { task: t2 } = findOrCreateTask(index, p1.project.id, 'try2')
  t2.status = 'failed'
  const p2 = findOrCreateProject(index, 'Cu-BTB')
  const { task: t3 } = findOrCreateTask(index, p2.project.id, 'try1', { keyInfo: { sg: 'Im-3' } })
  t3.status = 'failed'; t3.notes = 'solvent masking needed'

  // 按晶体名（HNO3 项目下的 try1，有笔记）
  const byCrystal = getPastNotes(index, { crystal: 'HNO3' })
  assert.deepEqual(byCrystal.map((t) => t.id), ['try1'])
  // 按状态（failed 且笔记：Cu-BTB 项目的 try1）
  const byStatus = getPastNotes(index, { status: 'failed' })
  assert.deepEqual(byStatus.map((t) => t.id), ['try1'])
  // 按关键信息（sg=Im-3：两个项目的 try1 都有笔记）
  const byKey = getPastNotes(index, { keyInfo: { sg: 'Im-3' } })
  assert.ok(byKey.length >= 2)
})
