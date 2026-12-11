import { test } from 'node:test'
import assert from 'node:assert/strict'
import { identifySubstituents } from '../substituent.ts'
import { analyzeStructure, structureExtend } from '../structure.ts'
import { parseIns } from '../ins.ts'
import { buildLattice, fracToCart, covalentRadius, DEFAULT_BOND_FACTOR } from '../geometry.ts'

/** 建一个苯环 + 悬垂取代基的 res，识别 substituents。 */
function buildRingWithSub(extraAtoms: string, sfac: string, unit: string, hLines = ''): { atoms: { id: string; element: string; cart: { x: number; y: number; z: number } }[]; bonds: { a: string; b: string; dist: number; aromatic: boolean }[] } {
  const L = 12, R = 1.39, cx = 6, cy = 6, cz = 6
  const fx = (v: number) => (v / L).toFixed(5)
  const ring = ['C1','C2','C3','C4','C5','C6'].map((n, i) => { const th = 2 * Math.PI * i / 6; return `${n}  1  ${fx(cx + R * Math.cos(th))}  ${fx(cy + R * Math.sin(th))}  ${fx(cz)}  11.00000  0.03` }).join('\n')
  const res = `\nCELL 1.0 ${L} ${L} ${L} 90 90 90\nLATT 1\nSFAC ${sfac}\nUNIT ${unit}\n${ring}\n${extraAtoms}\n${hLines}\nEND\n`
  const { model } = parseIns(res)
  const cell = model.cell!
  const lat = buildLattice(cell)
  const atoms = model.atoms.filter((a) => !a.isQpeak).map((a) => ({ id: a.name, element: a.element, cart: fracToCart(a, lat), isQpeak: false }))
  const bonds: { a: string; b: string; dist: number; aromatic: boolean }[] = []
  for (let i = 0; i < atoms.length; i++) for (let j = i + 1; j < atoms.length; j++) {
    const a = atoms[i], b = atoms[j]
    const ra = covalentRadius(a.element), rb = covalentRadius(b.element)
    const d = Math.hypot(a.cart.x - b.cart.x, a.cart.y - b.cart.y, a.cart.z - b.cart.z)
    if (d <= (ra + rb) * DEFAULT_BOND_FACTOR) bonds.push({ a: a.id, b: b.id, dist: d, aromatic: (a.element === 'C' && b.element === 'C') && d > 1.3 && d < 1.52 })
  }
  return { atoms, bonds }
}

const L12 = 12, R1 = 1.39, cx = 6, cy = 6
const fxI = (v: number) => (v / L12).toFixed(5)
const X = (label: string, el: string, dx: number, dy: number) => `${label}  ${el === 'N' ? 3 : el === 'O' ? 4 : el === 'F' ? 5 : 1}  ${fxI(cx + dx)}  ${fxI(cy + dy)}  ${fxI(6)}  11.00000  0.03`

const subsOf = (r: ReturnType<typeof buildRingWithSub>) => identifySubstituents(r.atoms, r.bonds)

test('识别：氨基苯 → amino', () => {
  const r = buildRingWithSub(`${X('N1','N',2*R1,0)}`, 'C N H', '6 1 2', `H1  2  ${fxI(cx+2*R1)}  ${fxI(cy+0.9)}  ${fxI(6)}  11.00000  0.04\nH2  2  ${fxI(cx+2*R1)}  ${fxI(cy-0.9)}  ${fxI(6)}  11.00000  0.04`)
  const subs = subsOf(r)
  const amino = subs.find((s) => s.kind === 'amino')
  assert.ok(amino, `应有 amino，实际 ${subs.map((s) => s.kind)}`)
  assert.ok(amino!.confidence > 0.6, `amino 置信度应 >0.6，实际 ${amino!.confidence}`)
})

test('识别：硝基苯 → nitro', () => {
  const r = buildRingWithSub(`${X('N1','N',2*R1,0)}\nO1  4  ${fxI(cx+2.6*R1)}  ${fxI(cy+0.8*R1)}  ${fxI(6)}  11.00000  0.03\nO2  4  ${fxI(cx+2.6*R1)}  ${fxI(cy-0.8*R1)}  ${fxI(6)}  11.00000  0.03`, 'C N O', '6 1 2')
  const subs = subsOf(r)
  assert.ok(subs.some((s) => s.kind === 'nitro'), `应识别硝基，实际 ${subs.map((s) => s.kind)}`)
})

test('识别：苯酚 → hydroxyl', () => {
  const r = buildRingWithSub(`${X('O1','O',2*R1,0)}\nH1  2  ${fxI(cx+2.6*R1)}  ${fxI(cy)}  ${fxI(6)}  11.00000  0.04`, 'C O H', '6 1 1')
  const subs = subsOf(r)
  assert.ok(subs.some((s) => s.kind === 'hydroxyl'), `应识别羟基，实际 ${subs.map((s) => s.kind)}`)
})

test('识别：氟苯 → halo', () => {
  const r = buildRingWithSub(`${X('F1','F',2*R1,0)}`, 'C F', '6 1')
  const subs = subsOf(r)
  assert.ok(subs.some((s) => s.kind === 'halo'), `应识别卤素，实际 ${subs.map((s) => s.kind)}`)
})

test('识别：甲苯 → methyl', () => {
  const r = buildRingWithSub(`${X('C7','C',2*R1,0)}\nH1  2  ${fxI(cx+2*R1)}  ${fxI(cy+0.9)}  ${fxI(6)}  11.00000  0.04\nH2  2  ${fxI(cx+2*R1)}  ${fxI(cy-0.9)}  ${fxI(6)}  11.00000  0.04\nH3  2  ${fxI(cx+2.6*R1)}  ${fxI(cy)}  ${fxI(6)}  11.00000  0.04`, 'C H', '7 3')
  const subs = subsOf(r)
  assert.ok(subs.some((s) => s.kind === 'methyl'), `应识别甲基，实际 ${subs.map((s) => s.kind)}`)
})

test('识别：苯硫醇 → thiol', () => {
  const r = buildRingWithSub(`${X('S1','S',2*R1,0)}\nH1  2  ${fxI(cx+2.6*R1)}  ${fxI(cy)}  ${fxI(6)}  11.00000  0.04`, 'C S H', '6 1 1')
  const subs = subsOf(r)
  assert.ok(subs.some((s) => s.kind === 'thiol'), `应识别巯基，实际 ${subs.map((s) => s.kind)}`)
})

test('识别：腈基（N 无 H 连主干 C）→ cyano', () => {
  const r = buildRingWithSub(`${X('N1','N',2*R1,0)}`, 'C N', '6 1')
  const subs = subsOf(r)
  assert.ok(subs.some((s) => s.kind === 'cyano'), `应识别腈基，实际 ${subs.map((s) => s.kind)}`)
})

test('纯苯环（无取代基）→ 不识别任何 substituent', () => {
  const r = buildRingWithSub('', 'C', '6')
  assert.equal(subsOf(r).length, 0, '纯苯环应无悬垂取代基')
})

test('analyzeStructure 集成：Fragment 层出现悬垂官能团（甲基）', () => {
  // 正六边形苯环（C1-C6）+ 甲基（C7 挂 C1 + 3H），用 buildRingWithSub 的坐标构造，但保留 res 文本给 analyzeStructure
  const L = 12, R = 1.39, cx = 6, cy = 6, cz = 6
  const fx = (v: number) => (v / L).toFixed(5)
  const ring = ['C1','C2','C3','C4','C5','C6'].map((n, i) => { const th = 2 * Math.PI * i / 6; return `${n}  1  ${fx(cx + R * Math.cos(th))}  ${fx(cy + R * Math.sin(th))}  ${fx(cz)}  11.00000  0.03` }).join('\n')
  const c7x = cx + 2 * R, c7y = cy
  const res = `\nCELL 1.0 ${L} ${L} ${L} 90 90 90\nLATT 1\nSFAC C H\nUNIT 7 3\n${ring}\nC7  1  ${fx(c7x)}  ${fx(c7y)}  ${fx(cz)}  11.00000  0.03\nH1  2  ${fx(c7x)}  ${fx(c7y + 0.9)}  ${fx(cz)}  11.00000  0.04\nH2  2  ${fx(c7x)}  ${fx(c7y - 0.9)}  ${fx(cz)}  11.00000  0.04\nH3  2  ${fx(c7x + 0.9)}  ${fx(c7y)}  ${fx(cz)}  11.00000  0.04\nEND\n`
  const sem = analyzeStructure(res)
  // Fragment 层应有 substituent 类型（甲基）
  assert.ok(sem.fragments.some((f) => f.kind === 'fragment' && f.type === 'methyl'), `应有甲基 fragment，实际 ${sem.fragments.map((f) => f.type)}`)
})

test('structureExtend 集成：焦点延拓场景也输出悬垂官能团（甲基）', () => {
  // 正六边形苯环（C1-C6）+ 甲基（C7 挂 C1 + 3H），焦点选 C1
  const L = 12, R = 1.39, cx = 6, cy = 6, cz = 6
  const fx = (v: number) => (v / L).toFixed(5)
  const ring = ['C1','C2','C3','C4','C5','C6'].map((n, i) => { const th = 2 * Math.PI * i / 6; return `${n}  1  ${fx(cx + R * Math.cos(th))}  ${fx(cy + R * Math.sin(th))}  ${fx(cz)}  11.00000  0.03` }).join('\n')
  const c7x = cx + 2 * R, c7y = cy
  const res = `\nCELL 1.0 ${L} ${L} ${L} 90 90 90\nLATT 1\nSFAC C H\nUNIT 7 3\n${ring}\nC7  1  ${fx(c7x)}  ${fx(c7y)}  ${fx(cz)}  11.00000  0.03\nH1  2  ${fx(c7x)}  ${fx(c7y + 0.9)}  ${fx(cz)}  11.00000  0.04\nH2  2  ${fx(c7x)}  ${fx(c7y - 0.9)}  ${fx(cz)}  11.00000  0.04\nH3  2  ${fx(c7x + 0.9)}  ${fx(c7y)}  ${fx(cz)}  11.00000  0.04\nEND\n`
  const ex = structureExtend(res, 'C1', { mode: 'initial' })
  // structureExtend 应输出 substituents（甲基）
  assert.ok(ex.substituents.some((s) => s.kind === 'methyl'), `structureExtend 应有甲基 substituent，实际 ${ex.substituents.map((s) => s.kind)}`)
  // 环识别与延拓语义不冲突
  assert.equal(ex.recognition.kind, 'benzene-ring', '苯环应保持 benzene-ring')
  assert.equal(ex.reliability.connectivity, 'ring', '苯环连通性应为 ring')
})
