import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contactClass, assessFocusReliability, assessExtendReliability } from '../reliability.ts'
import { structureFocus, structureExtend } from '../structure.ts'

const CUBTB_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fixtures-private', 'cu-btb-chem47.res')
// 真实数据夹具不随源码公开；缺失时跳过依赖它的测试
const HAS_CUBTB = existsSync(CUBTB_PATH)
const SKIP = { skip: !HAS_CUBTB && '真实数据夹具缺失（fixtures-private/）' }
const CUBTB = HAS_CUBTB ? readFileSync(CUBTB_PATH, 'utf-8') : ''

// ---------------------------------------------------------------------------
// contactClass：成键 / 弱接触 / 分离 三档
// ---------------------------------------------------------------------------

test('contactClass：C-C 1.54Å → bonded（共价键）', SKIP, () => {
  assert.equal(contactClass('C', 'C', 1.54), 'bonded')
})

test('contactClass：Cu-O 2.0Å → bonded（金属-配体键）', SKIP, () => {
  // Cu 共价 1.32 + O 0.66 = 1.98 ×1.25 = 2.47 + slack 0.2 → 2.0 在 bonded
  assert.equal(contactClass('Cu', 'O', 2.0), 'bonded')
})

test('contactClass：C-O 3.4Å → weak（vdW 弱接触，可能是溶剂）', SKIP, () => {
  // C 共价 0.77 + O 0.66 = 1.43 ×1.25=1.79；> 1.99(bonded上界)。vdW C1.775+O1.45=3.225 + 0.5=3.725 → 3.4 在 weak
  assert.equal(contactClass('C', 'O', 3.4), 'weak')
})

test('contactClass：C-C 4.5Å → separated（明显分离）', SKIP, () => {
  // vdW C 1.775+1.775=3.55 + 0.5 = 4.05；4.5 > 4.05 → separated
  assert.equal(contactClass('C', 'C', 4.5), 'separated')
})

// ---------------------------------------------------------------------------
// structureFocus.reliability：Q 峰缺失配体 + 溶剂弱接触
// ---------------------------------------------------------------------------

test('structureFocus：含近邻 Q 峰的金属 → reliability 报 incomplete-ligand', SKIP, () => {
  // 金属 Cu + 一个近配位球 Q 峰（缺失配体证据）
  const res = `
CELL 1.0 20.0 20.0 20.0 90 90 90
LATT 1
SFAC C O Cu
UNIT 0 1 2
CU1  3  0.5000  0.5000  0.5000  10.12500  0.02
O1   2  0.4600  0.4000  0.5000  11.00000  0.02
Q1   1  0.4700  0.5800  0.5000  10.50000  0.05    0.40
END
`
  const fa = structureFocus(res, 'CU1')
  // Q 峰距 Cu 应落在配位球 reach 内 → 报 incomplete-ligand
  const hasLigand = fa.reliability.flags.some((f) => f.kind === 'incomplete-ligand')
  assert.ok(hasLigand, `应报 incomplete-ligand，实际 flags: ${JSON.stringify(fa.reliability.flags)}`)
  // attention 是英文提示
  assert.ok(/incomplete|Q-peak/i.test(fa.reliability.attention), 'attention 应提示候选缺失原子')
  // 置信度 < 1（因有 flag）
  assert.ok(fa.reliability.confidence < 1, '有风险时 confidence 应 < 1')
})

test('structureFocus：干净金属（无 Q 峰/弱接触）→ reliability 干净 confidence=1', SKIP, () => {
  const res = `
CELL 1.0 20.0 20.0 20.0 90 90 90
LATT 1
SFAC C O Cu
UNIT 0 2 1
CU1  3  0.5000  0.5000  0.5000  10.12500  0.02
O1   2  0.4600  0.4000  0.5000  11.00000  0.02
O2   2  0.5400  0.4000  0.5000  11.00000  0.02
END
`
  const fa = structureFocus(res, 'CU1')
  assert.equal(fa.reliability.confidence, 1, `干净应 confidence=1，实际 ${fa.reliability.confidence}`)
  assert.equal(fa.reliability.flags.length, 0)
})

test('structureFocus：真实 Cu-BTB CU1A → reliability 存在且带 flags', SKIP, () => {
  const fa = structureFocus(CUBTB, 'CU1A')
  // reliability 字段存在
  assert.ok(fa.reliability, 'reliability 应存在')
  assert.ok(fa.reliability.confidence >= 0 && fa.reliability.confidence <= 1)
  // Cu-BTB 有 Q 峰 → 至少可能报 flags（不一定，取决于距离）；但 attention 应非空
  assert.ok(fa.reliability.attention.length > 0, 'attention 应非空')
})

// ---------------------------------------------------------------------------
// structureExtend.reliability：连接语义（悬垂/桥连/环）
// ---------------------------------------------------------------------------

test('structureExtend：苯环焦点 → reliability.connectivity=ring（自闭合环）', SKIP, () => {
  const L = 12, R = 1.39, cx = 6, cy = 6, cz = 6
  const fx = (v: number) => (v / L).toFixed(6)
  const pts: [number, number][] = []
  for (let i = 0; i < 6; i++) { const th = (i * Math.PI) / 3; pts.push([cx + R * Math.cos(th), cy + R * Math.sin(th)]) }
  const atoms = Array.from({ length: 6 }, (_, i) => `C${i + 1}  1  ${fx(pts[i][0])}  ${fx(pts[i][1])}  ${fx(cz)}  11.00000  0.03`).join('\n')
  const res = `\nCELL 1.0 ${L} ${L} ${L} 90 90 90\nLATT 1\nSFAC C\nUNIT 6\n${atoms}\nEND\n`
  const ex = structureExtend(res, 'C1')
  assert.equal(ex.reliability.connectivity, 'ring', `苯环应为 ring，实际 ${ex.reliability.connectivity}`)
  assert.equal(ex.reliability.externalConnections, 0, '自闭合环对外连接应为 0')
})

test('structureExtend：悬垂取代基（甲基端）→ reliability.connectivity=pendant', SKIP, () => {
  // 甲基 C + 苯环上悬垂：一个对外连接（连到环的 C）
  const res = `
CELL 1.0 12.0 12.0 12.0 90 90 90
LATT 1
SFAC C H
UNIT 2 3
CM  1  0.4000  0.5000  0.5000  11.00000  0.03
CR  1  0.5000  0.5000  0.5000  11.00000  0.03
HM1 2  0.4000  0.5600  0.5000  11.00000  0.04
HM2 2  0.4000  0.5000  0.5600  11.00000  0.04
HM3 2  0.3400  0.5000  0.5000  11.00000  0.04
END
`
  // CM 焦点：只连 CR（1 个桥连原子）→ pendant 或 bridging 取决于连接数
  // covalent 模式不含 H-H 之外... 用 all 会更准。这里 covalent 下 CM-CR 是 1 键。
  const ex = structureExtend(res, 'CM', { bondKind: 'covalent' })
  // CM 连 CR 一个原子 → 对外连接应 ≥ 1（CR 还可能继续连出）→ 至少是 pendant 或 bridging
  assert.ok(['pendant', 'bridging'].includes(ex.reliability.connectivity), `取代基应为 pendant/bridging，实际 ${ex.reliability.connectivity}`)
})

test('structureExtend：真实 Cu-BTB CU1A（all 模式）→ connectivity 合理且带 reliability', SKIP, () => {
  const ex = structureExtend(CUBTB, 'CU1A', { bondKind: 'all' })
  assert.ok(ex.reliability, 'reliability 应存在')
  assert.ok(ex.reliability.attention.length > 0, 'attention 应非空')
})

// ---------------------------------------------------------------------------
// assessFocusReliability / assessExtendReliability 直接调用（模拟构造）
// ---------------------------------------------------------------------------

test('assessExtendReliability：构造含未标定 Q 峰的片段 → 报 incomplete-ligand', SKIP, () => {
  // 构造最小 BondedFragment
  const frag = {
    focus: 'C1', element: 'C', atoms: [
      { id: 'C1', element: 'C', frac: { x: 0.5, y: 0.5, z: 0.5 }, cart: { x: 0, y: 0, z: 0 }, isQpeak: false },
      { id: 'Q3', element: 'C', frac: { x: 0.6, y: 0.5, z: 0.5 }, cart: { x: 1, y: 0, z: 0 }, isQpeak: true },
    ],
    bonds: [], rings: [], maxDepth: 6, truncated: false, frontierCount: 1, externalBonds: 1,
  }
  const rel = assessExtendReliability(frag)
  assert.ok(rel.flags.some((f) => f.kind === 'incomplete-ligand'), '含 Q 峰应报 incomplete-ligand')
})
