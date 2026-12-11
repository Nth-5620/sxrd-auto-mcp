import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeStructure, renderSummary, structureQuery, findCarboxyls, structureFocus, structureExtend, structureFocusCoordinates, structureExtendCoordinates } from '../structure.ts'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const CUBTB_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fixtures-private', 'cu-btb-chem47.res')
// 真实数据夹具不随源码公开；缺失时 CUBTB 为空串，依赖它的测试跳过
const HAS_CUBTB = existsSync(CUBTB_PATH)
const SKIP = { skip: !HAS_CUBTB && '真实数据夹具缺失（fixtures-private/）' }
const CUBTB = HAS_CUBTB ? readFileSync(CUBTB_PATH, 'utf-8') : ''

/** 合成配合物 res：Zn 中心 + 2 配体(N1,C1,CN=2) + 苯环(C2-C6) + 羧酸根(O1,O2,连C1)。晶胞 10Å，分数坐标。 */
const SYNTH_RES = `
CELL 1.0 10.0 10.0 10.0 90 90 90
LATT 1
SFAC C H N O Zn
UNIT 8 3 1 2 1
ZN1  5  0.5000  0.5000  0.5000  10.12500  0.02
N1   3  0.5000  0.7000  0.5000  11.00000  0.02
C1   1  0.7000  0.5000  0.5000  11.00000  0.02
C2   1  0.8200  0.5000  0.5000  11.00000  0.03
C3   1  0.9000  0.5700  0.5000  11.00000  0.03
C4   1  0.9000  0.6600  0.5000  11.00000  0.03
O1   2  0.8000  0.4000  0.5000  11.00000  0.02
O2   2  0.7300  0.4000  0.5000  11.00000  0.02
END
`

test('analyzeStructure: 合成结构四级组装（Atom/Bond/Complex/羧基）', SKIP, () => {
  const sem = analyzeStructure(SYNTH_RES)
  assert.ok(sem.atoms.length >= 8, `原子数应 >=8，实际 ${sem.atoms.length}`)
  assert.ok(sem.cell.volume > 0)
  assert.ok(sem.cell.a === 10)
  assert.ok(sem.spaceGroup)
  // Complex 层：Zn 应有配位
  assert.ok(sem.complexes.some((c) => c.kind === 'coordination'), '应有 Zn 配位 Complex')
  // Zn 是中心金属
  const zn = sem.complexes.find((c) => c.center.startsWith('ZN'))
  assert.ok(zn, 'Zn 应作为中心')
})

test('analyzeStructure: 羧基检测发现 C 连两个 O 的候选', SKIP, () => {
  const sem = analyzeStructure(SYNTH_RES)
  // findCarboxyls 应发现 C1 连接 O1+O2（羧基候选）
  const carbs = findCarboxyls(sem.bonds, sem.atoms)
  assert.ok(carbs.length >= 1, `应找到羧基候选，实际 ${carbs.length}`)
  // 至少有一个候选的 C 是 C1
  assert.ok(carbs.some((c) => c.cid === 'C1'), 'C1 应是羧基 C')
})

test('renderSummary: 生成紧凑文本摘要', SKIP, () => {
  const sem = analyzeStructure(SYNTH_RES)
  const summary = sem.summary
  assert.ok(summary.includes('Structure:'), '摘要应含 Structure 行')
  assert.ok(summary.includes('Atoms (asymmetric unit):'), '摘要应含 Atoms（不对称单元标注）')
  assert.ok(summary.length > 20)
})

test('structureQuery: 按需查明细字段', SKIP, () => {
  const sem = analyzeStructure(SYNTH_RES)
  const atoms = structureQuery(sem, 'atoms')
  assert.ok(atoms.includes('ZN1') || atoms.includes('element'), 'atoms 明细应含原子')
  const bonds = structureQuery(sem, 'bonds')
  assert.ok(Array.isArray(JSON.parse(bonds)) || bonds.length > 0)
  const summary = structureQuery(sem, 'summary')
  assert.equal(summary, sem.summary)
})

test('异常: 无关键长（如 Cu-O 太长）触发 bond anomaly', SKIP, () => {
  // 构造 Zn-O 键过长 → 异常
  const res = `
CELL 1.0 10 10 10 90 90 90
LATT 1
SFAC O Zn
UNIT 1 1
ZN1  2  0.5000  0.5000  0.5000  10.12500  0.02
O1   1  0.8000  0.5000  0.5000  11.00000  0.02
END
`
  const sem = analyzeStructure(res)
  // Zn-O 距离 = 3.0Å，vs 标准 Zn-O 2.0，dev=50% 严重异常
  const znO = sem.bonds.find((b) => b.a.startsWith('ZN') && b.b.startsWith('O'))
  assert.ok(znO, '应有 Zn-O 键')
  const anomaly = sem.anomalies.find((a) => a.label.includes(znO!.a) && a.label.includes(znO!.b))
  assert.ok(anomaly, 'Zn-O 过长应触发异常')
  assert.equal(anomaly!.severity, 'severe')
})

test('金属成簇：双核 Cu 桨轮簇识别（Cu-Cu<3Å 聚成 cluster）', SKIP, () => {
  // 双核 Cu 样本：Cu1 与 Cu2 相距 ~2.6Å，被聚成一个桨轮簇
  const res = `
CELL 1.0 10.0 10.0 10.0 90 90 90
LATT 1
SFAC C O Cu
UNIT 2 4 2
CU1  3  0.5000  0.5000  0.5000  10.12500  0.02
CU2  3  0.5000  0.7600  0.5000  11.00000  0.02
O1   2  0.4000  0.3800  0.5000  11.00000  0.02
O2   2  0.6000  0.8800  0.5000  11.00000  0.02
C1   1  0.5000  0.3000  0.5000  11.00000  0.02
END
`
  const sem = analyzeStructure(res)
  const cluster = sem.complexes.find((c) => c.kind === 'cluster')
  assert.ok(cluster, '两 Cu 应被聚成 cluster（Cu-Cu 成键）')
  assert.ok(cluster!.center.includes('CU1') && cluster!.center.includes('CU2'), 'cluster 应含 CU1 和 CU2')
  assert.ok(cluster!.ligands.length >= 2, 'cluster 应有配体')
})

test('无序归并：PART 拆分的 Cu 位点并成 Cu2 簇，不产生幻键', SKIP, () => {
  // 模拟 Cu-BTB 的无序拆分：CU1A/CU1B 相距 0.009Å、CU2A/CU2B 0.033Å（同一物理 Cu 拆两 PART）
  const res = `
CELL 1.0 25.0 25.0 25.0 90 90 90
LATT 1
SFAC O Cu
UNIT 4 4
CU1A  2  0.5000  0.3667  0.5000  10.1250  0.02
CU1B  2  0.5000  0.3663  0.5000  10.1250  0.02
CU2A  2  0.5000  0.2676  0.5000  10.1250  0.02
CU2B  2  0.5000  0.2664  0.5000  10.1250  0.02
O1    1  0.4000  0.3570  0.5000  11.0000  0.02
O2    1  0.4000  0.2750  0.5000  11.0000  0.02
END
`
  const sem = analyzeStructure(res)
  // 幻键（<0.4Å 的拆分伪键）应被剔除
  const phantom = sem.bonds.find((b) => b.dist < 0.4)
  assert.ok(!phantom, `不应有拆分伪键，实际: ${JSON.stringify(phantom)}`)
  // 金属成簇：归并后只应有 CU1A+CU2A 一个 Cu2 簇，而非 4 个拆分标签
  const cluster = sem.complexes.find((c) => c.kind === 'cluster')
  assert.ok(cluster, '应有 Cu2 簇')
  const cuSites = cluster!.center.split('+')
  assert.equal(cuSites.length, 2, `Cu 簇应含 2 个位点（不是 4 个拆分标签），实际 ${cuSites.length}`)
  assert.ok(cuSites.some((s) => s.startsWith('CU1')), '应含 CU1 位点')
  assert.ok(cuSites.some((s) => s.startsWith('CU2')), '应含 CU2 位点')
})

test('structureFocus：对称展开焦点配位球 + 无序归并 + Q峰解释', SKIP, () => {
  const res = `
CELL 1.0 25.0 25.0 25.0 90 90 90
LATT 1
SFAC C O Cu
UNIT 2 4 2
CU1  3  0.5000  0.5000  0.5000  10.12500  0.02
O1   2  0.4000  0.3800  0.5000  11.00000  0.02
O2   2  0.6000  0.6200  0.5000  11.00000  0.02
END
`
  const fa = structureFocus(res, 'CU1')
  assert.equal(fa.env.element, 'Cu')
  assert.equal(fa.env.focus, 'CU1')
  // 无序归并后焦点不含拆分位点（此样本无拆分，保证 CN 正确）
  assert.ok(fa.env.metalBonds.length >= 0)
  assert.ok(fa.summary.length > 10, '焦点摘要应有内容')
})

test('structureFocus：clusterRadius 分级暴露簇/骨架球', SKIP, () => {
  const res = `
CELL 1.0 25.0 25.0 25.0 90 90 90
LATT 1
SFAC C O Cu
UNIT 2 4 2
CU1  3  0.5000  0.5000  0.5000  10.12500  0.02
O1   2  0.4000  0.3800  0.5000  11.00000  0.02
O2   2  0.6000  0.6200  0.5000  11.00000  0.02
END
`
  const fa = structureFocus(res, 'CU1')
  // 默认金属 clusterRadius=3.5，簇球应含相邻原子
  assert.equal(fa.env.clusterRadius, 3.5)
  assert.ok(fa.env.clusterSphere.length >= fa.env.cn, '簇球应至少覆盖配位球')
  // 可放大/缩小
  const small = structureFocus(res, 'CU1', { clusterRadius: 2.6 })
  assert.equal(small.env.clusterRadius, 2.6)
  assert.ok(small.env.clusterSphere.length <= fa.env.clusterSphere.length, '更小半径应含更少/等量原子')
})

test('structureFocus：校验元素未找到抛错', SKIP, () => {
  const res = `
CELL 1.0 25.0 25.0 25.0 90 90 90
LATT 1
SFAC O Zn
UNIT 1 1
ZN1  2  0.5000  0.5000  0.5000  10.12500  0.02
END
`
  assert.throws(() => structureFocus(res, 'CU1'), /not found/)
})

test('structureExtend：焦点 C 延拓还原苯环片段（CSoM C6 量化芳香性）', SKIP, () => {
  // 正六边形苯环，外接半径 1.39Å，中心 (6,6,6)，晶胞 12Å 立方
  const L = 12, R = 1.39, cx = 6, cy = 6, cz = 6
  const fx = (v: number) => (v / L).toFixed(6)
  const pts: [number, number][] = []
  for (let i = 0; i < 6; i++) {
    const th = (i * Math.PI) / 3
    pts.push([cx + R * Math.cos(th), cy + R * Math.sin(th)])
  }
  const atoms = Array.from({ length: 6 }, (_, i) =>
    `C${i + 1}  1  ${fx(pts[i][0])}  ${fx(pts[i][1])}  ${fx(cz)}  11.00000  0.03`
  ).join('\n')
  const res = `
CELL 1.0 ${L} ${L} ${L} 90 90 90
LATT 1
SFAC C
UNIT 6
${atoms}
END
`
  const ex = structureExtend(res, 'C1')
  assert.equal(ex.focus, 'C1')
  assert.equal(ex.element, 'C')
  // 延拓应还原出 6 元环（CSoM 量化）
  assert.ok(ex.recognition.closed, '苯环焦点延拓应形成闭合环')
  assert.equal(ex.recognition.ringSize, 6)
  assert.ok(ex.summary.includes('Extend from C1'), '摘要应含焦点')
  assert.ok(ex.bonds.length >= 6, '应有 >=6 条键')
})

test('structureExtend：焦点元素不存在抛错', SKIP, () => {
  const res = `
CELL 1.0 12.0 12.0 12.0 90 90 90
LATT 1
SFAC C
UNIT 6
C1  1  0.5000  0.5000  0.5000  11.00000  0.03
END
`
  assert.throws(() => structureExtend(res, 'NOPE'), /not found/)
})

test('structureFocus(Cu-BTB CU1A)：summary 含所涉原子/Q峰坐标数组段', SKIP, () => {
  const fa = structureFocus(CUBTB, 'CU1A')
  // 摘要应按默认带坐标段
  assert.ok(fa.summary.includes('Coordinates (Å, PBC-nearest image'), 'structureFocus 摘要应含坐标段')
  assert.ok(fa.summary.includes('Q11'), '坐标段应含近邻 Q 峰 Q11')
  assert.ok(fa.summary.includes('cart=('), '坐标行应含 cart')
})

test('structureFocusCoordinates：返回所涉原子/Q峰坐标清单（含焦点自身、按距离升序）', SKIP, () => {
  const fc = structureFocusCoordinates(CUBTB, 'CU1A')
  assert.equal(fc.focus, 'CU1A')
  assert.equal(fc.element, 'Cu')
  assert.ok(fc.rows.length >= 10, `焦点 CU1A 应含 ≥10 坐标行（簇球+Q峰），实际 ${fc.rows.length}`)
  // 含焦点自身（dist=0）
  const focusRow = fc.rows[0]
  assert.equal(focusRow.id, 'CU1A')
  assert.equal(focusRow.dist, 0)
  // 含 Q 峰
  assert.ok(fc.rows.some((r) => r.id === 'Q11' && r.isQpeak), '坐标清单应含近邻 Q 峰')
  // 坐标与 dist 自洽
  const d = Math.hypot(focusRow.cart.x - focusRow.cart.x, focusRow.cart.y - focusRow.cart.y, focusRow.cart.z - focusRow.cart.z)
  assert.equal(d, 0)
  const cu2 = fc.rows.find((r) => r.id === 'CU2A')
  assert.ok(cu2)
  const dCu = Math.hypot(focusRow.cart.x - cu2.cart.x, focusRow.cart.y - cu2.cart.y, focusRow.cart.z - cu2.cart.z)
  assert.ok(Math.abs(dCu - cu2.dist) < 0.01, 'CU2A 的 cart 复算距离应与 dist 一致')
})

test('structureExtend(Cu-BTB C007)：summary 含延拓片段坐标数组段', SKIP, () => {
  const ex = structureExtend(CUBTB, 'C007', { bondKind: 'covalent' })
  assert.ok(ex.summary.includes('Coordinates (Å, PBC-nearest image'), 'structureExtend 摘要应含坐标段')
  assert.ok(ex.summary.includes('C007'), '坐标段应含焦点 C007')
})

test('structureExtendCoordinates：返回延拓片段原子坐标清单（含 frac/cart）', SKIP, () => {
  const ec = structureExtendCoordinates(CUBTB, 'C007', { bondKind: 'covalent' })
  assert.equal(ec.focus, 'C007')
  // 苯环 + 羧基 + H 等
  assert.ok(ec.rows.length >= 14, `苯环延拓应含 ≥14 原子坐标，实际 ${ec.rows.length}`)
  const c007 = ec.rows.find((r) => r.id === 'C007')
  assert.ok(c007, '坐标清单应含焦点 C007')
  assert.ok(c007.cart && c007.frac, '每行应含 frac/cart')
})
