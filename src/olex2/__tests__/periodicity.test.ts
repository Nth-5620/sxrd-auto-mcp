/**
 * periodicity.test.ts —— 周期性全局数据块测试（docs/49 §6.3，P0）。
 *
 * 针对评估 §4 的诊断："LATT -2 不是空间群名"、"Atoms: 31 从未标注是不对称单元"、
 * 全局无晶胞角度/晶系/每胞成分。本模块补齐后，这里验证：
 *   - HM 空间群识别（真实 I23 样品 / 合成 Im-3 / P-1），未知操作组 → null 不硬编；
 *   - 中心对称判据（纯反演）与 symmlib HS 前导 '-' 约定一致；
 *   - UNIT 指令 → 每胞成分（权威），无 UNIT → 对称展开回退；
 *   - Z/Z′ 估算（给了化学式才算，Z′ 判不出时为 null）；
 *   - 渲染文本含"不对称单元"显式标注。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { identifySpaceGroup, cellContentFromUnit, structureOverview, renderOverview, isCentrosymmetricSpaceGroupName, parseFormula } from '../periodicity.ts'
import { parseIns } from '../ins.ts'

const FIXTURES = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'fixtures-private')

// 真实衍射数据夹具不随源码公开；缺失时相关测试跳过
const HAS_HNO3 = existsSync(join(FIXTURES, 'HNO3_auto.ins'))
const SKIP = { skip: !HAS_HNO3 && '真实数据夹具缺失（fixtures-private/）' }

function sample(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf-8')
}

test('identifySpaceGroup：真实 HNO3_auto.ins（LATT -2 + 11 SYMM）→ I23 #197 cubic 非中心对称', SKIP, () => {
  const sg = identifySpaceGroup(sample('HNO3_auto.ins'))
  assert.ok(sg, '应识别出空间群')
  assert.equal(sg!.name, 'I23')
  assert.equal(sg!.number, 197)
  assert.equal(sg!.crystalSystem, 'cubic')
  assert.equal(sg!.centrosymmetric, false, 'I23 非中心对称')
  assert.equal(sg!.generalMultiplicity, 24, '一般位置多重度 = 12 op × 2 I-centering')
  assert.equal(sg!.symops.length, 12, '操作表达式含恒等')
})

test('identifySpaceGroup：LATT 2 + I23 的 11 个操作 → Im-3 #204（SHELX 语义：正 LATT 自动补反演）', SKIP, () => {
  const body = sample('HNO3_auto.ins')
  const withCentroLatt = body.replace(/^LATT -2\s*$/m, 'LATT 2')
  const sg = identifySpaceGroup(withCentroLatt)
  assert.ok(sg, '应识别出空间群')
  assert.equal(sg!.name, 'Im-3')
  assert.equal(sg!.number, 204)
  assert.equal(sg!.centrosymmetric, true, 'Im-3 中心对称')
  assert.equal(sg!.generalMultiplicity, 48)
})

test('identifySpaceGroup：P-1（LATT 1 + 显式反演）→ P-1 #2 triclinic', () => {
  const res = 'CELL 1 5 6 7 90 90 90\nLATT 1\nSYMM -x,-y,-z\n'
  const sg = identifySpaceGroup(res)
  assert.ok(sg)
  assert.equal(sg!.name, 'P-1')
  assert.equal(sg!.number, 2)
  assert.equal(sg!.crystalSystem, 'triclinic')
  assert.equal(sg!.centrosymmetric, true)
})

test('identifySpaceGroup：未知操作组 → null（回退文件编码原文，不硬编）', () => {
  // 只有恒等 + I 中心，无任何非恒等操作：表中不存在该组合（I1 不是合法 SHELX 组合条目）
  const res = 'CELL 1 5 6 7 90 90 90\nLATT -2\n'
  assert.equal(identifySpaceGroup(res), null)
})

test('isCentrosymmetricSpaceGroupName：Im-3=true, I23=false, 未知=null', () => {
  assert.equal(isCentrosymmetricSpaceGroupName('Im-3'), true)
  assert.equal(isCentrosymmetricSpaceGroupName('I23'), false)
  assert.equal(isCentrosymmetricSpaceGroupName('P-1'), true)
  assert.equal(isCentrosymmetricSpaceGroupName('Not-A-Group'), null)
})

test('cellContentFromUnit：样品 UNIT 为制备占位值（各元素全 266）→ 如实解析 + 附事实性备注', SKIP, () => {
  const { model } = parseIns(sample('HNO3_auto.ins'))
  const cc = cellContentFromUnit(model)
  assert.ok(cc, 'UNIT 行存在，应解析出每胞成分')
  assert.equal(cc!.source, 'unit')
  // 该真实样品的 UNIT 行五个元素全是 266（制备占位值，未被求解/精修更新）——
  // 程序如实解析数值，并附上"计数全等"这一可事实识别的模式备注（不下化学结论）
  assert.equal(cc!.byElement['Cu'], 266)
  assert.equal(cc!.total, 1330)
  assert.match(cc!.note ?? '', /all element counts are equal \(266\)/)
})

test('structureOverview：真实样品 → HM 名 + 角度 + 不对称单元标注 + 每胞成分 + Z 估算', SKIP, () => {
  const o = structureOverview(sample('HNO3_auto-solved.res'), { formula: 'C41 N4 O11 Cu2' })
  assert.equal(o.spaceGroup?.name, 'I23')
  assert.equal(o.cell.alpha, 90)
  assert.ok(o.asymmetricUnit.atomCount > 0)
  assert.ok(o.asymmetricUnit.qpeakCount >= 0)
  assert.equal(o.cellContent?.source, 'unit')
  assert.ok(o.zEstimate, '给了化学式应估 Z')
  assert.ok((o.zEstimate!.Z > 0))
  // 渲染文本：不对称单元显式标注（docs/49 §4.2 的核心修复）
  const text = renderOverview(o)
  assert.match(text, /Space group: I23 \(#197, cubic/)
  assert.match(text, /Asymmetric unit \(what the model file contains, NOT the full cell\)/)
  assert.match(text, /Unit-cell content \(UNIT instruction/)
  assert.match(text, /alpha=90\.00/)
})

test('structureOverview：识别失败时回退文件编码原文并如实说明', () => {
  const res = 'CELL 1 5 6 7 90 90 90\nLATT -2\nC1 1 0.1 0.2 0.3 1 0.02\nEND\n'
  const o = structureOverview(res)
  assert.equal(o.spaceGroup, null)
  assert.equal(o.spaceGroupFallback, 'LATT -2')
  const text = renderOverview(o)
  assert.match(text, /not identified from LATT\/SYMM/)
})

test('parseFormula：C41 N4 O11 Cu2 → 元素计数', () => {
  assert.deepEqual(parseFormula('C41 N4 O11 Cu2'), { C: 41, N: 4, O: 11, Cu: 2 })
  assert.deepEqual(parseFormula('H2O'), { H: 2, O: 1 })
  assert.equal(parseFormula('Xx1'), null, '非元素符号返回 null')
})
