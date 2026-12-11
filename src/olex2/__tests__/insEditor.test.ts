import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseIns, generateIns } from '../ins.ts'
import { addIns, delIns, insExists, getIns, setInsParam, listIns } from '../insEditor.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SAMPLE = join(__dirname, '..', '..', '..', 'fixtures-private', 'cu-btb-chem47.res')
const HAS_SAMPLE = existsSync(SAMPLE)
const SKIP = { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }

test('addIns: 约束指令语义分发（restraint）', SKIP, () => {
  const { model } = parseIns('')
  const r = addIns(model, 'SIMU', ['0.01', '0.02', '2', 'O00F', 'C01'])
  assert.equal(r.ok, true)
  assert.equal(r.category, 'restraint')
  assert.deepEqual(model.instructions.SIMU, ['0.01', '0.02', '2', 'O00F', 'C01'])
})

test('addIns: CELL 模型类语义副作用（改 cell 而非只存）', SKIP, () => {
  const { model } = parseIns('')
  addIns(model, 'CELL', ['1', '10.6', '11.7', '12.9', '90', '90', '90'])
  assert.ok(model.cell, 'cell 应被设置')
  assert.equal(model.cell!.a, 10.6)
})

test('addIns: 非法指令拒绝（白名单外）', SKIP, () => {
  const { model } = parseIns('')
  assert.throws(() => addIns(model, 'FOOBAR', []), /unknown instruction/)
})

test('addIns: 参数数校验（CELL 需 6 或 7 参数）', SKIP, () => {
  const { model } = parseIns('')
  // CELL 带 wavelength 前缀共 7 参，这里用少参测试
  assert.throws(() => addIns(model, 'CELL', ['1', '10']), /takes .*params/)
})

test('delIns: 删除约束指令', SKIP, () => {
  const { model } = parseIns('')
  addIns(model, 'SIMU', ['0.01', '0.02', '2', 'O', 'C'])
  assert.equal(insExists(model, 'SIMU'), true)
  assert.equal(delIns(model, 'SIMU'), true)
  assert.equal(insExists(model, 'SIMU'), false)
})

test('getIns/setInsParam: 读改指令参数', SKIP, () => {
  const { model } = parseIns('')
  addIns(model, 'LIST', ['4'])
  assert.deepEqual(getIns(model, 'LIST'), ['4'])
  assert.equal(setInsParam(model, 'LIST', 0, '6'), true)
  assert.deepEqual(getIns(model, 'LIST'), ['6'])
})

test('listIns: 列出所有指令含类别', SKIP, () => {
  const { model } = parseIns('')
  addIns(model, 'SIMU', ['0.01'])
  addIns(model, 'WGHT', ['0.18', '0.0'])
  const l = listIns(model)
  assert.ok(l.some((x) => x.name === 'SIMU' && x.category === 'restraint'))
})

test('从真实 Cu-BTB .res 解析后增量编辑', SKIP, () => {
  const txt = readFileSync(SAMPLE, 'utf-8')
  const { model } = parseIns(txt)
  // 真实模型里加约束指令
  addIns(model, 'SIMU', ['0.01', '0.02', '2', 'O00F', 'C01'])
  assert.equal(insExists(model, 'SIMU'), true)
  // 生成 .ins 应包含新增的 SIMU
  const ins = generateIns(model)
  assert.ok(ins.includes('SIMU 0.01 0.02 2 O00F C01'), '生成的 .ins 应含新增 SIMU')
})
