import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileDecision, validateDecisions, applyDecisions, type Decision } from '../insgen.ts'
import { parseIns } from '../ins.ts'

/** 简易空模型（含 cell 便于生成） */
function emptyModel() {
  const { model } = parseIns('')
  return model
}

test('新增 Decision：参数前置型约束 SIMU/ISOR/DELU/RIGU/FLAT 编译正确（值在前，对应 Cu-BTB）', () => {
  const cases: [Decision, string][] = [
    [{ kind: 'addRestraint', type: 'ISOR', atoms: ['O00F', 'Cu1A'], value: 0.01, esd: 0.02 }, 'ISOR 0.01 0.02 O00F Cu1A'],
    [{ kind: 'addRestraint', type: 'SIMU', atoms: ['O00F', 'C01', 'C02'], value: 0.01, esd: 0.02, extra: 2 }, 'SIMU 0.01 0.02 2 O00F C01 C02'],
    [{ kind: 'addRestraint', type: 'SIMU', atoms: ['O00F', 'Cu2A', 'Cu2B'], value: 0.03, esd: 0.06, extra: 2.2 }, 'SIMU 0.03 0.06 2.2 O00F Cu2A Cu2B'],
  ]
  for (const [d, want] of cases) {
    assert.ok(compileDecision(d, emptyModel()).join(' ').includes(want), `应编译为 ${want}`)
  }
})

test('新增 Decision：值后置型约束 DFIX/DANG/SADI 编译正确（原子在前）', () => {
  const cases: [Decision, string][] = [
    [{ kind: 'addRestraint', type: 'DFIX', atoms: ['O00F', 'C01'], value: 1.43 }, 'DFIX O00F C01 1.43'],
    [{ kind: 'addRestraint', type: 'DANG', atoms: ['O00F', 'C02'], value: 2.33, esd: 0.03 }, 'DANG O00F C02 2.33 0.03'],
    [{ kind: 'addRestraint', type: 'SADI', atoms: ['C01', 'C02'] }, 'SADI C01 C02'],
  ]
  for (const [d, want] of cases) {
    assert.ok(compileDecision(d, emptyModel()).join(' ').includes(want), `应编译为 ${want}`)
  }
})

test('新增 Decision：纯原子对约束 EADP/SAME 编译正确（无参数）', () => {
  assert.ok(compileDecision({ kind: 'addRestraint', type: 'EADP', atoms: ['N13B', 'C2'] }, emptyModel()).includes('EADP N13B C2'))
  assert.ok(compileDecision({ kind: 'addRestraint', type: 'SAME', atoms: ['C1', 'C2'] }, emptyModel()).includes('SAME C1 C2'))
})

test('新增 Decision：OMIT 坏点编译正确', () => {
  assert.ok(compileDecision({ kind: 'omit', h: 2, k: 0, l: 6 }, emptyModel()).includes('OMIT 2 0 6'))
  // 区域 OMIT
  assert.ok(compileDecision({ kind: 'omitRange', hMin: -4, hMax: 4, kMin: -4, kMax: 4, lMin: -4, lMax: 4 }, emptyModel()).includes('OMIT -4 4 -4 4 -4 4'))
})

test('新增 Decision：WGHT / PLAN / SIZE / TEMP / EXTI / LIST / MORE 编译正确', () => {
  assert.ok(compileDecision({ kind: 'setWeight', a: 0.1881, b: 0 }, emptyModel()).includes('WGHT 0.1881 0'))
  assert.ok(compileDecision({ kind: 'plan', n: 16 }, emptyModel()).includes('PLAN 16'))
  assert.ok(compileDecision({ kind: 'size', a: 0.1, b: 0.08, c: 0.05 }, emptyModel()).includes('SIZE 0.1 0.08 0.05'))
  assert.ok(compileDecision({ kind: 'temp', value: -153 }, emptyModel()).includes('TEMP -153'))
  assert.ok(compileDecision({ kind: 'exti', value: 2.5e-3 }, emptyModel()).includes('EXTI 0.0025'))
  assert.ok(compileDecision({ kind: 'list', n: 4 }, emptyModel()).includes('LIST 4'))
  assert.ok(compileDecision({ kind: 'more', n: -1 }, emptyModel()).includes('MORE -1'))
})

test('新增 Decision：setPart / setResi 编译正确', () => {
  assert.ok(compileDecision({ kind: 'setPart', part: 2, sof: 0.3 }, emptyModel()).includes('PART 2 0.3'))
  assert.ok(compileDecision({ kind: 'setPart', part: 0 }, emptyModel()).includes('PART 0'))
  assert.ok(compileDecision({ kind: 'setResi', resi: 'GLY' }, emptyModel()).includes('RESI GLY'))
})

test('新增 Decision：非法值被拒绝（编译器不猜）', () => {
  assert.throws(() => compileDecision({ kind: 'addRestraint', type: 'FOO' as never, atoms: ['C1', 'C2'] }, emptyModel()), /invalid restraint/)
  assert.throws(() => compileDecision({ kind: 'addRestraint', type: 'DFIX', atoms: ['C1'] } as never, emptyModel()), /≥2 atoms/)
  assert.throws(() => compileDecision({ kind: 'omit', h: NaN as never, k: 0, l: 6 }, emptyModel()), /invalid OMIT/)
  assert.throws(() => compileDecision({ kind: 'setWeight', a: -1 }, emptyModel()), /positive/)
  // 合法：DFIX 无值（纯原子对距离由增补键长）也应合法
  assert.ok(compileDecision({ kind: 'addRestraint', type: 'DFIX', atoms: ['C1', 'C2'] }, emptyModel()).includes('DFIX C1 C2'))
})

test('新增 Decision：HFIX 批量加氢 / BLOC 冻结编译正确', () => {
  // HFIX 按原子范围
  assert.ok(compileDecision({ kind: 'hfix', kind2: 43, atoms: [], range: '$C' }, emptyModel()).includes('HFIX 43 $C'))
  // HFIX 按原子列表
  assert.ok(compileDecision({ kind: 'hfix', kind2: 137, atoms: ['C006', 'C00A'] } as never, emptyModel()).includes('HFIX 137 C006 C00A'))
  // BLOC 冻结
  assert.ok(compileDecision({ kind: 'bloc', atoms: ['O00F', 'C01'] }, emptyModel()).includes('BLOC O00F C01'))
  // 非法 HFIX 拒绝
  assert.throws(() => compileDecision({ kind: 'hfix', kind2: 99 as never, atoms: [], range: '$C' }, emptyModel()), /invalid HFIX/)
  // HFIX 无原子/范围拒绝
  assert.throws(() => compileDecision({ kind: 'hfix', atoms: [] } as never, emptyModel()), /needs atoms or range/)
  // BLOC 空拒绝
  assert.throws(() => compileDecision({ kind: 'bloc', atoms: [] }, emptyModel()), /needs ≥1 atom/)
})

test('applyDecisions：真实 Cu-BTB 指令集（ISOR/SIMU/DFIX/DANG/EADP/OMIT/WGHT）生成合法 INS', () => {
  const { model } = parseIns('')
  const decisions: Decision[] = [
    { kind: 'addRestraint', type: 'ISOR', atoms: ['O00F', 'Cu1A', 'Cu1B', 'Cu2A', 'Cu2B'], value: 0.01, esd: 0.02 },
    { kind: 'addRestraint', type: 'DFIX', atoms: ['O00F', 'C01'], value: 1.43 },
    { kind: 'addRestraint', type: 'SIMU', atoms: ['O00F', 'C01', 'C02'], value: 0.01, esd: 0.02, extra: 2 },
    { kind: 'addRestraint', type: 'EADP', atoms: ['N13B', 'C2'] },
    { kind: 'omit', h: 2, k: 0, l: 6 },
    { kind: 'setWeight', a: 0.1881, b: 0 },
    { kind: 'plan', n: 16 },
  ]
  assert.equal(validateDecisions(decisions), null, '决策应全部合法')
  const { ins } = applyDecisions(model, decisions)
  assert.ok(ins.includes('ISOR 0.01 0.02 O00F Cu1A Cu1B Cu2A Cu2B'))
  assert.ok(ins.includes('DFIX O00F C01 1.43'))
  assert.ok(ins.includes('SIMU 0.01 0.02 2 O00F C01 C02'))
  assert.ok(ins.includes('EADP N13B C2'))
  assert.ok(ins.includes('OMIT 2 0 6'))
  assert.ok(ins.includes('WGHT 0.1881 0'))
  assert.ok(ins.includes('PLAN 16'))
  assert.ok(ins.includes('END'))
  // 每行 ≤80 列
  for (const line of ins.split('\n')) assert.ok(line.length <= 80, `INS 行超 80: ${line}`)
})

test('validateDecisions：含非法决策时返回错误信息', () => {
  const err = validateDecisions([{ kind: 'addRestraint', type: 'DFIX', atoms: ['C1'] } as never])
  assert.ok(err && err.length > 0, '非法决策应返回错误')
})
