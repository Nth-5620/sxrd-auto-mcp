import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyCoordination, classifyRing, classifyFragment, classifyCarboxyl } from '../shape-classify.ts'
import { CARBOXYL } from '../fragment-metric.ts'

const P = (x: number, y: number, z: number) => ({ x, y, z })

/** 理想八面体配体（中心原点，6 顶点，绕 z 有 C4） */
function octaLigands() {
  return [P(1,0,0), P(-1,0,0), P(0,1,0), P(0,-1,0), P(0,0,1), P(0,0,-1)]
}

test('classifyCoordination: 理想八面体高对称 → 置信度高、C4 或高对称点群', () => {
  const r = classifyCoordination(P(0,0,0), octaLigands())
  assert.ok(r.mode === 'centered')
  // 八面体有 C4/C2 等对称；最匹配应是 C4 或 C2（值最小）
  const minV = Math.min(...Object.values(r.csomByGroup))
  assert.ok(r.csomByGroup['C4'] < 0.5 || r.csomByGroup['C2'] < 0.5, `八面体应有 C4/C2 高对称，实际 ${JSON.stringify(r.csomByGroup)}`)
  assert.ok(minV < 0.5, `最匹配 CSoM 应小，实际 ${minV.toFixed(3)}`)
})

test('classifyCoordination: 扭曲八面体 → 对称性置信度下降', () => {
  const dist = octaLigands()
  dist[0] = P(1.5, 0, 0)  // +x 拉长（破坏 C4 对称）
  const ideal = classifyCoordination(P(0,0,0), octaLigands())
  const r = classifyCoordination(P(0,0,0), dist)
  assert.ok(r.csomByGroup['C4'] > ideal.csomByGroup['C4'], `扭曲后 C4 CSoM 应增大（${r.csomByGroup['C4'].toFixed(3)} vs ${ideal.csomByGroup['C4'].toFixed(3)}）`)
})

test('classifyCoordination: 返回配位数与最佳点群', () => {
  const r = classifyCoordination(P(0,0,0), octaLigands())
  assert.equal(r.cn, 6)
  assert.ok(Number.isFinite(r.confidence) && r.confidence > 0 && r.confidence <= 1)
})

test('classifyRing: 平面六元环 → planar 高置信', () => {
  const ring = []
  for (let j = 0; j < 6; j++) ring.push(P(Math.cos(2*Math.PI*j/6), Math.sin(2*Math.PI*j/6), 0))
  const r = classifyRing(ring)
  assert.equal(r.kind, 'ring')
  assert.equal(r.conformation, 'planar')
  assert.ok(r.confidence >= 0.9, '平面环置信应高')
})

test('classifyRing: 椅式环己烷 → chair', () => {
  const ring = []
  for (let j = 0; j < 6; j++) ring.push(P(Math.cos(2*Math.PI*j/6), Math.sin(2*Math.PI*j/6), j%2===0?0.45:-0.45))
  const r = classifyRing(ring)
  assert.equal(r.conformation, 'chair')
})

test('classifyFragment: 理想羧基高置信', () => {
  const ca = P(0,0,0)
  const oDouble = P(1.23,0,0)
  const rad = 120 * Math.PI / 180
  const oSingle = P(1.43*Math.cos(rad), 1.43*Math.sin(rad), 0)
  const r = classifyFragment([ca, oDouble, oSingle], CARBOXYL, 'carboxyl')
  assert.equal(r.mode, 'acyclic')
  assert.equal(r.fragmentType, 'carboxyl')
  assert.ok(r.confidence > 0.9, `理想羧基置信应>0.9，实际 ${r.confidence.toFixed(3)}`)
  assert.ok(r.bondDev < 0.01 && r.angleDev < 0.5)
})

test('classifyCarboxyl: 便捷封装', () => {
  const ca = P(0,0,0)
  const oDouble = P(1.23,0,0)
  const rad = 120*Math.PI/180
  const oSingle = P(1.43*Math.cos(rad), 1.43*Math.sin(rad), 0)
  const r = classifyCarboxyl(ca, oDouble, oSingle)
  assert.equal(r.fragmentType, 'carboxyl')
  assert.ok(r.confidence > 0.9)
})
