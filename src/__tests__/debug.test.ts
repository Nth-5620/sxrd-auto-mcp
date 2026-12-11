import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  resolveDebug, detectProblem, initDebug, setDebug, getDebugState,
  captureProblem, attachDebugAsk, addAssessmentNote, debugReport, debugStatus, debugDir,
} from '../debug.ts'

async function tmpRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dbg-'))
}

test('resolveDebug：CLI > config > env > 默认关', () => {
  assert.deepEqual(resolveDebug(true, true, '1'), { enabled: true, source: 'cli' })
  assert.deepEqual(resolveDebug(undefined, true, undefined), { enabled: true, source: 'config' })
  assert.deepEqual(resolveDebug(undefined, undefined, '1'), { enabled: true, source: 'env' })
  assert.deepEqual(resolveDebug(undefined, false, undefined), { enabled: false, source: 'off' })
  assert.deepEqual(resolveDebug(), { enabled: false, source: 'off' })
})

test('detectProblem：三类失败信号 + 健康载荷不误报', () => {
  assert.deepEqual(detectProblem({ error: 'boom' }), { kind: 'error', detail: 'boom' })
  const exec = detectProblem({ result: { success: false, messages: ['m1', 'm2'] } })
  assert.equal(exec?.kind, 'execution-failure')
  assert.ok(exec?.detail.includes('m2'))
  const health = detectProblem({ report: { ok: false, binaries: [{ program: 'shelxt', status: 'missing' }, { program: 'shelxl', status: 'ok' }] } })
  assert.equal(health?.kind, 'health-incomplete')
  assert.ok(health?.detail.includes('shelxt'))
  assert.equal(detectProblem({ message: 'ok', result: { success: true } }), null)
  assert.equal(detectProblem({ report: { ok: true } }), null)
  assert.equal(detectProblem(null), null)
})

test('关闭时零副作用：capture/note 均返回 null 且不落盘', async () => {
  const ws = await tmpRoot()
  initDebug(ws, { enabled: false, source: 'off' })
  assert.equal(await captureProblem({ tool: 't', elapsedMs: 1 }, { kind: 'error', detail: 'x' }), null)
  assert.equal(await addAssessmentNote('note'), null)
  assert.equal(debugStatus().problemCountThisProcess, 0)
})

test('开启后：捕获→计数→评估落盘→report 读回；disable 后恢复无痕', async () => {
  const ws = await tmpRoot()
  initDebug(ws, { enabled: false, source: 'off' })
  setDebug(true, 'session')
  const cap = await captureProblem(
    { tool: 'crystal_menu', args: '{"option":"solve_xt"}', elapsedMs: 42, ctx: { name: 'HNO3_auto' } },
    { kind: 'execution-failure', detail: 'shelxt not found' },
  )
  assert.ok(cap?.id.startsWith('p'))
  assert.equal(getDebugState().enabled, true)
  // 响应附加评估请求（含 note 提交指引与 ref）
  const augmented = attachDebugAsk({ message: 'SHELXT failed' }, cap!)
  const dbg = (augmented as Record<string, unknown>).debug as Record<string, unknown>
  assert.equal(dbg.kind, 'execution-failure')
  assert.ok(String(dbg.capturedTo).includes('debug-'))
  assert.ok(String(dbg.assessmentRequest).includes('crystal_debug'))
  assert.ok(String(dbg.assessmentRequest).includes(cap!.id))
  // LLM 评估落盘
  await addAssessmentNote('评估：缺 shelxt，计划 config 指向 OLEX2', cap.id)
  const rep = await debugReport()
  const kinds = rep.entries.map((e) => e.kind)
  assert.ok(kinds.includes('problem') && kinds.includes('llm-note'))
  const note = rep.entries.find((e) => e.kind === 'llm-note')
  assert.equal(note?.ref, cap.id)
  assert.ok(String(note?.body).includes('OLEX2'))
  // disable 后恢复零副作用
  setDebug(false, 'session')
  assert.equal(await captureProblem({ tool: 't', elapsedMs: 0 }, { kind: 'error', detail: 'y' }), null)
  assert.equal(debugStatus().enabled, false)
})

test('debug 工件只落在 <ws>/.crystal/logs/debug/，按日分文件', async () => {
  const ws = await tmpRoot()
  initDebug(ws, { enabled: true, source: 'cli' })
  await captureProblem({ tool: 't', elapsedMs: 1 }, { kind: 'error', detail: 'd1' })
  assert.ok(debugDir().endsWith(join('.crystal', 'logs', 'debug')))
  const files = await readdir(debugDir())
  assert.ok(files.every((f) => f.startsWith('debug-') || f.startsWith('trace-')))
  const text = await readFile(join(debugDir(), files.find((f) => f.startsWith('debug-'))!), 'utf-8')
  const rec = JSON.parse(text.trim().split('\n')[0])
  assert.equal(rec.kind, 'problem')
  assert.equal(rec.detail, 'd1')
})
