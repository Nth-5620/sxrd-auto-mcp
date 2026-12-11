import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseIns, parseRes, generateIns } from '../ins.ts'
import { applyDecisions } from '../insgen.ts'
import { buildLattice, fracToCart, nearestNeighbors, cellVolume, isSpecialPosition } from '../geometry.ts'
import { OLEX2_MENU, getMenu, compileMenuSelection } from '../menu.ts'
import { readFixture, hasFixture } from './fixtures.ts'

// 真实衍射数据夹具不随源码公开（见 fixtures.ts）。缺失时下列测试自动跳过，
// 而不是让全新 clone 的 `npm test` 变红。
const SAMPLE_REL = 'cu-btb-chem47.res'          // 旧路径 samples/cu-btb-chem47.res
const PMMM_REL = 'e2e/sample_pmmm.res'          // 旧路径 shelx-test/e2e/sample_pmmm.res
const HAS_SAMPLE = hasFixture(SAMPLE_REL)
// 用真实 MOF 结构（含 PART 无序 / AFIX 加氢 / = 续行 / 各向异性椭球）
const MOF = readFixture(SAMPLE_REL) ?? ''       // 缺失时为空串；依赖它的测试会跳过

test('解析真实 Cu-BTB MOF 结构', { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const { model, warnings } = parseRes(MOF)
  assert.ok(model.cell, '应有晶胞')
  assert.equal(model.cell!.a, 26.744)
  assert.equal(model.spaceGroup, 'LATT 2')
  assert.ok(model.atoms.length > 30, `原子数应 >30，实际 ${model.atoms.length}`)
  assert.equal(warnings.length, 0)
})

test('识别无序 PART 分组', { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const { model } = parseRes(MOF)
  const cu = model.atoms.filter((a) => a.element === 'Cu')
  assert.equal(cu.length, 4, 'Cu 应有 4 个（两对无序）')
  assert.equal(cu[0].part, 1)
  assert.equal(cu[1].part, 2)
})

test('识别加氢 AFIX 组', { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const { model } = parseRes(MOF)
  const h = model.atoms.filter((a) => a.element === 'H')
  assert.ok(h.length > 10, `H 应 >10，实际 ${h.length}`)
  assert.ok(model.afixGroups.some((g) => g.type === 43), '应有芳香氢 AFIX 43')
  assert.ok(model.afixGroups.some((g) => g.type === 93), '应有甲基氢 AFIX 93')
})

test('解析 Q 峰列表', { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const { model } = parseRes(MOF)
  const q = model.atoms.filter((a) => a.isQpeak)
  assert.ok(q.length >= 10, `Q 峰应 >=10，实际 ${q.length}`)
  // Q1 峰高应为 0.87
  const q1 = q.find((a) => a.name === 'Q1')
  assert.ok(q1, '应有 Q1')
  assert.ok(Math.abs((q1!.height) - 0.87) < 0.01, `Q1 峰高应为 0.87，实际 ${q1!.height}`)
})

test('各向异性椭球解析', { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const { model } = parseRes(MOF)
  const aniso = model.atoms.filter((a) => a.uAniso !== null)
  assert.ok(aniso.length > 5, `各向异性原子应 >5，实际 ${aniso.length}`)
})

test('晶胞体积与晶格矩阵', { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const { model } = parseRes(MOF)
  const cell = model.cell!
  const vol = cellVolume(cell)
  assert.ok(vol > 5000 && vol < 25000, `立方体心晶胞体积应合理，实际 ${vol}`)
  const lat = buildLattice(cell)
  assert.equal(lat.matrix.length, 3)
  // 立方晶胞，a 沿 x
  assert.ok(Math.abs(lat.matrix[0][0] - cell.a) < 1e-6)
})

test('几何感知：Cu 最近邻（含 PBC）', { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const { model } = parseRes(MOF)
  const atoms = model.atoms.map((a) => ({ name: a.name, element: a.element, x: a.x, y: a.y, z: a.z }))
  const cu = atoms.find((a) => a.element === 'Cu')!
  const nb = nearestNeighbors(cu, atoms, model.cell!, { maxCount: 8, cutoff: 2.6 })
  assert.ok(nb.length > 0, 'Cu 应有配位近邻')
  // 无序对位原子（同一位置）可近到 <0.5；但应有真实配位键（1.5-2.6 Å）
  const realBonds = nb.filter((n) => n.dist > 1.4 && n.dist < 2.6)
  assert.ok(realBonds.length > 0, `Cu 应有真实配位键，实际近邻: ${nb.map((n) => n.dist.toFixed(3)).join(',')}`)
})

test('特殊位置识别', () => {
  assert.ok(isSpecialPosition({ x: 0, y: 0.5, z: 0 }))
  assert.ok(isSpecialPosition({ x: 1.0, y: 0.098, z: 0.4142 }))
  assert.ok(!isSpecialPosition({ x: 0.234, y: 0.567, z: 0.891 }))
})

test('菜单状态机：主菜单 → 求解', () => {
  const root = getMenu(OLEX2_MENU, 'root')
  assert.ok(root.options.length > 0)
  const sel = compileMenuSelection(OLEX2_MENU, 'root', 'solve')
  assert.equal(sel.command, 'solve')
  assert.equal(sel.next, 'refine')
})

test('菜单状态机：reap 需强制文件参数', () => {
  assert.throws(() => compileMenuSelection(OLEX2_MENU, 'root', 'reap'), /missing required param 'file'/)
  const sel = compileMenuSelection(OLEX2_MENU, 'root', 'reap', { file: 'x.res' })
  assert.match(sel.command, /reap x\.res -check_loaded=false/)
})

test('生成 INS：往返原子数一致 + ≤80 列', { skip: !HAS_SAMPLE && '真实数据夹具缺失' }, () => {
  const { model } = parseIns(MOF)
  const ins = generateIns(model)
  assert.ok(ins.length > 0)
  for (const line of ins.split('\n')) {
    assert.ok(line.length <= 80, `INS 行超 80 列: ${line}`)
  }
  const { model: model2 } = parseIns(ins)
  assert.equal(model2.atoms.length, model.atoms.length, '生成再解析原子数应一致')
})

test('decodeSof：OLEX2 +10 编码（特定位占率）解码正确', { skip: !hasFixture(PMMM_REL) && '真实数据夹具缺失' }, () => {
  // 真实 .res（Pmmm，含特定位）：11.0→1.0（普通位）、10.5→0.5、10.25→0.25、10.125→0.125
  const pm = readFixture(PMMM_REL)
  if (!pm) return // 夹具缺失：跳过
  const { model } = parseIns(pm)
  const get = (name: string) => model.atoms.find((a) => a.name === name)?.sof
  assert.equal(get('ZN01'), 0.125, 'Zn 特定位（0.5,1,1）占率应为 0.125')
  assert.equal(get('S002'), 0.25, 'S 特定位占率应为 0.25')
  assert.equal(get('N003'), 0.5, 'N 特定位占率应为 0.5')
  assert.equal(get('C009'), 1, 'C 普通位占率应为 1.0（11.0 解码）')
})

test('decodeSof：Cu-BTB 的 Cu（Im-3 特定位 + PART 无序）占率解码不改变原子数', { skip: !HAS_SAMPLE && '真实数据夹具缺失' }, () => {
  const { model } = parseIns(MOF)
  const cu = model.atoms.filter((a) => a.name.startsWith('CU'))
  assert.equal(cu.length, 4, 'Cu 应有 4 个')
  // Cu 特定位占率 0.125 已解码（不受 PART 影响，PART 用 0.5 覆盖逻辑在别处）
  assert.ok(cu.every((a) => a.sof <= 1), 'Cu 解码后占率应 ≤1（不再被 +10 放大）')
})

test('格栅约束：决策对象 → 合法 INS 片段', { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const { model } = parseIns(MOF)
  const { ins } = applyDecisions(model, [
    { kind: 'addH', to: 'C006', afix: 43 },
    { kind: 'addRestraint', type: 'DFIX', atoms: ['C01', 'C02'], value: 1.52 },
  ])
  assert.ok(ins.includes('AFIX 43'), '应含 AFIX 43 组')
  assert.ok(ins.includes('DFIX C01 C02 1.52'), '应含 DFIX 约束')
  assert.ok(ins.includes('END'))
})

test('格栅约束：非法 AFIX 被拒绝（编译器不猜）', () => {
  const { model } = parseIns(MOF)
  assert.throws(() => applyDecisions(model, [{ kind: 'setAfix', atom: 'C006', afix: 99 as never }]), /invalid AFIX '99'/)
})
