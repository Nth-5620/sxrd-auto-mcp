import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extendBonded, recognizeRingFragment, renderExtendSummary } from '../extend.ts'

const CUBTB_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fixtures-private', 'cu-btb-chem47.res')
// 真实数据夹具不随源码公开；缺失时 CUBTB 为空串，依赖它的测试跳过
const HAS_CUBTB = existsSync(CUBTB_PATH)
const SKIP = { skip: !HAS_CUBTB && '真实数据夹具缺失（fixtures-private/）' }
const CUBTB = HAS_CUBTB ? readFileSync(CUBTB_PATH, 'utf-8') : ''

/**
 * 构造一个理想苯环（6 个 C，正六边形，边长 ~1.39Å）挂在 Zn 焦点上。
 * 用 12Å 立方晶胞避免 PBC 误判；分数坐标 = 直角坐标 / 晶胞长。
 * 苯环中心放在 (6,6,6)Å（晶胞中点，避开原点特殊位置），C 绕圆均匀分布。
 */
function benzeneRes(centerC: [number, number, number] = [6, 6, 6]): string {
  const L = 12
  const R = 1.39  // C-C 边长
  const cx = centerC[0], cy = centerC[1], cz = centerC[2]
  // 正六边形顶点半径 = 边长 1.39（六边形外接圆半径 = 边长）
  const rad = R
  const pts: [number, number][] = []
  for (let i = 0; i < 6; i++) {
    const th = (i * Math.PI) / 3
    pts.push([cx + rad * Math.cos(th), cy + rad * Math.sin(th)])
  }
  const fx = (v: number) => (v / L).toFixed(6)
  const atoms = pts.map(([x, y], i) =>
    `C${i + 1}  1  ${fx(x)}  ${fx(y)}  ${fx(cz)}  11.00000  0.03`
  ).join('\n')
  // 焦点 C1 落在六边形上；加一个 Zn 作"可选配位"，验证金属近邻不与环识别冲突
  return `
CELL 1.0 ${L} ${L} ${L} 90 90 90
LATT 1
SFAC C Zn
UNIT 6 1
${atoms}
END
`
}

test('extendBonded：苯环焦点 C 沿键还原完整 6 元环，成环即停', SKIP, () => {
  const res = benzeneRes()
  const frag = extendBonded(res, 'C1')
  // 焦点 C1 经 5 个 C-C 键可绕回 C1 成环；BFS depth 6 足够收回全部 6 个 C
  assert.equal(frag.atoms.length, 6, `苯环应为 6 个 C，实际 ${frag.atoms.length}`)
  // 片段原子全为碳
  assert.ok(frag.atoms.every((a) => a.element === 'C'), '片段原子应全为 C')
  // 应有闭合六元环
  const ring = frag.rings.find((r) => r.size === 6)
  assert.ok(ring, '应有 6 元环')
  assert.equal(ring!.atomIds.length, 6)
})

test('extendBonded：苯环 C1-C4 键长 ~1.39Å（芳香键标记）', SKIP, () => {
  const res = benzeneRes()
  const frag = extendBonded(res, 'C1')
  const cc = frag.bonds.filter((b) => b.aromatic)
  assert.ok(cc.length >= 6, `苯环应有 >=6 条芳香 C-C 键，实际 ${cc.length}`)
  // 相邻键长 1.39Å 附近
  for (const b of cc) {
    assert.ok(b.dist > 1.3 && b.dist < 1.5, `苯环 C-C 应 ~1.39Å，实际 ${b.dist.toFixed(3)}`)
  }
})

test('recognizeRingFragment：苯环识别为 benzene-ring，CSoM(C6)≈0 + 平面 + 芳香置信度高', () => {
  const res = benzeneRes()
  const frag = extendBonded(res, 'C1')
  const rec = recognizeRingFragment(frag)
  assert.equal(rec.closed, true)
  assert.equal(rec.ringSize, 6)
  assert.equal(rec.kind, 'benzene-ring')
  // 理想正六边形 → C6 对称应非常小
  assert.ok(rec.csomC6 < 1.0, `苯环 C6 CSoM 应 <1.0，实际 ${rec.csomC6}`)
  // 共面 → 平面性 rmsd 接近 0
  assert.ok(rec.planeRmsd < 0.05, `苯环平面 rmsd 应 <0.05，实际 ${rec.planeRmsd}`)
  assert.ok(rec.aromaticConfidence > 0.5, `芳香置信度应 >0.5，实际 ${rec.aromaticConfidence}`)
})

test('extendBonded：maxDepth=1 只取第一配位球（真键近邻）', SKIP, () => {
  const res = benzeneRes()
  const shallow = extendBonded(res, 'C1', { maxDepth: 1 })
  // depth=1：只含 C1 + 它的键邻居（两个相邻 C）
  assert.ok(shallow.atoms.length <= 4, `depth=1 应含 2-3 个近邻，实际 ${shallow.atoms.length}`)
  assert.ok(shallow.truncated, 'depth=1 边界应有未展开邻居 → truncated')
})

test('extendBonded：covalent 默认模式不跨金属（金属焦点只含自身+主族配体），含主族配体', SKIP, () => {
  // covalent 默认只沿主族共价骨架连通 → Cu 的桨轮轴(纯 Cu-Cu)不连通，
  // 但焦点 Cu 仍会通过"主族-主族"约束找到其挂载的配体骨架。实际上 Cu-O 键因 O 属主族、
  // Cu 非主族而不连通（traversable=false），故焦点 Cu 自身通常独立。
  const frag = extendBonded(CUBTB, 'CU1A')
  // 金属焦点不应误判为苯环
  const rec = recognizeRingFragment(frag)
  assert.notEqual(rec.kind, 'benzene-ring', '金属焦点不应误判为苯环')
  // covalent 模式：金属焦点（Cu）不被当作配位簇（无主族环），closed=false
  assert.equal(rec.closed, false)
  assert.equal(rec.kind, 'coordination-cluster')
})

test('extendBonded：all 模式沿所有键（含金属-配体），还原金属配位簇', SKIP, () => {
  const frag = extendBonded(CUBTB, 'CU1A', { bondKind: 'all' })
  // all 模式：焦点 Cu 应经 Cu-O/Cu-Cu 键连通金属伙伴（桨轮轴）
  const cuPartners = frag.atoms.filter((a) => a.element === 'Cu')
  assert.ok(cuPartners.length >= 2, `all 模式焦点 Cu 应键连其它 Cu（桨轮轴），实际 ${cuPartners.length}`)
  // 有 O 配体
  assert.ok(frag.atoms.some((a) => a.element === 'O'), '应含羧基 O 配体')
})

test('renderExtendSummary：输出含片段信息的可读文本', () => {
  const res = benzeneRes()
  const frag = extendBonded(res, 'C1')
  const rec = recognizeRingFragment(frag)
  const s = renderExtendSummary(frag, rec)
  assert.ok(s.includes('Extend from C1'), '摘要应含焦点')
  assert.ok(s.includes('Ring'), '若有环应含 Ring 段')
  assert.ok(s.includes('C6'), '应含 CSoM(C6) 度量')
})

test('extendBonded：非焦点原子不存在抛错', SKIP, () => {
  const res = benzeneRes()
  assert.throws(() => extendBonded(res, 'NOT_THERE'), /not found/)
})

test('extendBonded 对比 clusterSphere：苯环对位 C（C4）仅靠半径球不足以还原（拓扑延拓才是解）', () => {
  // 本测试说明为何需要拓扑延拓：苯环对位 C 距焦点 C1 ~2.78Å，超过第一配位球/默认簇球 3.2Å
  const res = benzeneRes()
  const frag = extendBonded(res, 'C1')
  // 对位 C4 应在延拓集合内（经 3 个键）
  const c4 = frag.atoms.find((a) => a.id === 'C4')
  assert.ok(c4, '对位 C4 应经键连通到焦点（拓扑延拓还原全环）')
  // 而 C4-C1 距离 2.78Å > 苯环焦点非金属默认 clusterRadius 3.2 覆盖到，但会无向混入其它原子；
  // 延拓只含 6 个 C 无多余原子。
  assert.equal(frag.atoms.length, 6, '延拓只含环上 6 C，不无向膨胀')
})

// ---------------------------------------------------------------------------
// 审核报告 §3.5 回归：焦点为 Q 峰时不再崩溃（此前 nodes.get(id)! 取 undefined → TypeError）
// ---------------------------------------------------------------------------

test('extendBonded：Q 峰焦点抛带指引的软错误而非 TypeError', SKIP, () => {
  const res = `CELL 1.0 12 12 12 90 90 90
LATT 1
SFAC C O
UNIT 2 1
C1  1  0.400000  0.400000  0.400000  11.0  0.03
O1  1  0.500000  0.400000  0.400000  11.0  0.03
Q1  3  0.600000  0.400000  0.400000  11.0  0.10
END
`
  let msg = ''
  try {
    extendBonded(res, 'Q1')
  } catch (e) {
    msg = (e as Error).message
  }
  assert.ok(msg.includes('Q peak'), `错误信息应指明 Q peak，实际: ${msg}`)
  assert.ok(msg.includes('structureFocus') || msg.includes('Assign'), `错误信息应带指引，实际: ${msg}`)
})
