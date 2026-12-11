import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  suggestStatus, createEmptyLedger, upsertEntry, finalizeCoverage, markUnresolved,
  renderPanel, suggestEntry, type AnnotationEntry,
} from '../annotation.ts'

test('suggestStatus：高置信无风险 → accepted', () => {
  const r = suggestStatus({ confidence: 0.95, connectivity: 'ring', flags: [] })
  assert.equal(r.status, 'accepted')
  assert.ok(r.reasons.length > 0)
})

test('suggestStatus：中置信 → probable', () => {
  const r = suggestStatus({ confidence: 0.7, flags: [] })
  assert.equal(r.status, 'probable')
})

test('suggestStatus：低置信带风险 flag → suspected', () => {
  const r = suggestStatus({ confidence: 0.5, flags: ['incomplete-ligand'] })
  assert.equal(r.status, 'suspected')
})

test('suggestStatus：<0.4 → unknown（诚实不认识）', () => {
  const r = suggestStatus({ confidence: 0.2, flags: [] })
  assert.equal(r.status, 'unknown')
})

test('suggestStatus：含 Q 峰 → pending（待标定，不采信为真实片段）', () => {
  const r = suggestStatus({ confidence: 0.9, isQpeak: true })
  assert.equal(r.status, 'pending')
})

test('suggestStatus：键长异常 + 几何不符 → rejected（错指认候选）', () => {
  const r = suggestStatus({ confidence: 0.9, anomaly: true })
  assert.equal(r.status, 'rejected')
})

test('suggestStatus：truncated（待确认分支）→ pending', () => {
  const r = suggestStatus({ confidence: 0.8, truncated: true })
  assert.equal(r.status, 'pending')
})

test('upsertEntry：新增并按 id 覆盖（AI 决策改写 suggested）', () => {
  const ledger = createEmptyLedger()
  const e1: AnnotationEntry = {
    id: 'frag:benzene@C007', kind: 'fragment', label: 'benzene-ring', atoms: ['C007', 'C008'],
    suggested: 'accepted', suggestedEvidence: ['good'], decision: 'accepted', confidence: 0.95, ts: 1,
  }
  upsertEntry(ledger, e1)
  assert.equal(ledger.entries.length, 1)
  // AI 改写 decision 为 rejected（覆盖 suggested）
  upsertEntry(ledger, { ...e1, decision: 'rejected', decisionEvidence: 'not a real ring', ts: 2 })
  assert.equal(ledger.entries.length, 1)
  assert.equal(ledger.entries[0].decision, 'rejected')
  assert.equal(ledger.entries[0].suggested, 'accepted')  // suggested 保留
})

test('finalizeCoverage：被采信原子 / 非Q总原子（重复只计一次）', () => {
  const ledger = createEmptyLedger()
  upsertEntry(ledger, { id: 'a', kind: 'fragment', label: 'A', atoms: ['C1', 'C2'], suggested: 'accepted', suggestedEvidence: [], decision: 'accepted', confidence: 0.9, ts: 1 })
  // 两条采信条目共享 C1 → coverage 只计一次
  upsertEntry(ledger, { id: 'b', kind: 'fragment', label: 'B', atoms: ['C1', 'C3'], suggested: 'accepted', suggestedEvidence: [], decision: 'accepted', confidence: 0.9, ts: 2 })
  finalizeCoverage(ledger, 5)
  assert.equal(ledger.coverage.acceptedAtoms, 3)  // {C1,C2,C3}
  assert.equal(ledger.coverage.totalAtoms, 5)
  assert.ok(Math.abs(ledger.coverage.ratio - 0.6) < 1e-9)
})

test('markUnresolved：共享原子的不同 fragment 条目被标注为重复待确认', () => {
  const ledger = createEmptyLedger()
  upsertEntry(ledger, { id: 'f1', kind: 'fragment', label: 'ring1', atoms: ['C1', 'C2', 'C3'], suggested: 'accepted', suggestedEvidence: [], decision: 'accepted', confidence: 0.9, ts: 1 })
  upsertEntry(ledger, { id: 'f2', kind: 'fragment', label: 'ring2', atoms: ['C3', 'C4'], suggested: 'accepted', suggestedEvidence: [], decision: 'accepted', confidence: 0.9, ts: 2 })
  markUnresolved(ledger)
  const f1 = ledger.entries.find((e) => e.id === 'f1')!
  assert.ok(f1.unresolved && f1.unresolved.length > 0, '共享原子应标重复待确认')
})

test('renderPanel：统计面板含 Status summary / Coverage / Disorder / Linkers', () => {
  const ledger = createEmptyLedger()
  upsertEntry(ledger, { id: 'focus:CU1A', kind: 'focus', label: 'Cu2 paddlewheel', atoms: ['CU1A', 'CU2A'], suggested: 'accepted', suggestedEvidence: [], decision: 'accepted', confidence: 0.999, ts: 1 })
  upsertEntry(ledger, { id: 'linker:C006', kind: 'linker', label: 'carboxyl bridger', atoms: ['C006'], suggested: 'probable', suggestedEvidence: [], decision: 'probable', confidence: 0.6, ts: 2, links: [{ to: 'focus:CU1A', externalBonds: 2 }] })
  upsertEntry(ledger, { id: 'disorder:CU1A', kind: 'disorder', label: 'flip candidate', atoms: ['CU1A'], suggested: 'suspected', suggestedEvidence: [], decision: 'suspected', confidence: 0.5, ts: 3, disorder: { kind: 'flip', note: 'Q11⇄Q8' } })
  finalizeCoverage(ledger, 4)
  const panel = renderPanel(ledger, { spaceGroup: 'Im-3', cell: { a: 26.7, b: 26.7, c: 26.7, volume: 19000 }, atomCount: 36, qpeakCount: 16, bondCount: 50 })
  assert.ok(panel.includes('=== Structure:'), '含结构头')
  // docs/49 §6.3：原子计数显式标注为不对称单元
  assert.ok(panel.includes('Atoms (asymmetric unit): 36 (Q peak: 16)'), '含原子/Q峰计数（不对称单元标注）')
  assert.ok(panel.includes('Status summary:'), '含状态汇总')
  assert.ok(panel.includes('Coverage by accepted atoms:'), '含覆盖率段')
  assert.ok(panel.includes('Disorder:'), '含无序段')
  assert.ok(panel.includes('Linkers / independent fragments:'), '含链接/独立片段段')
})

test('suggestEntry：生成一条 AI 可直接确认的条目（suggested=decision 默认一致）', () => {
  const e = suggestEntry('focus:CU1A', 'focus', 'Cu2 paddlewheel', ['CU1A', 'CU2A'], { confidence: 0.999, connectivity: 'bridging' }, { confidence: 0.999 })
  assert.equal(e.suggested, 'accepted')
  assert.equal(e.decision, 'accepted')
  assert.equal(e.confidence, 0.999)
})
