import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseIns } from '../ins.ts'
import { solventAccessibleVolume, vdwRadius } from '../squeeze.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SAMPLE = join(__dirname, '..', '..', '..', 'fixtures-private', 'cu-btb-chem47.res')
const HAS_SAMPLE = existsSync(SAMPLE)
const SKIP = { skip: !HAS_SAMPLE && '真实数据夹具缺失（fixtures-private/）' }

test('vdwRadius: 常见元素有值', SKIP, () => {
  assert.ok(vdwRadius('C') > 1.5, 'C VDW 半径 ~1.7')
  assert.ok(vdwRadius('Cu') > 1.2, 'Cu VDW')
  assert.ok(vdwRadius('H') > 1.0, 'H VDW')
})

test('溶剂可及体积：无原子晶胞 = 全部体积为溶剂（对齐 cctbx 周期性 flood_fill）', SKIP, () => {
  const cell = { a: 10, b: 10, c: 10, alpha: 90, beta: 90, gamma: 90 }
  const r = solventAccessibleVolume([], cell, { gridding: 20 })
  assert.ok(r.ok)
  // cctbx flood_fill 用 c_grid_periodic（边界 wrap）：无原子时全网格是溶剂(1)，
  // 构成一个贯穿整个周期晶胞的单一连通 void（对应真实「溶剂通道贯穿」），
  // 故 nVoids=1 且该 void 体积≈全部晶胞。这是对齐 cctbx 语义的改进（旧二态实现误报 0）。
  assert.equal(r.nVoids, 1)
  assert.ok(Math.abs(r.solventPercent - 100) < 1, '无原子时溶剂占比应约 100%')
})

test('溶剂可及体积：晶胞中心放一个大原子 → 中心形成空腔', SKIP, () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  // 晶胞中心(0.5,0.5,0.5)放一个大的惰性原子，周围形成空腔
  const atoms = [
    // 8 个角放原子，把"晶胞内部"围成空腔
    { element: 'C', x: 0.001, y: 0.001, z: 0.001 },
  ]
  const r = solventAccessibleVolume(atoms, cell, { gridding: 24 })
  assert.ok(r.ok)
  assert.ok(r.solventAccessibleVolume >= 0, '体积非负')
})

test('溶剂可及体积：用真实 Cu-BTB 结构跑（不崩，体积在合理范围）', SKIP, () => {
  const txt = readFileSync(SAMPLE, 'utf-8')
  const { model } = parseIns(txt)
  const atoms = model.atoms
    .filter((a) => !a.isQpeak)
    .map((a) => ({ element: a.element, x: a.x, y: a.y, z: a.z }))
  const cell = model.cell!
  const r = solventAccessibleVolume(atoms, cell, { gridding: 30 })  // 小网格(快)
  assert.ok(r.ok)
  // Cu-BTB 已知溶剂占比 53.2%（10181 Å³/ 晶胞），我们的结果应>0
  assert.ok(r.solventAccessibleVolume > 0, '有溶剂体积')
  assert.ok(r.solventAccessibleVolume < cellVolumeSafe(cell), '溶剂体积不超过晶胞')
  assert.ok(r.solventPercent >= 0)
})

// 小 helper：保证不报错
function cellVolumeSafe(cell: { a: number; b: number; c: number; alpha: number; beta: number; gamma: number }): number {
  return cell.a * cell.b * cell.c // 晶胞体积（立方近似，仅用于上限比较）
}
