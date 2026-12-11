import { test } from 'node:test'
import assert from 'node:assert/strict'
import { calcRingPucker } from '../pucker.ts'

const P = (x: number, y: number, z: number) => ({ x, y, z })

/** 理想正六边形（半径 1），平面 */
function planarRing(): { x: number; y: number; z: number }[] {
  return Array.from({ length: 6 }, (_, j) => P(Math.cos((2 * Math.PI * j) / 6), Math.sin((2 * Math.PI * j) / 6), 0))
}

/** 椅式：正六边形 + 交替上下位移 */
function chairRing(v = 0.45): { x: number; y: number; z: number }[] {
  return planarRing().map((p, j) => P(p.x, p.y, j % 2 === 0 ? v : -v))
}

/** 船式：q2 主导（θ≈90°）—— 两侧翘起构造 */
function boatRing(v = 0.45): { x: number; y: number; z: number }[] {
  const z = [v, v, -v, -v, v, -v]  // 使 q2 主导
  return planarRing().map((p, j) => P(p.x, p.y, z[j]))
}

/** 非平面扭曲环 */
function distortedRing(): { x: number; y: number; z: number }[] {
  return planarRing().map((p, j) => P(p.x, p.y, (j % 3) * 0.2 - 0.2))
}

test('pucker: 平面环 Q≈0 → planar', () => {
  const r = calcRingPucker(planarRing())
  assert.ok(r.Q < 0.05, `平面环 Q 应≈0，实际 ${r.Q.toFixed(3)}`)
  assert.equal(r.conformation, 'planar')
  assert.ok(r.confidence >= 0.9)
})

test('pucker: 椅式 q2≈0、q3 主导、θ≈0/180', () => {
  const r = calcRingPucker(chairRing())
  // 椅式特征：q2≈0（q3 主导）
  assert.ok(r.q2 < 0.05, `椅式 q2 应≈0，实际 ${r.q2.toFixed(3)}`)
  assert.ok(Math.abs(r.q3) / r.Q > 0.8, `椅式 |q3|/Q 应>0.8，实际 ${(Math.abs(r.q3) / r.Q).toFixed(3)}`)
  // θ 靠近 0 或 180
  assert.ok(r.theta < 20 || r.theta > 160, `椅式 θ 应靠近 0/180，实际 ${r.theta.toFixed(1)}`)
  assert.equal(r.conformation, 'chair')
})

test('pucker: 船式 q2 主导、θ≈90', () => {
  const r = calcRingPucker(boatRing())
  // 船式：q2 主导
  assert.ok(Math.abs(r.q2) / r.Q > 0.5, `船式 |q2|/Q 应>0.5，实际 ${(Math.abs(r.q2) / r.Q).toFixed(3)}`)
  // θ 靠近 90
  assert.ok(Math.abs(r.theta - 90) < 40, `船式 θ 应靠近 90，实际 ${r.theta.toFixed(1)}`)
  // 船式构象（boat 或 twist-boat）
  assert.ok(['boat', 'twist-boat'].includes(r.conformation), `船式应是 boat/twist-boat，实际 ${r.conformation}`)
})

test('pucker: 非平面扭曲环 < 平面置信度（不是 planar）', () => {
  const r = calcRingPucker(distortedRing())
  assert.notEqual(r.conformation, 'planar', '扭曲环不应是 planar')
})

test('pucker: 五元环（envelope/twist）', () => {
  // 五元环平面基
  const five = Array.from({ length: 5 }, (_, j) => P(Math.cos((2 * Math.PI * j) / 5), Math.sin((2 * Math.PI * j) / 5), 0))
  // 折叠一个原子（envelope 倾向）
  const env = five.map((p, j) => (j === 0 ? P(p.x, p.y, 0.5) : p))
  const r = calcRingPucker(env)
  assert.ok(['envelope', 'twist'].includes(r.conformation), `五元环应 envelope/twist，实际 ${r.conformation}`)
  // 平面五元环
  const flat = calcRingPucker(five)
  assert.equal(flat.conformation, 'planar')
})
