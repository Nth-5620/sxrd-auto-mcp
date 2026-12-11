import { test } from 'node:test'
import assert from 'node:assert/strict'
import { internalConfidence, carboxylConfidence, CARBOXYL } from '../fragment-metric.ts'

const P = (x: number, y: number, z: number) => ({ x, y, z })

/** 理想羧基：C 在原点，=O 沿+x (1.23)，-O 从 O=C-O 120°，共面（z=0）。
 * =O 在 (1.23,0,0)，-O 在 120°：x=1.43·cos(120°+180°)... 以 C 为原点布两个氧。 */
function idealCarboxyl() {
  const ca = P(0, 0, 0)
  const oDouble = P(1.23, 0, 0)      // C=O，长 1.23，沿 0°
  // C-O 单键 1.43，O=C-O 角 120° → oSingle 在 120° 方向（相对 C=O）
  const rad = (120 * Math.PI) / 180
  const oSingle = P(1.43 * Math.cos(rad), 1.43 * Math.sin(rad), 0)
  return { ca, oDouble, oSingle }
}

test('carboxylConfidence: 理想羧基高置信度', () => {
  const { ca, oDouble, oSingle } = idealCarboxyl()
  const r = carboxylConfidence(ca, oDouble, oSingle)
  assert.ok(r.confidence > 0.9, `理想羧基置信度应>0.9，实际 ${r.confidence.toFixed(3)}`)
  assert.ok(r.bondDev < 0.01, `键长偏差应≈0，实际 ${r.bondDev.toFixed(3)}`)
  assert.ok(r.angleDev < 0.5, `键角偏差应≈0，实际 ${r.angleDev.toFixed(3)}`)
  assert.ok(r.planeDev < 0.05, `平面性应≈0，实际 ${r.planeDev.toFixed(3)}`)
})

test('carboxylConfidence: 拉开 C=O 到 1.5 → 置信度下降', () => {
  const c = idealCarboxyl()
  const dist = { ...c, oDouble: P(1.5, 0, 0) }  // C=O 拉长 0.27
  const r = carboxylConfidence(dist.ca, dist.oDouble, dist.oSingle)
  assert.ok(r.confidence < 0.9, `拉长 C=O 后置信度应下降，实际 ${r.confidence.toFixed(3)}`)
  assert.ok(r.bondDev > 0.1, `键长偏差应>0.1，实际 ${r.bondDev.toFixed(3)}`)
})

test('carboxylConfidence: 共面性破坏 → 平面性偏差>0 且低置信（用第4原子 extra 测平面）', () => {
  // 羧基本体 C0,=O,-O 只有 3 原子，任何 3 点恒共面，测不出平面性破坏（H3 修复前靠 planeRMSD 的假值才>0.3）。
  // 正确做法：加一个与羧基共面的邻接 C（extra），把它抬离平面 → 只破坏平面性，键长/键角不变。
  const c = idealCarboxyl()  // ca=(0,0,0), oDouble=(1.23,0,0), oSingle=(-0.715,1.238,0) 共面于 z=0
  // 邻接 C 放在共面位置（连到 C0，沿 +x 附近），此时 4 原子共面 → planeDev 应≈0
  const extraPlanar = P(1.5, 0, 0)
  const rPlanar = carboxylConfidence(c.ca, c.oDouble, c.oSingle, extraPlanar)
  assert.ok(rPlanar.planeDev < 0.05, `共面羧基(含邻接) planeDev 应≈0，实际 ${rPlanar.planeDev.toFixed(3)}`)
  assert.ok(rPlanar.confidence > 0.9, `共面羧基应高置信，实际 ${rPlanar.confidence.toFixed(3)}`)
  // 把邻接 C 抬离平面（z=1.0）→ 4 原子不再共面 → planeDev 明显增大、置信度下降。
  // 最佳拟合面会被其它原子"拉扯"，故 planeDev<1（实测 0.237），用 >0.2 判非平面。
  const extraOut = P(1.5, 0, 1.0)
  const rOut = carboxylConfidence(c.ca, c.oDouble, c.oSingle, extraOut)
  assert.ok(rOut.planeDev > 0.2, `抬离平面的邻接 C 应使 planeDev >0.2，实际 ${rOut.planeDev.toFixed(3)}`)
  assert.ok(rOut.confidence < rPlanar.confidence, `非平面羧基置信度应下降，实际 ${rOut.confidence.toFixed(3)}`)
})

test('internalConfidence: 键角严重偏离 → 低置信', () => {
  // 用 90° 而非 120°（O=C-O 严重偏）
  const ca = P(0, 0, 0)
  const oDouble = P(1.23, 0, 0)
  const oSingle = P(1.43, 0, 0)  // 夹角 0° 而非 120°（严重错）
  const r = internalConfidence([ca, oDouble, oSingle], CARBOXYL)
  assert.ok(r.angleDev > 40, `键角偏差应>40，实际 ${r.angleDev.toFixed(1)}`)
  assert.ok(r.confidence < 0.5, `键角严重偏离置信度应<0.5，实际 ${r.confidence.toFixed(3)}`)
})

test('internalConfidence: 空/超界索引稳健（不抛）', () => {
  const r = internalConfidence([P(0,0,0), P(1,0,0)], CARBOXYL)  // 只有2原子
  assert.ok(Number.isFinite(r.confidence), '缺原子应返回有限值')
})
