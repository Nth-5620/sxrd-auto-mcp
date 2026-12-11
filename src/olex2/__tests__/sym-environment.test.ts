import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzeFocus, renderFocusSummary, focusCoordinateList, mergeDisorderSites } from '../sym-environment.ts'

const CUBTB_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fixtures-private', 'cu-btb-chem47.res')
// 真实数据夹具不随源码公开；缺失时 CUBTB 为空串，依赖它的测试跳过
const HAS_CUBTB = existsSync(CUBTB_PATH)
const SKIP = { skip: !HAS_CUBTB && '真实数据夹具缺失（fixtures-private/）' }
const CUBTB = HAS_CUBTB ? readFileSync(CUBTB_PATH, 'utf-8') : ''

test('mergeDisorderSites：合并几乎重合的 PART 拆分位点', SKIP, () => {
  const atoms = [
    { name: 'CU1A', element: 'Cu', x: 0.5, y: 0.3667, z: 0.5, part: 1, sof: 0.125 },
    { name: 'CU1B', element: 'Cu', x: 0.5, y: 0.3663, z: 0.5, part: 2, sof: 0.125 },
    { name: 'CU2A', element: 'Cu', x: 0.5, y: 0.2676, z: 0.5, part: 1, sof: 0.125 },
    { name: 'CU2B', element: 'Cu', x: 0.5, y: 0.2664, z: 0.5, part: 2, sof: 0.125 },
    { name: 'O1', element: 'O', x: 0.4, y: 0.3, z: 0.5, part: 0, sof: 1 },
  ]
  const merged = mergeDisorderSites(atoms)
  // CU1A/CU1B → 1 位点；CU2A/CU2B → 1 位点；O1 独立 → 共 3 位点
  assert.equal(merged.length, 3, `应归并成 3 位点，实际 ${merged.length}`)
  const cuCount = merged.filter((a) => a.element === 'Cu').length
  assert.equal(cuCount, 2, '两个 Cu 位点（对应两对拆分）')
})

test('analyzeFocus：Cu-BTB CU1A 焦点 = Cu2 桨轮轴（单一金属键 2.65Å，无幻键）', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'CU1A')
  assert.equal(env.element, 'Cu')
  // 金属成键：无序归并后只剩一个真正的 Cu 伙伴（Cu2A），无拆分位点（0.009Å 幻键）
  assert.equal(env.metalBonds.length, 1, `应只有 1 个金属键（Cu2 轴），实际 ${env.metalBonds.length}`)
  const cu2 = env.metalBonds[0]
  assert.ok(cu2.dist > 2.5 && cu2.dist < 3.0, `Cu-Cu 应为桨轮轴 ~2.65Å，实际 ${cu2.dist}`)
  // 无幻键（<0.4Å）
  assert.ok(env.metalBonds.every((m) => m.dist > 0.4), '金属键不应含拆分伪键')
})

test('analyzeFocus：Cu-BTB CU2A 焦点对称（Cu2 轴）', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'CU2A')
  assert.equal(env.element, 'Cu')
  assert.equal(env.metalBonds.length, 1)
  assert.ok(env.metalBonds[0].dist > 2.5 && env.metalBonds[0].dist < 3.0)
})

test('analyzeFocus：配位球含真实金属配体（O/N），剔除骨架 C/H 噪声', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'CU1A')
  // 配位近邻应为真实配体（O/N），不含 2.8Å+ 的骨架 C/H 次要接触（coordCutoff 收紧）
  const near = env.neighbors.filter((n) => n.dist < 2.6)
  assert.ok(near.length >= 1, '应有配位近邻')
  for (const n of near) {
    assert.notEqual(n.element, 'H', `不应把 H 当配体: ${n.id}@${n.dist}`)
  }
})

test('renderFocusSummary：输出可读文本摘要', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'CU1A')
  const s = renderFocusSummary(env)
  assert.ok(s.includes('Focus CU1A'), '摘要应含焦点名')
  assert.ok(s.includes('Metal bonds'), '应有金属成键段')
})

test('analyzeFocus：clusterSphere 分级（第一配位球 vs 簇/骨架球）', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'CU1A')
  // 默认 clusterRadius（金属 3.5Å）应包含更多原子（含对称等效配体/金属伙伴/Q 峰），
  // 而非只含第一配位球（CN=2）。
  assert.ok(env.clusterSphere.length > env.cn, `clusterSphere(${env.clusterSphere.length}) 应大于第一配位球(${env.cn})`)
  // 簇球应包含 Cu₂ 桨轮的金属伙伴（CU2A），这是成簇的关键，而不只是配体
  const cu2 = env.clusterSphere.find((n) => n.element === 'Cu')
  assert.ok(cu2, '簇球应含金属伙伴')
  // 簇球半径字段已暴露
  assert.equal(env.clusterRadius, 3.5)
})

test('analyzeFocus：可调 clusterRadius（放大看完整桨轮）', SKIP, () => {
  const small = analyzeFocus(CUBTB, 'CU1A', { clusterRadius: 2.6 })
  const large = analyzeFocus(CUBTB, 'CU1A', { clusterRadius: 3.5 })
  // 更大半径应覆盖更多原子（或至少不少）
  assert.ok(large.clusterSphere.length >= small.clusterSphere.length, '更大的 clusterRadius 应含 ≥ 更多原子')
  // 第一配位球（CN）不受簇球半径影响 —— 分离截断仍给出直接键
  assert.equal(large.cn, small.cn, '第一配位球 CN 不应随 clusterRadius 改变')
})

test('analyzeFocus：非金属焦点默认簇球较小、不含配位多面体评估', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'C006')  // 非金属 C
  // 非金属默认 clusterRadius=3.2
  assert.equal(env.clusterRadius, 3.2)
  // 非金属的配位球不应含金属伙伴当作"配位近邻"（金属走 metalBonds 分支）
  assert.ok(!env.neighbors.some((n) => n.element === 'Cu'), '非金属配位球不应含 Cu')
})

test('analyzeFocus：FocusNeighbor 带 PBC 最近镜像直角坐标（cart）且与 dist 自洽', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'CU1A')
  const coordOf = (id: string) => env.neighbors.find((n) => n.id === id) ?? env.clusterSphere.find((n) => n.id === id)
  // 每个焦点邻居都有 cart（PBC 最近镜像）
  const cu2 = coordOf('CU2A')
  assert.ok(cu2, '簇球应含 CU2A')
  assert.ok(cu2.cart, 'FocuseNeighbor 应有 cart 直角坐标')
  // cart 与 dist 自洽：|cart(focus) - cart(nb)| ≈ nb.dist（同镜像）
  const d = Math.hypot(env.cart.x - cu2.cart.x, env.cart.y - cu2.cart.y, env.cart.z - cu2.cart.z)
  assert.ok(Math.abs(d - cu2.dist) < 0.01, `cart 复算距离 ${d.toFixed(3)} 应与 dist=${cu2.dist.toFixed(3)} 一致`)
})

test('focusCoordinateList：汇总所涉原子/Q峰坐标（含焦点自身、按距离升序、按镜像去重）', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'CU1A')
  const rows = focusCoordinateList(env)
  // 含焦点自身（dist=0）
  const focusRow = rows.find((r) => r.id === 'CU1A')
  assert.ok(focusRow, '坐标列表应含焦点自身')
  assert.equal(focusRow.dist, 0)
  // 含 Q 峰（Q11 近邻）
  assert.ok(rows.some((r) => r.id === 'Q11' && r.isQpeak), '坐标列表应含近邻 Q 峰 Q11')
  // 去重按「镜像」（id+坐标）而非按 id：同一标签的不同对称镜像是物理上不同的原子
  //（特殊位置/桥连配体，真实事故 p-connectivity：旧按标签去重使 CN 欠计），允许重复 id
  const keys = rows.map((r) => `${r.id}|${r.frac.x.toFixed(3)},${r.frac.y.toFixed(3)},${r.frac.z.toFixed(3)}`)
  assert.equal(new Set(keys).size, keys.length, '坐标列表不应有重复镜像（id+坐标）')
  // 升序（焦点 dist=0 在最前）
  assert.ok(rows.every((r, i) => i === 0 || r.dist >= rows[i - 1].dist), '坐标列表应按距离升序')
})

test('renderFocusSummary：默认含坐标数组段（含 frac/cart/dist），可关闭', SKIP, () => {
  const env = analyzeFocus(CUBTB, 'CU1A')
  const s = renderFocusSummary(env)
  assert.ok(s.includes('Coordinates (Å, PBC-nearest image'), '摘要应含坐标数组段')
  assert.ok(s.includes('cart=('), '坐标行应含 cart')
  // 可关闭（纯环境摘要）
  const s2 = renderFocusSummary(env, { withCoords: false })
  assert.ok(!s2.includes('Coordinates (Å, PBC-nearest image'), '传入 withCoords:false 应隐藏坐标段')
})
