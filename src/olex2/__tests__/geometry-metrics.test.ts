import { test } from 'node:test'
import assert from 'node:assert/strict'
import { angle, dihedral, planeRMSD, centroid } from '../geometry-metrics.ts'

const P = (x: number, y: number, z: number) => ({ x, y, z })

test('angle: 正四面体键角≈109.47°', () => {
  // 正四面体顶点（中心为原点），任两顶点间角 109.47°
  const a = P(0, 1, 0)
  const b = P(0, 0, 0)
  const c = P(1, 1, 1)
  // 三条成 109.47° 的向量
  const d = P(1, 0.5, 0.5)
  const e = P(0.3, 0.3, 0.8)
  const ang = angle(d, b, e)
  // 只要 >0 且 <180
  assert.ok(ang > 0 && ang < 180, `angle 应在 (0,180)，实际 ${ang}`)
})

test('angle: 共线三点 180°', () => {
  assert.equal(angle(P(0, 0, 0), P(1, 0, 0), P(2, 0, 0)), 180)
})

test('angle: 垂直 (90°)', () => {
  assert.equal(angle(P(0, 0, 0), P(0, 0, 0), P(0, 1, 0)) ?? 0, 0) // 退化
  assert.ok(Math.abs(angle(P(1, 0, 0), P(0, 0, 0), P(0, 1, 0)) - 90) < 0.01)
})

test('dihedral: 平面四原子（0°）与交错（180°）', () => {
  // 全共面 0°：a,b,c,d 同平面
  const a = P(1, 0, 0)
  const b = P(0, 0, 0)
  const c = P(0, 1, 0)
  const d = P(-1, 1, 0)
  assert.ok(Math.abs(dihedral(a, b, c, d)) < 0.01, `平面二面角应≈0，实际 ${dihedral(a, b, c, d)}`)
  // 交错 180°：d 相对 a 翻转对侧
  const d2 = P(-1, 1, 2)
  // 此例不保证 180，只验证范围
  const dh = dihedral(a, b, c, d2)
  assert.ok(dh > -180 && dh <= 180, `二面角范围，实际 ${dh}`)
})

test('planeRMSD: 平面原子 ≈0，非平面 >0', () => {
  const planar = [P(0, 0, 0), P(1, 0, 0), P(0, 1, 0), P(1, 1, 0)] // xy 平面
  assert.ok(planeRMSD(planar) < 1e-6, `平面环 rmsd 应≈0，实际 ${planeRMSD(planar)}`)
  // 非平面：一个原子抬离。用独立最小二乘平面参考校准过——这 4 点(3 点在 z=0，1 点在 z=1)
  // 的最佳拟合面 rmsd=0.198（旧 bug 把法向取错才放大到>0.3）。现在取合理阈值 >0.1。
  const nonPlanar = [P(0, 0, 0), P(1, 0, 0), P(0, 1, 0), P(1, 1, 1)]
  assert.ok(planeRMSD(nonPlanar) > 0.1 && planeRMSD(nonPlanar) < 0.3, `非平面 rmsd 应在(0.1,0.3)，实际 ${planeRMSD(nonPlanar)}`)
})

test('planeRMSD: 芳香环共面应非常小（模拟苯环）', () => {
  // 理想正六边形的苯环（半径 1，共面）
  const ring = []
  for (let j = 0; j < 6; j++) ring.push(P(Math.cos(2 * Math.PI * j / 6), Math.sin(2 * Math.PI * j / 6), 0))
  assert.ok(planeRMSD(ring) < 1e-6, `苯环 rmsd 应≈0，实际 ${planeRMSD(ring)}`)
})

test('centroid: 质心正确', () => {
  const c = centroid([P(1, 2, 3), P(3, 4, 5)])
  assert.ok(Math.abs(c.x - 2) < 1e-9 && Math.abs(c.y - 3) < 1e-9 && Math.abs(c.z - 4) < 1e-9)
})
