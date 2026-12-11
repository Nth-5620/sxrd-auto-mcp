import { test } from 'node:test'
import assert from 'node:assert/strict'
import { svd3, kabschR, normalizeRMS, cshm, bestCShM, cshmToConfidence, REF_POLYHEDRA, CONFORMATION_TEMPLATES, deformableTrigonalPrism, bestDeformableCShM, candidatesForCN, type Vec3 } from '../shape.ts'

const P3 = (x: number, y: number, z: number): Vec3 => [x, y, z]

/** Vec3[] → CartCoord[]（normalizeRMS 接受对象） */
const asCart = (v: Vec3[]) => v.map((p) => ({ x: p[0], y: p[1], z: p[2] }))

/** 理想八面体顶点 */
const OCT: Vec3[] = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]

test('svd3: 正交矩阵 SVD 重建', () => {
  // A = 对角缩放的正交
  const A = [[0.5,0,0],[0,1,0],[0,0,2]]
  const { U, S, V } = svd3(A)
  assert.ok(Math.abs(S[0] - 2) < 1e-6 && Math.abs(S[1] - 1) < 1e-6 && Math.abs(S[2] - 0.5) < 1e-6, `奇异值应≈[2,1,0.5]，实际 ${S.map(x=>x.toFixed(2))}`)
  // U 列正交（UᵀU≈I）
  const UtU: number[][] = [0,1,2].map((i) => [0,1,2].map((j) => U.reduce((n, r, k) => n + r[i]*r[j], 0)))
  assert.ok(Math.abs(UtU[0][0]-1)<1e-6 && Math.abs(UtU[1][1]-1)<1e-6 && Math.abs(UtU[2][2]-1)<1e-6, 'U 应正交')
  assert.ok(Math.abs(UtU[0][1])<1e-6 && Math.abs(UtU[0][2])<1e-6 && Math.abs(UtU[1][2])<1e-6, 'U 列应垂直')
})

test('kabschR: 旋转一个八面体后应能找回（理想 CShM=0）', () => {
  // 给八面体施加一个绕 z 的 30° 旋转 + 缩放，Kabsch 应能对齐
  const theta = 30*Math.PI/180
  const Rz = [[Math.cos(theta),-Math.sin(theta),0],[Math.sin(theta),Math.cos(theta),0],[0,0,1]]
  const rotated = OCT.map((v) => [
    Rz[0][0]*v[0]+Rz[0][1]*v[1]+Rz[0][2]*v[2],
    Rz[1][0]*v[0]+Rz[1][1]*v[1]+Rz[1][2]*v[2],
    Rz[2][0]*v[0]+Rz[2][1]*v[1]+Rz[2][2]*v[2],
  ] as Vec3)
  // 归一化后算 CShM（对理想）。用 rotate 后坐标 → normalize → cshm(OCT)
  const Pn = normalizeRMS(asCart(rotated))
  const val = cshm(Pn, OCT)  // P 是旋转后, Q=理想
  assert.ok(Math.abs(val) < 1e-3, `旋转八面体 CShM 应≈0，实际 ${val.toFixed(4)}`)
})

test('cshm: 理想八面体自比 = 0', () => {
  const Pn = normalizeRMS(asCart(OCT))
  const val = cshm(Pn, OCT)
  assert.ok(Math.abs(val) < 1e-4, `理想 CShM 应≈0，实际 ${val.toFixed(4)}`)
})

test('cshm: J-T 拉长 x 15% → CShM > 0', () => {
  const dist = OCT.map((v) => P3(v[0]*1.15, v[1], v[2]) as Vec3)
  const Pn = normalizeRMS(asCart(dist))
  const val = cshm(Pn, OCT)
  assert.ok(val > 0.3, `J-T 扭曲 CShM 应>0.3，实际 ${val.toFixed(3)}`)
  assert.ok(val < 20, `J-T 扭曲 CShM 应<20（轻度），实际 ${val.toFixed(3)}`)
})

test('bestCShM: 对正确 CN+多面体返回可接受 CShM', () => {
  const Pn = normalizeRMS(asCart(OCT))
  const oct = REF_POLYHEDRA.find((p) => p.symbol === 'O:6')!
  const { cshm: val } = bestCShM(Pn, oct)
  assert.ok(val < 0.1, `理想八面体最佳 CShM 应<0.1，实际 ${val.toFixed(3)}`)
})

test('cshmToConfidence: 单调下降 + 界[0,1]', () => {
  assert.equal(cshmToConfidence(0), 1)
  const c1 = cshmToConfidence(0.5), c2 = cshmToConfidence(5)
  assert.ok(c1 > c2, 'CShM 越大置信度越低')
  assert.ok(c2 > 0 && c2 < 1)
  assert.equal(cshmToConfidence(-5), 1) // 负值 clamp 到 1
})

test('normalizeRMS: 单位 RMS', () => {
  const n = normalizeRMS(asCart(OCT))
  let ms = 0
  for (const p of n) ms += p[0]*p[0]+p[1]*p[1]+p[2]*p[2]
  assert.ok(Math.abs(Math.sqrt(ms/6) - 1) < 1e-6, `RMS 应=1，实际 ${Math.sqrt(ms/6)}`)
})

test('REF_POLYHEDRA: 关键多面体在候选表', () => {
  const symbols = REF_POLYHEDRA.map((p) => p.symbol)
  for (const s of ['O:6','T:4','S:4','T:5','S:5','T:6']) {
    assert.ok(symbols.includes(s), `应含 ${s}`)
  }
})

test('③ REF_POLYHEDRA 带点群标记 + 衔接 CSoM', () => {
  const oct = REF_POLYHEDRA.find((p) => p.symbol === 'O:6')!
  assert.equal(oct.pointGroup, 'Oh')
  assert.equal(oct.kind, 'polyhedron')
  const tetra = REF_POLYHEDRA.find((p) => p.symbol === 'T:4')!
  assert.equal(tetra.pointGroup, 'Td')
  // 每个多面体都带点群标记
  assert.ok(REF_POLYHEDRA.every((p) => p.pointGroup && p.kind === 'polyhedron'), '所有多面体应带 pointGroup')
})

test('② CONFORMATION_TEMPLATES 含 chair/boat/planar 环构象模板', () => {
  assert.ok(CONFORMATION_TEMPLATES.some((c) => c.name === 'cyclohexane-chair' && c.kind === 'ring'))
  assert.ok(CONFORMATION_TEMPLATES.some((c) => c.name === 'cyclohexane-boat' && c.kind === 'ring'))
  assert.ok(CONFORMATION_TEMPLATES.some((c) => c.name === 'cyclohexane-planar' && c.kind === 'ring'))
  // 每个构象模板带点群标记
  assert.ok(CONFORMATION_TEMPLATES.every((c) => c.pointGroup && c.kind === 'ring'), '构象模板应带 pointGroup')
})

test('② 椅式模板的 CShM 自比 ≈ 0（同构参考能完美匹配）', () => {
  const chair = CONFORMATION_TEMPLATES.find((c) => c.name === 'cyclohexane-chair')!
  const Pn = normalizeRMS(asCart(chair.vertices))
  const val = cshm(Pn, chair.vertices)
  assert.ok(Math.abs(val) < 1e-3, `椅式模板自比 CShM 应≈0，实际 ${val.toFixed(4)}`)
})

test('① deformableTrigonalPrism: 不同参数生成不同几何（可变形）', () => {
  const v0 = deformableTrigonalPrism(0)
  const v1 = deformableTrigonalPrism(0.5)
  // 顶点应不同（可变形生效）
  const diff = v0.some((p, i) => Math.abs(p[0] - v1[i][0]) > 1e-3 || Math.abs(p[1] - v1[i][1]) > 1e-3)
  assert.ok(diff, '可变形参数应改变顶点')
})

test('① bestDeformableCShM: 对可变形三棱柱观测点能找到合适参数', () => {
  // 生成一个 param=0.3 的三棱柱作为"观测"，bestDeformableCShM 应找到接近 0 的 CShM
  const target = deformableTrigonalPrism(0.3)
  const Pn = normalizeRMS(asCart(target))
  const r = bestDeformableCShM(Pn, [-1, 1], 41)
  assert.ok(r.cshm < 0.5, `可变形匹配应找到低 CShM，实际 ${r.cshm.toFixed(3)} param=${r.param.toFixed(2)}`)
})

test('candidatesForCN: CN 过滤仍正确', () => {
  const c6 = candidatesForCN(6)
  assert.ok(c6.some((p) => p.symbol === 'O:6'))
  assert.ok(c6.every((p) => p.cn === 6))
})
