import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeTaskCtx } from '../menu-tool.ts'
import { ctxFor } from '../projectStore.ts'
import type { Kctx } from '../runcore.ts'

test('mergeTaskCtx：任务路径生效；shelxDir 缺失时从会话基础 ctx 继承（Bug A 回归）', () => {
  const base: Kctx = { tempDir: '/w/.crystal/cache/c1/tmp', dataDir: '/w', name: 'base', shelxDir: 'D:/OLEX2/olex2', outDir: '/w/.crystal/cache/c1/out' }
  const task: Kctx = { tempDir: '/t', dataDir: '/d', name: 't1', outDir: '/t' } // 存储层 ctxFor 不带 shelxDir
  const merged = mergeTaskCtx(base, task)
  assert.equal(merged.shelxDir, 'D:/OLEX2/olex2', '任务 ctx 必须继承会话 shelxDir——缺失会导致任务内 solve 报 shelx not found')
  assert.equal(merged.tempDir, '/t', '任务 temp/out/name 以任务为准')
  assert.equal(merged.name, 't1')
  // 任务 ctx 显式携带 shelxDir 时不被覆盖
  const merged2 = mergeTaskCtx(base, { ...task, shelxDir: '/explicit' })
  assert.equal(merged2.shelxDir, '/explicit')
})

test('projectStore.ctxFor 不携带 shelxDir（这是 Bug A 的根源，mergeTaskCtx 是防线）', () => {
  const ctx = ctxFor('/root', { id: 't1', projectId: 'p1', dataDir: '/d', createdAt: 0, status: 'queued', keyInfo: {}, ledgerFile: 'a', logFile: 'b', notesFile: 'c', stateFile: 'd' })
  assert.equal(ctx.shelxDir, undefined)
  assert.equal(ctx.taskId, 't1')
})
