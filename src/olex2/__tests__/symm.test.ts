import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSpaceGroups, findSpaceGroup, expandSymmetry, deriveSpaceGroupFromRes, type SpaceGroup } from '../symm.ts'

// 用内联的 symmlib.xld 片段（P1, P-1, P2, Im-3 各一小段）测试解析
const SAMPLE = `
<P1 #="1" LATT="-1" HS="P 1" FULL="P 1">
<P-1 #="2" LATT="1" HS="-P 1" FULL="P -1" 
 <1 "-X,-Y,-Z">
>
<P2 FULL="P 1 2 1" #="3" AXIS="b" LATT="-1" HS="P 2y" 
 <1 "-X,Y,-Z">
>
<Im-3 #="204" LATT="2" HS="-I 2 2 3" FULL="I m -3" 
 <1 "Z,X,Y">
 <2 "Y,Z,X">
 <3 "-Y,-Z,X">
 <4 "Z,-X,-Y">
 <5 "-Y,Z,-X">
 <6 "-Z,-X,Y">
 <7 "-Z,X,-Y">
 <8 "Y,-Z,-X">
 <9 "-X,-Y,Z">
 <10 "X,-Y,-Z">
 <11 "-X,Y,-Z">
>
`

test('解析空间群表', () => {
  const sgs = parseSpaceGroups(SAMPLE)
  assert.equal(sgs.length, 4)
  assert.equal(sgs[0].name, 'P1')
  assert.equal(sgs[1].name, 'P-1')
  assert.equal(sgs[3].name, 'Im-3')
  assert.equal(sgs[3].number, 204)
  assert.equal(sgs[3].latt, 2)
})

test('P-1：反演对称操作（parseSpaceGroups 补恒等 → 2 op）', () => {
  const sgs = parseSpaceGroups(SAMPLE)
  const pn1 = findSpaceGroup(sgs, 'P-1')!
  assert.ok(pn1, '找到 P-1')
  // 恒等 + 反演 -X,-Y,-Z（symmlib.xld 只列非恒等操作，parseSpaceGroups 现补恒等——docs/40 §2.2）
  assert.equal(pn1.symops.length, 2)
  // 恒等是首项
  const id = pn1.symops[0]
  assert.ok(Math.abs(id(0.25, 0.5, 0.75)[0] - 0.25) < 1e-9 && Math.abs(id(0.25, 0.5, 0.75)[1] - 0.5) < 1e-9)
  // 反演是第 2 项
  const r = pn1.symops[1](0.25, 0.5, 0.75)
  assert.ok(Math.abs(r[0] + 0.25) < 1e-9 && Math.abs(r[1] + 0.5) < 1e-9 && Math.abs(r[2] + 0.75) < 1e-9)
})

test('P2：沿 b 轴的 2 重轴（补恒等 → 2 op）', () => {
  const sgs = parseSpaceGroups(SAMPLE)
  const p2 = findSpaceGroup(sgs, 'P2')!
  assert.equal(p2.symops.length, 2)  // 恒等 + -X,Y,-Z
  const r = p2.symops[1](0.3, 0.4, 0.6)
  assert.ok(Math.abs(r[0] + 0.3) < 1e-9 && Math.abs(r[1] - 0.4) < 1e-9 && Math.abs(r[2] + 0.6) < 1e-9)
})

test('Im-3：体心 + 24 个对称操作（11 + 补恒等 + LATT>0 补反演后闭包）', () => {
  const sgs = parseSpaceGroups(SAMPLE)
  const im3 = findSpaceGroup(sgs, 'Im-3')!
  assert.equal(im3.symops.length, 24)  // 点群 m-3 阶 24（symmlib 只列 11 非恒等，补反演后闭包）
  assert.equal(im3.CENTERING.length, 2)  // 体心：0,0,0 + 0.5,0.5,0.5
})

test('expandSymmetry：Im-3 一个原子 → 48 个等效原子（24 op × 2 centering，一般位置真值）', () => {
  const sgs = parseSpaceGroups(SAMPLE)
  const im3 = findSpaceGroup(sgs, 'Im-3')!
  const out = expandSymmetry(im3, [{ x: 0.1, y: 0.2, z: 0.3 }])
  assert.equal(out.length, 24 * 2)  // 24 操作(闭包后) × 2 体心中心 = Im-3 一般位置多重度 48
  // 坐标都应规约到 [0,1)
  for (const a of out) {
    assert.ok(a.x >= 0 && a.x < 1, `x 规约: ${a.x}`)
    assert.ok(a.y >= 0 && a.y < 1, `y 规约: ${a.y}`)
    assert.ok(a.z >= 0 && a.z < 1, `z 规约: ${a.z}`)
  }
})

test('解析真实 symmlib.xld（Im-3 #204 在表里，补反演闭包 → 24 op）', () => {
  const sgs = parseSpaceGroups(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'samples', 'symmlib.xld'), 'utf-8'))
  assert.ok(sgs.length >= 200, `应解析 200+ 空间群，实际 ${sgs.length}`)
  const im3 = findSpaceGroup(sgs, 'Im-3')
  assert.ok(im3, 'Im-3 应在真实表里')
  assert.equal(im3!.number, 204)
  assert.equal(im3!.symops.length, 24)  // 点群阶 24
})

// ---- deriveSpaceGroupFromRes：从 .res/.ins 原文提取 LATT+SYMM 构造空间群 ----

const IM3_RES = `
LATT 2
SYMM -X,-Y,+Z
SYMM -X,+Y,-Z
SYMM +X,-Y,-Z
SYMM +Z,+X,+Y
SYMM +Z,-X,-Y
SYMM -Z,-X,+Y
SYMM -Z,+X,-Y
SYMM +Y,+Z,+X
SYMM -Y,+Z,-X
SYMM +Y,-Z,-X
SYMM -Y,-Z,+X
`

test('deriveSpaceGroupFromRes：Im-3 从 LATT+SYMM 推导（LATT>0 补反演闭包 → 24 操作）+ 体心', () => {
  const sg = deriveSpaceGroupFromRes(IM3_RES)
  assert.ok(sg, '应推导出空间群')
  assert.equal(sg!.latt, 2)
  // 11 条 SYMM + 恒等 + 反演 → 闭包 = 24 操作（点群 m-3 阶 24）
  assert.equal(sg!.symops.length, 24)
  assert.equal(sg!.CENTERING.length, 2)  // 体心
  // 恒等操作必须存在（expandSymmetry 假定操作组含恒等）
  const idOp = sg!.symops.find((op) => {
    const r = op(0.3, 0.4, 0.5)
    return Math.abs(r[0] - 0.3) < 1e-9 && Math.abs(r[1] - 0.4) < 1e-9 && Math.abs(r[2] - 0.5) < 1e-9
  })
  assert.ok(idOp, '应含恒等操作')
})

test('deriveSpaceGroupFromRes + expandSymmetry：不对称单元原子 → 完整晶胞对称等效原子', () => {
  const sg = deriveSpaceGroupFromRes(IM3_RES)!
  // 24 操作 × 体心 2 中心 = 48（Im-3 一般位置真值）。
  const out = expandSymmetry(sg, [{ x: 0.1, y: 0.2, z: 0.3 }])
  assert.equal(out.length, 24 * 2)
  for (const a of out) {
    assert.ok(a.x >= 0 && a.x < 1, `x 规约: ${a.x}`)
  }
  // 原原子（恒等操作）必须保留
  const orig = out.find((a) => Math.abs(a.x - 0.1) < 1e-5 && Math.abs(a.y - 0.2) < 1e-5 && Math.abs(a.z - 0.3) < 1e-5)
  assert.ok(orig, '恒等操作应保留原不对称单元原子')
})

test('deriveSpaceGroupFromRes：无 SYMM 时退化 P1（恒等）', () => {
  const sg = deriveSpaceGroupFromRes('LATT 1\nSFAC C O\n')
  assert.ok(sg, '应退化到 P1 组')
  assert.equal(sg!.symops.length, 1)  // 只有恒等
})

// ---- 审核报告 §3.1 回归：parseSymop 六类系统性解析错误 ----
// 实测旧实现的错误行为：X-Y 丢 −Y、1/2-X 解析为 +x、0.333333+Z 把平移当系数、
// Y+0.5 丢平移、-0.5-X / X,0.5,Z 丢常数项。

import { parseSymop } from '../symm.ts'

test('parseSymop：复合轴项 X-Y,X,Z（R 心群核心旋转，−Y 项不得丢失）', () => {
  const op = parseSymop('X-Y,X,Z')
  assert.deepEqual(op.matrix![0], [1, -1, 0])
  const r = op(0.2, 0.3, 0.4)
  assert.ok(Math.abs(r[0] - (0.2 - 0.3)) < 1e-9, `x 输出应为 -0.1，实际 ${r[0]}`)
  assert.ok(Math.abs(r[1] - 0.2) < 1e-9 && Math.abs(r[2] - 0.4) < 1e-9)
})

test('parseSymop：1/2-X（分数在前、轴在后，符号与平移不得双错）', () => {
  const op = parseSymop('1/2-X')
  assert.ok(Math.abs(op(0.1, 0, 0)[0] - 0.4) < 1e-9, `f(0.1) 应为 0.4，实际 ${op(0.1, 0, 0)[0]}`)
})

test('parseSymop：0.333333+Z（常数是平移不是系数；单轴表达式不含 undefined）', () => {
  const op = parseSymop('0.333333+Z')
  assert.deepEqual(op.matrix![0], [0, 0, 1])
  const r = op(0.1, 0.2, 0.7)
  assert.ok(Math.abs(r[0] - (0.7 + 1 / 3)) < 1e-5, `输出应为 1.0333，实际 ${r[0]}`)
  r.forEach((v) => assert.ok(Number.isFinite(v), '输出不得含 NaN/undefined'))
})

test('parseSymop：Y+0.5（轴在前、平移在后——SHELX .res 惯用写法，平移不得丢失）', () => {
  const op = parseSymop('Y+0.5')
  const r = op(0.1, 0.2, 0.3)
  assert.ok(Math.abs(r[0] - 0.7) < 1e-9, `输出应为 0.7，实际 ${r[0]}`)
})

test('parseSymop：-0.5-X 与 X,0.5,Z（负平移与纯常数分量）', () => {
  const neg = parseSymop('-0.5-X')
  assert.ok(Math.abs(neg(0.1, 0, 0)[0] - (-0.6)) < 1e-9, `f(0.1) 应为 -0.6，实际 ${neg(0.1, 0, 0)[0]}`)
  const mid = parseSymop('X,0.5,Z')
  const r = mid(0.1, 0.9, 0.3)
  assert.ok(Math.abs(r[1] - 0.5) < 1e-9, `y 输出应为常数 0.5，实际 ${r[1]}`)
  assert.ok(Math.abs(r[0] - 0.1) < 1e-9 && Math.abs(r[2] - 0.3) < 1e-9)
})

test('parseSymop：P21/c 惯用写法 -X,Y+0.5,0.5-Z 全语义正确', () => {
  const op = parseSymop('-X,Y+0.5,0.5-Z')
  const r = op(0.11, 0.22, 0.33)
  assert.ok(Math.abs(r[0] + 0.11) < 1e-9 && Math.abs(r[1] - 0.72) < 1e-9 && Math.abs(r[2] - 0.17) < 1e-9)
  assert.deepEqual(op.matrix, [[-1, 0, 0], [0, 1, 0], [0, 0, -1]])
})

// ---- 审核报告 §3.1 下游后果回归：P21/c 型 .res 识别与 R 心群展开 ----

const P21C_RES = `
CELL 1.54184 7.0 8.0 9.0 90 100 90
LATT 1
SYMM -X,Y+0.5,0.5-Z
SYMM -X,-Y,-Z
SYMM X,-Y+0.5,Z-0.5
`

test('deriveSpaceGroupFromRes：P21/c 型 SYMM（轴前平移后）不再识别失败', () => {
  const sg = deriveSpaceGroupFromRes(P21C_RES)
  assert.ok(sg)
  // 3 条 SYMM + 补恒等 = 4 操作（P21/c 一般位置多重度 4）
  assert.equal(sg!.symops.length, 4)
  const out = expandSymmetry(sg!, [{ x: 0.1, y: 0.2, z: 0.3 }])
  assert.equal(out.length, 4, `P21/c 一般位置应展开 4 个，实际 ${out.length}`)
})

test('parseSpaceGroups：真实表内 P21/c 名字完整（#14 名字不得截断为 P21）', () => {
  const sgs = parseSpaceGroups(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'samples', 'symmlib.xld'), 'utf-8'))
  const p21c = findSpaceGroup(sgs, 'P21/c')
  assert.ok(p21c, 'P21/c 应在表内且名字完整')
  assert.equal(p21c!.number, 14)
  assert.equal(p21c!.name, 'P21/c')
  // 含 / 的条目应有 80+ 个
  const slashNames = sgs.filter((s) => s.name.includes('/'))
  assert.ok(slashNames.length >= 80, `含 / 空间群应 ≥80，实际 ${slashNames.length}`)
})

test('parseSpaceGroups + expandSymmetry：R-3c（#167, LATT 3）一般位置 36 重不缺项', () => {
  const sgs = parseSpaceGroups(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'samples', 'symmlib.xld'), 'utf-8'))
  const r3c = findSpaceGroup(sgs, 'R-3c')
  assert.ok(r3c, 'R-3c 应在表内')
  assert.equal(r3c!.number, 167)
  assert.equal(r3c!.latt, 3)
  // R-3c 一般位置多重度 36（18 op × R 心 2 平移，含恒等）
  const out = expandSymmetry(r3c!, [{ x: 0.11, y: 0.23, z: 0.37 }])
  assert.equal(out.length, 36, `R-3c 一般位置应展开 36 个，实际 ${out.length}`)
})

// ---- 审核报告 #9 / §4.4 回归：特殊位置去重 0/1 边界 ----

test('expandSymmetry：特殊位置 0/1 边界（x=1.1e-6 与镜像 0.9999989 判同点）', () => {
  // P-1：恒等 + 反演。x=1.1e-6 的反演像 -1.1e-6 → wrap 后 0.9999989，
  // 环面上与原点距离 2.2e-6 < 1e-5 → 只应输出 1 个原子
  const sgs = parseSpaceGroups(SAMPLE)
  const pm1 = findSpaceGroup(sgs, 'P-1')!
  const out = expandSymmetry(pm1, [{ x: 1.1e-6, y: 0.5, z: 0.5 }])
  assert.equal(out.length, 1, `P-1 原点特殊位置应只展开 1 个原子，实际 ${out.length}`)
})
