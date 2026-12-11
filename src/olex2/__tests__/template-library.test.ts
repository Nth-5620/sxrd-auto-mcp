import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ALL_TEMPLATES, METAL_CLUSTER_TEMPLATES, HETEROCYCLE_TEMPLATES, matchChemicalTemplate } from '../template-library.ts'
import { bestCShM } from '../shape.ts'
import { analyzeStructure } from '../structure.ts'

/** 构造 6 个 Zr 八面体位置（a=15Å 立方晶胞），用于 Complex 层多金属簇识别测试。 */
function zr6Res(): string {
  const L = 15, c = 0.5
  const d = 3.3 / L  // Zr-Zr 间距 ~3.3Å（八面体顶点）
  const fx = (v: number) => (c + v).toFixed(5)
  const zr = [[d,0,0],[-d,0,0],[0,d,0],[0,-d,0],[0,0,d],[0,0,-d]]
    .map((v, i) => `ZR${i + 1}  3  ${fx(v[0])}  ${fx(v[1])}  ${fx(v[2])}  10.12500  0.02`).join('\n')
  return `\nCELL 1.0 ${L} ${L} ${L} 90 90 90\nLATT 1\nSFAC C O Zr\nUNIT 0 0 6\n${zr}\nEND\n`
}

// ---------------------------------------------------------------------------
// 模板库基本结构
// ---------------------------------------------------------------------------

test('template-library：模板数 = 4 金属簇 + 5 杂环 + 5 稠环 = 14', () => {
  assert.equal(ALL_TEMPLATES.length, 14)
  assert.equal(METAL_CLUSTER_TEMPLATES.length, 4)
  assert.equal(HETEROCYCLE_TEMPLATES.length, 5)
})

test('template-library：金属簇模板顶点数符合（Zr6=6, Ce12=12, Zr8=8）', () => {
  const ids = ALL_TEMPLATES.map((t) => t.id)
  const zr6 = ALL_TEMPLATES.find((t) => t.id === 'metal-cluster/Zr6')!
  const ce12 = ALL_TEMPLATES.find((t) => t.id === 'metal-cluster/Ce12')!
  assert.equal(zr6.vertices.length, 6)
  assert.equal(ce12.vertices.length, 12)
  assert.ok(ids.includes('metal-cluster/Zr8'))
})

test('template-library：所有模板 elements 与 vertices 等长（可匹配）', () => {
  for (const t of ALL_TEMPLATES) {
    assert.equal(t.elements.length, t.vertices.length, `${t.id} elements(${t.elements.length}) != vertices(${t.vertices.length})`)
  }
})

test('template-library：稠环模板含萘/芘/吲哚/卟啉/TTF', () => {
  const ids = ALL_TEMPLATES.filter((t) => t.category === 'fused-ring').map((t) => t.id)
  assert.ok(ids.includes('fused-ring/naphthalene'))
  assert.ok(ids.includes('fused-ring/pyrene'))
  assert.ok(ids.includes('fused-ring/indole'))
  assert.ok(ids.includes('fused-ring/porphyrin'))
  assert.ok(ids.includes('fused-ring/ttf'))
})

// ---------------------------------------------------------------------------
// matchChemicalTemplate：杂环匹配
// ---------------------------------------------------------------------------

test('matchChemicalTemplate：理想吡啶环（6元1N）→ pyridine, CShM≈0', () => {
  // 正六边形顶点，最后一个位置放 N（pb 六边形第 0 个位置是 N 更贴合 pyridine 模板 idx5）
  const pts: [number, number, number][] = []
  for (let i = 0; i < 6; i++) { const th = 2 * Math.PI * i / 6; pts.push([1.39 * Math.cos(th), 1.39 * Math.sin(th), 0]) }
  // 模板 pyridine: elements ['C','C','C','C','C','N']（idx5=N）。将六边形 idx5 置 N。
  const coords = pts.map(([x, y, z], i) => ({ x, y, z }))
  const elements = ['C', 'C', 'C', 'C', 'C', 'N']
  const m = matchChemicalTemplate(elements, coords, 'heterocycle')
  assert.ok(m, '应有匹配')
  assert.equal(m!.template.id, 'heterocycle/pyridine')
  assert.ok(m!.cshm < 1.0, `吡啶 CShM 应 <1.0，实际 ${m!.cshm}`)
})

test('matchChemicalTemplate：5元呋喃（1 O）→ furan', () => {
  const pts: [number, number][] = []
  for (let i = 0; i < 5; i++) { const th = 2 * Math.PI * i / 5 - Math.PI / 2; pts.push([1.38 * Math.cos(th), 1.38 * Math.sin(th)]) }
  const coords = pts.map(([x, y]) => ({ x, y, z: 0 }))
  const elements = ['C', 'C', 'C', 'C', 'O']
  const m = matchChemicalTemplate(elements, coords, 'heterocycle')
  assert.ok(m, '应有匹配')
  assert.equal(m!.template.id, 'heterocycle/furan')
})

test('matchChemicalTemplate：理想 Zr6 簇（6 Zr 八面体）→ Zr6, CShM≈0', () => {
  const zoct: { x: number; y: number; z: number }[] = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].map(([x,y,z]) => ({ x, y, z }))
  const elements = ['Zr','Zr','Zr','Zr','Zr','Zr']
  const m = matchChemicalTemplate(elements, zoct, 'metal-cluster')
  assert.ok(m, '应有匹配')
  assert.equal(m!.template.id, 'metal-cluster/Zr6')
  assert.ok(m!.cshm < 1.0, `Zr6 CShM 应 <1.0，实际 ${m!.cshm}`)
})

// ---------------------------------------------------------------------------
// bestCShM 距离剪枝（4.3）：CN 8-12 时不再退化为恒等
// ---------------------------------------------------------------------------

test('bestCShM：CN=8 用距离剪枝（不再恒等贪心），报有限 cshm', () => {
  // 构造 8 点（立方体顶点），参考 = 立方八面体近似（8 顶点模板）
  const s = 0.5774
  const P: [number, number, number][] = []
  for (const x of [-1,1]) for (const y of [-1,1]) for (const z of [-1,1]) P.push([x*s, y*s, z*s])
  // 归一化 P
  const nP = P.map(([x,y,z]) => [x,y,z] as [number,number,number])
  // 参考 Q 与 P 相同（理想匹配应 cshm=0）但打乱顺序以测试剪枝能找回
  const Q = [...nP].reverse() as [number,number,number][]
  const mk = (v: [number,number,number][]) => v.map(([x,y,z]) => ({ name: 'n', symbol: 'n', cn: 8, vertices: v.filter((_, i) => true) }) as never)
  void mk
  // 直接调用 bestCShM：Pnorm 与 ref vertices 等长（8），且顺序相反，剪枝应能匹配到 cshm≈0
  const r = bestCShM(nP, { name: 'cube', symbol: 'cub', cn: 8, vertices: Q })
  assert.ok(Number.isFinite(r.cshm), '应返回有限 cshm')
  // 打乱顺序 + 距离剪枝仍应回到低 cshm（即剪枝有效，非恒等）
  assert.ok(r.cshm < 1.0, `剪枝后 cshm 应小，实际 ${r.cshm}`)
})

// ---------------------------------------------------------------------------
// 元素多重集匹配（混合簇支持）：同组成、序无关
// ---------------------------------------------------------------------------

test('matchChemicalTemplate：元素序打乱的 Zr6（全 Zr）仍匹配', () => {
  const zoct: { x: number; y: number; z: number }[] = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].map(([x,y,z]) => ({ x, y, z }))
  const zr = ['Zr','Zr','Zr','Zr','Zr','Zr']
  const m = matchChemicalTemplate(zr, zoct, 'metal-cluster')
  assert.equal(m!.template.id, 'metal-cluster/Zr6')
  assert.ok(m!.cshm < 1.0)
})

test('matchChemicalTemplate：混合金属簇 CdZn（4Cd+4Zn 交错序）→ CdZn 模板', () => {
  const s = 0.5774
  const cube: { x: number; y: number; z: number }[] = []
  for (const x of [-1,1]) for (const y of [-1,1]) for (const z of [-1,1]) cube.push({ x: x*s, y: y*s, z: z*s })
  const cdzn = ['Cd','Zn','Cd','Zn','Cd','Zn','Cd','Zn']  // 元素序交错（组态乱）
  const m = matchChemicalTemplate(cdzn, cube, 'metal-cluster')
  assert.equal(m!.template.id, 'metal-cluster/CdZn', `应匹配 CdZn 混合簇，实际 ${m?.template.id ?? 'none'}`)
  assert.ok(m!.cshm < 1.0)
})

test('matchChemicalTemplate：元素组成不同（5 个 Zr vs 6 模板）不匹配', () => {
  const s = 0.5774
  const cube: { x: number; y: number; z: number }[] = [{x:s,y:s,z:s},{x:-s,y:s,z:s},{x:s,y:-s,z:s},{x:s,y:s,z:-s},{x:-s,y:-s,z:s}]
  const zr5 = ['Zr','Zr','Zr','Zr','Zr']
  const m = matchChemicalTemplate(zr5, cube, 'metal-cluster')
  assert.equal(m, undefined, '组成不同的不应匹配')
})

// ---------------------------------------------------------------------------
// 多金属簇完整接入 Complex 层（analyzeStructure → clusterTemplate）
// ---------------------------------------------------------------------------

test('analyzeStructure：6 个 Zr 八面体 → Complex 层识别 metal-cluster/Zr6', () => {
  const sem = analyzeStructure(zr6Res())
  const clusters = sem.complexes.filter((c) => c.clusterTemplate)
  assert.ok(clusters.length >= 1, `应有多金属簇 complex 带 clusterTemplate，实际 ${sem.complexes.length}`)
  const zr6 = clusters.find((c) => c.clusterTemplate?.id === 'metal-cluster/Zr6')
  assert.ok(zr6, '应识别出 metal-cluster/Zr6')
  assert.ok(zr6!.center.split('+').length >= 6, `Zr6 簇应含 ≥6 金属，实际 ${zr6!.center}`)
  assert.ok(zr6!.clusterTemplate!.confidence > 0.5, `Zr6 置信度应高，实际 ${zr6!.clusterTemplate!.confidence}`)
})

test('analyzeStructure：非八面体金属布局不误报多金属簇', () => {
  // 3 个 Zr 线性排列（非模板形状）→ 不应匹配任何模板（<4 金属）
  const L = 15, c = 0.5, d = 3.3 / L
  const fx = (v: number) => (c + v).toFixed(5)
  const zr = [
    `ZR1  3  ${fx(0)}  ${fx(0)}  ${fx(0)}  10.12500  0.02`,
    `ZR2  3  ${fx(d)}  ${fx(0)}  ${fx(0)}  10.12500  0.02`,
    `ZR3  3  ${fx(2 * d)}  ${fx(0)}  ${fx(0)}  10.12500  0.02`,
  ].join('\n')
  const res = `\nCELL 1.0 ${L} ${L} ${L} 90 90 90\nLATT 1\nSFAC Zr\nUNIT 3\n${zr}\nEND\n`
  const sem = analyzeStructure(res)
  const clusters = sem.complexes.filter((c) => c.clusterTemplate)
  assert.equal(clusters.length, 0, `3 个线性 Zr 不应报多金属簇，实际 ${clusters.length}`)
})
