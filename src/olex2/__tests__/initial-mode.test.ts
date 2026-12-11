import { test } from 'node:test'
import assert from 'node:assert/strict'
import { structureFocus, structureExtend } from '../structure.ts'
import { recognizeRingFragment, extendBonded } from '../extend.ts'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const CUBTB_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fixtures-private', 'cu-btb-chem47.res')
// 真实数据夹具不随源码公开；缺失时 CUBTB 为空串，依赖它的测试跳过
const HAS_CUBTB = existsSync(CUBTB_PATH)
const SKIP = { skip: !HAS_CUBTB && '真实数据夹具缺失（fixtures-private/）' }
const CUBTB = HAS_CUBTB ? readFileSync(CUBTB_PATH, 'utf-8') : ''

/** 构建正六边形环（指定元素序列），返回 res 文本。 */
function ringRes(centerC: [number, number, number], elements: string[], R = 1.39): string {
  const L = 12, cx = centerC[0], cy = centerC[1], cz = centerC[2]
  const fx = (v: number) => (v / L).toFixed(6)
  const n = elements.length
  const atoms = elements.map((el, i) => {
    const th = (i * 2 * Math.PI) / n
    const x = cx + R * Math.cos(th), y = cy + R * Math.sin(th)
    // 原子标签：元素 + 序号（Q 峰用 Qx 处理）
    const label = el === 'N' ? `N${i + 1}` : el === 'O' ? `O${i + 1}` : el === 'S' ? `S${i + 1}` : `C${i + 1}`
    return `${label}  1  ${fx(x)}  ${fx(y)}  ${fx(cz)}  11.00000  0.03`
  }).join('\n')
  const uniqueEls = [...new Set(elements)].join(' ')
  // SFAC 需覆盖所有元素；UNIT 各元素计数简单取数量（真实 ratio 不必精确，解析器不强制校验）
  const unitParts = [...new Set(elements)].map((el) => `${elements.filter((e) => e === el).length}`).join(' ')
  return `\nCELL 1.0 ${L} ${L} ${L} 90 90 90\nLATT 1\nSFAC ${uniqueEls}\nUNIT ${unitParts}\n${atoms}\nEND\n`
}

// ---------------------------------------------------------------------------
// 含 N 杂环识别（recognizeRingFragment）
// ---------------------------------------------------------------------------

test('recognizeRingFragment：吡啶环（6元1N）→ kind=pyridine ring', () => {
  const res = ringRes([6, 6, 6], ['C','C','C','C','C','N'])
  const frag = extendBonded(res, 'C1')
  const rec = recognizeRingFragment(frag)
  assert.equal(rec.kind, 'pyridine ring', `应识别为 pyridine ring，实际 ${rec.kind}`)
  assert.equal(rec.templateName, 'pyridine ring')
})

test('recognizeRingFragment：呋喃环（5元1O）→ kind=furan ring', () => {
  const res = ringRes([6, 6, 6], ['C','C','C','C','O'])
  const frag = extendBonded(res, 'C1')
  const rec = recognizeRingFragment(frag)
  assert.equal(rec.kind, 'furan ring', `应识别为 furan ring，实际 ${rec.kind}`)
})

test('recognizeRingFragment：纯苯环（6元全碳）仍为 benzene-ring', () => {
  const res = ringRes([6, 6, 6], ['C','C','C','C','C','C'])
  const frag = extendBonded(res, 'C1')
  const rec = recognizeRingFragment(frag)
  assert.equal(rec.kind, 'benzene-ring')
})

// ---------------------------------------------------------------------------
// externalBonds（4.2 连接位点精确计数）
// ---------------------------------------------------------------------------

test('structureExtend：金属焦点 all 模式 externalBonds>0（对外连接，桥连）', SKIP, () => {
  const ex = structureExtend(CUBTB, 'CU1A', { bondKind: 'all' })
  // all 模式 Cu 会连出金属伙伴/配体 → 应有对外连接（桥连构筑块），externalBonds ≥1
  assert.ok(ex.fragment.externalBonds >= 1, `externalBonds 应 ≥1，实际 ${ex.fragment.externalBonds}`)
})

// ---------------------------------------------------------------------------
// 复杂稠环子结构（docs/37 §6）：萘/吲哚
// ---------------------------------------------------------------------------

test('recognizeRingFragment：并合双六元环（萘骨架，tobacco 2B_fused 坐标）→ substructure=naphthalene', () => {
  // 用 tobacco 2B_fused_Ch.cif 的 C1-C10 坐标（两并合 6 元环）
  const L = 30
  const pts = [
    [-0.16152,-0.05465],[-0.13536,-0.09854],[-0.08404,-0.09776],[-0.05892,-0.05315],
    [-0.08516,-0.00921],[-0.13644,-0.00995],[-0.06013,0.03550],[-0.00880,0.03617],
    [0.01745,-0.00783],[-0.00759,-0.05246],
  ]
  const fx = (v: number) => (v + 0.5).toFixed(5)
  const atoms = pts.map((p, i) => `C${i + 1}  1  ${fx(p[0])}  ${fx(p[1])}  ${fx(0)}  11.00000  0.03`).join('\n')
  const res = `\nCELL 1.0 ${L} ${L} ${L} 90 90 90\nLATT 1\nSFAC C\nUNIT 10\n${atoms}\nEND\n`
  const frag = extendBonded(res, 'C1')
  const rec = recognizeRingFragment(frag)
  assert.equal(rec.substructure, 'naphthalene', `并合六元环应报 naphthalene，实际 ${rec.substructure}`)
})

// ---------------------------------------------------------------------------
// mode:'initial' 初解容错
// ---------------------------------------------------------------------------

test('structureFocus mode=initial：含候选补全 + 不确定性', () => {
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
  const fa = structureFocus(res, 'CU1', { mode: 'initial' })
  assert.ok(fa.initial, 'initial 模式应有 initial 提示')
  assert.ok(fa.initial!.candidateFill.length >= 1, '应有 Q 峰候选补全')
  assert.ok(fa.initial!.uncertainties.length >= 1, '应有不确定性提示')
  // refined 模式无 initial
  const fr = structureFocus(res, 'CU1', { mode: 'refined' })
  assert.equal(fr.initial, undefined, 'refined 模式不应有 initial')
})

test('structureExtend mode=initial：含拓扑连通性 + 截断不确定性', () => {
  const res = ringRes([6, 6, 6], ['C','C','C','C','C','C'])
  const ex = structureExtend(res, 'C1', { mode: 'initial' })
  assert.ok(ex.initial, 'initial 模式应有 initial 提示')
  assert.ok(ex.initial!.topology.includes('connectivity='), '拓扑应含 connectivity')
  // 苯环自闭合，externalBonds=0，truncated 应为 false
  assert.ok(ex.initial!.uncertainties.length <= 1, '苯环闭环 uncertainties 应 ≤1')
  // refined 无 initial
  const exr = structureExtend(res, 'C1', { mode: 'refined' })
  assert.equal(exr.initial, undefined)
})
