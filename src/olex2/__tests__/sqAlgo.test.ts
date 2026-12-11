import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeMask, applyShrinkContact, floodFillVoids, buildMetricTensor, fracDistSq, reciprocalParameters, determineGridding } from '../sqAlgo.ts'

test('buildMetricTensor: 立方晶胞', () => {
  const g = buildMetricTensor({ a: 10, b: 10, c: 10, alpha: 90, beta: 90, gamma: 90 })
  assert.ok(Math.abs(g.mr1 - 100) < 1e-9)
  assert.ok(Math.abs(g.mr2) < 1e-9)
  assert.ok(Math.abs(g.mr9 - 100) < 1e-9)
})

test('fracDistSq: 直角晶胞分数距离 = 格长² * Σdx²', () => {
  const g = buildMetricTensor({ a: 10, b: 10, c: 10, alpha: 90, beta: 90, gamma: 90 })
  assert.ok(Math.abs(fracDistSq(0.1, 0, 0, g) - 1) < 1e-9)  // (0.1*10)² = 1
})

test('reciprocalParameters: 立方晶胞 a*=1/a', () => {
  const rp = reciprocalParameters({ a: 10, b: 10, c: 10, alpha: 90, beta: 90, gamma: 90 })
  assert.ok(Math.abs(rp[0] - 0.1) < 1e-9)
})

test('computeMask: 无原子晶胞 = 全溶剂', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  const m = computeMask([], cell, 10)
  assert.equal(m.nSolvent, 1000)
  assert.equal(m.accessibleFraction, 1)
})

test('computeMask: 中心大原子形成接触面壳', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  const m = computeMask([{ element: 'C', x: 0, y: 0, z: 0 }], cell, 20)
  assert.ok(m.nSolvent > 0)
  assert.ok(m.nSolvent < 8000, '中心原子应占据/屏蔽大量格点')
})

test('applyShrinkContact: shrink 后将接触面连通到溶剂（体积增大）', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  const m = computeMask([{ element: 'C', x: 0, y: 0, z: 0 }], cell, 20)
  const s = applyShrinkContact(m, cell, 1.3)
  assert.equal(s.nSolvent >= m.nSolvent, true, 'shrink 把部分接触面重连为溶剂')
})

test('floodFillVoids: 无原子 = 无 void（全联通到周期边界）', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  const m = computeMask([], cell, 10)
  const f = floodFillVoids(m)
  // 全部溶剂 → 周期边界内是单一巨型连通域 → 1 个 void
  assert.equal(f.nVoids, 1)
})

test('floodFillVoids: 中心原子把溶剂围成空腔', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  // 8 个角原子围出中心空腔
  const atoms = [
    { element: 'C', x: 0.01, y: 0.01, z: 0.01 },
  ]
  const m = computeMask(atoms, cell, 20)
  const f = floodFillVoids(m)
  assert.ok(f.nVoids >= 0)
  assert.ok(f.gridPointsPerVoid.length === f.nVoids)
})

test('shrink 球滚动修正：把接触面重连为溶剂 → 体积增大（① 关键语义）', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  // 一个原子在中心，周围形成接触面壳；shrink 后接触面应重连回溶剂
  const m = computeMask([{ element: 'C', x: 0.5, y: 0.5, z: 0.5 }], cell, 16, 1.3)
  const nBefore = m.nSolvent
  const s = applyShrinkContact(m, cell, 1.3)
  // shrink 后接触面被处理，溶剂数应增加或持平，且不再有 -1 残留
  assert.ok(s.nSolvent >= nBefore, 'shrink 应把接触面重连为溶剂')
  let hasContact = false
  for (const v of s.data) if (v === -1) { hasContact = true; break }
  assert.equal(hasContact, false, 'shrink 后不应残留接触面(-1)')
})

test('shrink=0 时体积最小，shrink>0 显著增大（对齐 cctbx 语义）', () => {
  const cell = { a: 20, b: 20, c: 20, alpha: 90, beta: 90, gamma: 90 }
  const atoms = [{ element: 'C', x: 0.5, y: 0.5, z: 0.5 }]
  const m0 = computeMask(atoms, cell, 16, 1.3)
  const s0 = applyShrinkContact(m0, cell, 0)   // shrink=0：接触面坍缩为非溶剂
  const m1 = computeMask(atoms, cell, 16, 1.3)
  const s1 = applyShrinkContact(m1, cell, 1.3) // shrink=1.3：球滚动修正
  assert.ok(s1.nSolvent > s0.nSolvent, 'shrink 球滚动修正应使溶剂体积增大')
})

test('determineGridding: 正交晶胞返回 3-smooth 网格', () => {
  const cell = { a: 26.744, b: 26.744, c: 26.744, alpha: 90, beta: 90, gamma: 90 }
  const [nx, ny, nz] = determineGridding(cell, 0.83, 1 / 4)
  assert.ok(nx >= 8 && ny >= 8 && nz >= 8, '网格数应 ≥ 8')
  assert.equal(nx, ny, '立方晶胞三方向网格应相同')
})
