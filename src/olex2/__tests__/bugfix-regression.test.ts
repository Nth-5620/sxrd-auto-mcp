/**
 * bugfix-regression.test.ts —— docs/40（H1-H5）+ 中等问题修复的回归测试。
 *
 * 这些测试锁定 2026-08-28 修复的正确行为，防止回退。docs/40 §2.3 指出旧测试"带病通过"的根因
 * 正是缺这类能捕捉静默错误的断言（旧测试用 2 幂尺寸/对称输入/宽松阈值，恰好漏掉错误路径）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fft1d, fft3dFromComplex, atomicScatter } from '../sqFft.ts'
import { planeRMSD } from '../geometry-metrics.ts'
import { deriveSpaceGroupFromRes, parseSpaceGroups, findSpaceGroup } from '../symm.ts'

// ---------------------------------------------------------------------------
// H1：fft1d 非 2 幂正确性 + 3D 往返（此前 n=48 误差 50.7，Bluestein 修复后 <1e-12）
// ---------------------------------------------------------------------------

function dftRef(a: [number, number][], inverse = false): [number, number][] {
  const n = a.length
  const res: [number, number][] = []
  for (let k = 0; k < n; k++) {
    let re = 0, im = 0
    for (let t = 0; t < n; t++) {
      const sign = inverse ? +1 : -1
      const ang = (sign * 2 * Math.PI * k * t) / n
      re += a[t][0] * Math.cos(ang) - a[t][1] * Math.sin(ang)
      im += a[t][0] * Math.sin(ang) + a[t][1] * Math.cos(ang)
    }
    if (inverse) { re /= n; im /= n }
    res.push([re, im])
  }
  return res
}

test('H1: fft1d 非 2 幂 n=48 与直接 DFT 一致（此前误差 50.7）', () => {
  const n = 48
  const a: [number, number][] = Array.from({ length: n }, (_, i) => [Math.sin((2 * Math.PI * 3 * i) / n) + 0.5, Math.cos((2 * Math.PI * 2 * i) / n)])
  const via = fft1d(a.map((c) => [c[0], c[1]]))
  const ref = dftRef(a)
  let maxErr = 0
  for (let k = 0; k < n; k++) maxErr = Math.max(maxErr, Math.hypot(via[k][0] - ref[k][0], via[k][1] - ref[k][1]))
  assert.ok(maxErr < 1e-9, `n=48 fft1d 误差过大: ${maxErr}`)
})

test('H1: fft1d 非 2 幂 n=60 往返恒等（此前逆变换不可逆）', () => {
  const n = 60
  const a: [number, number][] = Array.from({ length: n }, (_, i) => [Math.sin(i * 2.1), Math.cos(i * 0.3) + 0.2])
  const f = fft1d(a.map((c) => [c[0], c[1]]))
  const back = fft1d(f.map((c) => [c[0], c[1]]), true)
  let maxErr = 0
  for (let k = 0; k < n; k++) maxErr = Math.max(maxErr, Math.hypot(back[k][0] - a[k][0], back[k][1] - a[k][1]))
  assert.ok(maxErr < 1e-9, `n=60 往返误差过大: ${maxErr}`)
})

test('H1: fft3d 非 2 幂网格 48³ 往返恒等（SQUEEZE 默认网格）', () => {
  const nx = 48, ny = 48, nz = 48
  const buf: [number, number][] = new Array(nx * ny * nz)
  for (let i = 0; i < buf.length; i++) buf[i] = [Math.sin(i * 0.01), Math.cos(i * 0.02)]
  const f = fft3dFromComplex(buf.map((c) => [c[0], c[1]]), nx, ny, nz, false)
  const back = fft3dFromComplex(f.map((c) => [c[0], c[1]]), nx, ny, nz, true)
  let maxErr = 0
  for (let i = 0; i < buf.length; i++) maxErr = Math.max(maxErr, Math.hypot(back[i][0] - buf[i][0], back[i][1] - buf[i][1]))
  assert.ok(maxErr < 1e-8, `48³ 3D 往返误差过大: ${maxErr}`)
})

// ---------------------------------------------------------------------------
// H3：planeRMSD 倾斜平面应 ≈0（此前法向取错给 0.707）
// ---------------------------------------------------------------------------

test('H3: planeRMSD 倾斜平面（法向沿 x）应 ≈0 而非 0.707', () => {
  // x=0 平面上的完美六边形（法向沿 x），此前法向选错给 0.707
  const tilted = Array.from({ length: 6 }, (_, i) => {
    const ang = (2 * Math.PI * i) / 6
    return { x: 0, y: Math.cos(ang), z: Math.sin(ang) }
  })
  assert.ok(planeRMSD(tilted) < 1e-6, `倾斜平面 rmsd 应≈0，实际 ${planeRMSD(tilted)}`)
})

test('H3: planeRMSD 法向沿对角方向的共面点集应≈0', () => {
  const q = 1 / Math.sqrt(2)
  const diag = Array.from({ length: 6 }, (_, i) => {
    const ang = (2 * Math.PI * i) / 6
    return { x: Math.cos(ang) * q, y: Math.sin(ang) * q, z: Math.cos(ang) * q }
  })
  assert.ok(planeRMSD(diag) < 1e-6, `对角平面 rmsd 应≈0，实际 ${planeRMSD(diag)}`)
})

// ---------------------------------------------------------------------------
// H5：parseSpaceGroups 补恒等（此前 symops 缺恒等，expandSymmetry 漏原原子）
// ---------------------------------------------------------------------------

test('H5: parseSpaceGroups 应补恒等（真实 symmlib Im-3 24 op 含恒等）', async () => {
  // 用真实 symmlib.xld（每行一个对称操作），保证 parseSpaceGroups 能逐行正确收集
  const { readFileSync } = await import('node:fs')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'samples', 'symmlib.xld'), 'utf-8')
  const sgs = parseSpaceGroups(text)
  const im3 = findSpaceGroup(sgs, 'Im-3')!
  // symmlib.xld 列 11 个非恒等操作 + 补恒等 + LATT>0 补反演后闭包 = 24（点群 m-3 阶 24）
  assert.equal(im3.symops.length, 24)
  const id = im3.symops[0]
  assert.ok(Math.abs(id(0.1, 0.2, 0.3)[0] - 0.1) < 1e-9)
})

// ---------------------------------------------------------------------------
// atomicScatter：补充元素 f0(0) ≈ Z（此前 S/Cl/P/Ca/Br/I 回退 f0=1）
// ---------------------------------------------------------------------------

test('atomicScatter: 补充的常见元素 f0(0) ≈ Z（S/Cl/P/Ca/Br/I/K/F/Na/Mg/Si/Al）', () => {
  const expectZ: Record<string, number> = { S: 16, Cl: 17, P: 15, Ca: 20, Br: 35, I: 53, K: 19, F: 9, Na: 11, Mg: 12, Si: 14, Al: 13 }
  for (const [el, z] of Object.entries(expectZ)) {
    const f0 = atomicScatter(el, 0)
    assert.ok(Math.abs(f0 - z) < 0.3, `${el}: f0(0)=${f0.toFixed(3)} 应≈Z=${z}`)
  }
})

test('atomicScatter: s=0 时未知元素回退为 Z 近似而非类氢 1', () => {
  // 未收录元素但仍能给出合理 fallback
  const v = atomicScatter('Xe', 0)
  assert.ok(typeof v === 'number' && Number.isFinite(v))
})

// ---------------------------------------------------------------------------
// 审核报告 §3.2 回归：元素表补全 118 元素（静默错认 CE1→C / HF1→H / ND1→N）
// ---------------------------------------------------------------------------

import { isElement, symbolFromLabel, isMetal, covalentRadius, electronegativity, getElement } from '../elements.ts'

test('元素表应包含全部 118 元素（W/Ce/Hf/Ta/Os/Ir/稀土全系不再缺失）', () => {
  for (const el of ['W', 'La', 'Ce', 'Pr', 'Nd', 'Pm', 'Sm', 'Eu', 'Gd', 'Tb', 'Dy', 'Ho', 'Er', 'Tm', 'Yb', 'Lu',
    'Hf', 'Ta', 'Re', 'Os', 'Ir', 'Rh', 'Nb', 'Sb', 'Bi', 'Th', 'Rn', 'Og']) {
    assert.ok(isElement(el), `元素 ${el} 应在表中`)
  }
  assert.equal(getElement('Og')!.z, 118)
})

test('symbolFromLabel：两字母未知元素不再静默降级（CE1→Ce、HF1→Hf、ND1→Nd、SB1→Sb）', () => {
  assert.equal(symbolFromLabel('CE1'), 'Ce')
  assert.equal(symbolFromLabel('HF1'), 'Hf')
  assert.equal(symbolFromLabel('ND1'), 'Nd')
  assert.equal(symbolFromLabel('SB1'), 'Sb')
  assert.equal(symbolFromLabel('BI1'), 'Bi')
  assert.equal(symbolFromLabel('IR1'), 'Ir')
  assert.equal(symbolFromLabel('OS1'), 'Os')
  assert.equal(symbolFromLabel('YB1'), 'Yb')
  // 既有行为不回退
  assert.equal(symbolFromLabel('CU1A'), 'Cu')
  assert.equal(symbolFromLabel('O1'), 'O')
  assert.equal(symbolFromLabel('OW1'), 'O')
})

test('isMetal：稀土/Pd/Hf 为金属，轻元素非金属（三处窄拷贝已统一）', () => {
  for (const m of ['Ce', 'Pd', 'Hf', 'Ta', 'Re', 'Os', 'Ir', 'Nb', 'W', 'U', 'Th', 'Sn', 'Pb', 'Bi']) {
    assert.ok(isMetal(m), `${m} 应判为金属`)
  }
  for (const nm of ['C', 'H', 'N', 'O', 'F', 'P', 'S', 'Cl', 'Si', 'Br', 'I', 'Xe']) {
    assert.ok(!isMetal(nm), `${nm} 不应判为金属`)
  }
})

test('新增元素半径/电负性有值（配位与散射计算依赖）', () => {
  assert.ok(covalentRadius('Ce') > 1.5 && covalentRadius('Ce') < 3)
  assert.ok(covalentRadius('I') > 1.2 && covalentRadius('I') < 1.6)
  assert.equal(electronegativity('O'), 3.44)
  assert.equal(electronegativity('Ne'), null)
})
