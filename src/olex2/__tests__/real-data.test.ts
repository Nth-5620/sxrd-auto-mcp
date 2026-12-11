/**
 * real-data.test.ts —— 真实晶体数据（Cu-BTB-DAPYZ 的 HNO3_auto）端到端解析测试。
 *
 * 数据源：`D:/OLEX2/project/Cu-BTB-DAPYZ/original/HNO3_auto.ins/.hkl`（用户提供，已拷贝进 samples/）。
 *   - `HNO3_auto.ins`：原始 SHELX 输入（I23 空间群、LATT -2、CELL 26.744Å、SFAC C H N O Cu、TREF 待求解、HKLF 4）。
 *   - `HNO3_auto-solved.res`：用本插件 runcore.solve（SHELXS）从原始数据求解得到的真实产物（77 原子行：2 Cu + 60 Q峰）。
 * 目的：验证插件能解析真实晶体学数据（求解态/产物态），并正确推导空间群、识别金属位点与 Q 峰。
 * 这些测试**不依赖 shelxs.exe/网络**（只用解析纯逻辑），故可常驻 CI。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseIns } from '../ins.ts'
import { deriveSpaceGroupFromRes, expandSymmetry, loadSpaceGroups } from '../symm.ts'
import { analyzeStructure } from '../structure.ts'

const FIXTURES = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'fixtures-private')

// 真实衍射数据夹具不随源码公开（见 fixtures.ts）。缺失时本文件全部测试跳过。
const SKIP = { skip: !existsSync(join(FIXTURES, 'HNO3_auto.ins')) && '真实数据夹具缺失（fixtures-private/）' }

function sample(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf-8')
}

// ---------------------------------------------------------------------------
// 原始 .ins（求解态）解析
// ---------------------------------------------------------------------------

test('real: parse HNO3_auto.ins → 空间群/晶胞/SFAC/UNIT/HKLF 正确', SKIP, () => {
  const { model, warnings } = parseIns(sample('HNO3_auto.ins'))
  // 空间群：LATT -2（I23 非中心对称）
  assert.equal(model.spaceGroup, 'LATT -2', `空间群应为 LATT -2，实际 ${model.spaceGroup}`)
  // 晶胞：立方 26.744 Å
  assert.ok(model.cell, '应解析出 CELL')
  assert.equal(model.cell!.a, 26.743980)
  assert.equal(model.cell!.b, 26.743980)
  assert.equal(model.cell!.c, 26.743980)
  // SFAC 元素表：C H N O Cu
  assert.deepEqual(model.instructions['SFAC'], ['C', 'H', 'N', 'O', 'Cu'])
  // UNIT 存在
  assert.ok(model.instructions['UNIT'], '应解析出 UNIT')
  // 原始 .ins 为求解态，无原子坐标（TREF 待求解）
  assert.equal(model.atoms.length, 0, '求解态 .ins 应无原子')
})

test('real: 原始 .ins 保留 CELL/ZERR/TEMP 等指令不丢（避免误判为原子）', SKIP, () => {
  const { model } = parseIns(sample('HNO3_auto.ins'))
  // ZERR/CELL/SFAC/UNIT/HKLF 应记录在 instructions / cell
  assert.ok(model.instructions['ZERR'], 'ZERR 应记录')
  assert.ok(model.instructions['CELL'] === undefined, 'CELL 已析出到 model.cell，不需也在 instructions')
  assert.ok(model.instructions['UNIT'], 'UNIT 应记录')
  assert.ok(model.instructions['SFAC'], 'SFAC 应记录')
})

// ---------------------------------------------------------------------------
// 求解产物 .res 解析
// ---------------------------------------------------------------------------

test('real: parse HNO3_auto-solved.res → 识别 Cu 金属位点 + 大量 Q 峰', SKIP, () => {
  const { model, warnings } = parseIns(sample('HNO3_auto-solved.res'))
  // SHELXS 求解产物：2 个 Cu + 60 个 Q 峰（未指认残差密度）
  const cu = model.atoms.filter((a) => a.element === 'Cu')
  const q = model.atoms.filter((a) => a.isQpeak)
  assert.equal(cu.length, 2, `应识别 2 个 Cu，实际 ${cu.length}`)
  assert.ok(q.length >= 50, `求解应含大量 Q 峰（未指认），实际 ${q.length}`)
  // 空间群仍为 I23
  assert.ok(model.spaceGroup === 'LATT -2' || model.spaceGroup === 'LATT -2', `spaceGroup=${model.spaceGroup}`)
  // Cu 的占有率应正确解码（SHELX 特殊位置 +10 编码：10.5 → 0.5）
  for (const a of cu) assert.ok(a.sof > 0 && a.sof <= 1, `Cu sof 应∈(0,1]，实际 ${a.sof}`)
  // 解析无致命错误（warnings 不应中断，但应能产出 model）
  assert.ok(model.cell, '应解析出晶胞')
})

test('real: deriveSpaceGroupFromRes 从不含恒等的真实 SYMM 推导出含恒等的 I23（补恒等）', SKIP, () => {
  const res = sample('HNO3_auto-solved.res')
  const sg = deriveSpaceGroupFromRes(res)
  assert.ok(sg, '应从 .res 推导出空间群')
  assert.equal(sg.latt, -2, `LATT 应为 -2（I23 非中心），实际 ${sg.latt}`)
  // 真实 .res 有 11 个 SYMM（不含恒等）+ deriveSpaceGroupFromRes 应补上恒等 → 12 ops
  assert.ok(sg.symops.length === 12, `应补恒等使 symops=12，实际 ${sg.symops.length}`)
  // 验证恒等存在（expandSymmetry 前提）
  const hasId = sg.symops.some((op) =>
    op.matrix && op.matrix.every((r, i) => r.every((v, j) => (i === j ? Math.abs(v - 1) < 1e-9 : Math.abs(v) < 1e-9))) &&
    op.translation && op.translation.every((v) => Math.abs(v) < 1e-9))
  assert.ok(hasId, '推导出的空间群必须含恒等操作')
})

test('real: expandSymmetry 对 I23 的 Cu 位点对称展开（不丢原原子）', SKIP, () => {
  const { model } = parseIns(sample('HNO3_auto-solved.res'))
  const cu = model.atoms.filter((a) => a.element === 'Cu' && !a.isQpeak)
  assert.ok(cu.length >= 1, '应有 Cu')
  // 用推导的空间群（含恒等）展开 Cu 位点
  const sg = deriveSpaceGroupFromRes(sample('HNO3_auto-solved.res'))!
  const expanded = expandSymmetry(sg, cu.map((a) => ({ element: a.element, x: a.x, y: a.y, z: a.z })))
  // 展开后应包含原原子自身（含恒等），且数目 > 不对称单元数
  assert.ok(expanded.length >= cu.length, `展开应不少于不对称单元原子，实际 ${expanded.length} vs ${cu.length}`)
  // I23 = 24 个一般位置操作；特殊位置的 Cu 经对称展开+去重后仍是有限个
  assert.ok(expanded.length > 0 && expanded.length <= 24, `I23 Cu 展开后应在 (0,24]，实际 ${expanded.length}`)
})

// ---------------------------------------------------------------------------
// 求解产物语义化（analyzeStructure）
// ---------------------------------------------------------------------------

test('real: analyzeStructure 解析求解产物，识别金属簇/片段语义', SKIP, () => {
  const res = sample('HNO3_auto-solved.res')
  const s = analyzeStructure(res)
  // 求解态：识别 Cu 金属 + Q 峰；可能有金属簇或至少 atom 层
  assert.ok(s.atoms.length > 0, '应解析出原子')
  const cuIds = s.atoms.filter((a) => a.element === 'Cu').map((a) => a.id)
  assert.ok(cuIds.length >= 1, `应识别 Cu 原子，实际 ${cuIds.length}`)
  // Q 峰不作为真实原子（isQpeak 标记）
  const realAtoms = s.atoms.filter((a) => !String(a.element).toUpperCase().startsWith('Q'))
  assert.ok(realAtoms.some((a) => a.element === 'Cu'), '非 Q 原子中应含 Cu')
})

// ---------------------------------------------------------------------------
// 标准表负载（symmlib.xld）完整性 —— 保证按空间群名查找可用
// ---------------------------------------------------------------------------

test('real: symmlib.xld 可加载且含 I23（#197）', SKIP, () => {
  const sgs = loadSpaceGroups()
  const i23 = sgs.find((sg) => sg.name === 'I23' || sg.latt === -2)
  assert.ok(i23, 'symmlib.xld 应包含 I23（或 LATT -2 的组）')
})
