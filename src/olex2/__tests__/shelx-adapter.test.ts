import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyShelx, parseLstMetrics, parseRes, ensure80Col, parseLstGeometry } from '../../adapter/shelx.ts'
import { parseFcf } from '../../adapter/fcf.ts'

test('verifyShelx: 三重证据齐全 → success', () => {
  const r = verifyShelx('shelxl', {
    returncode: 0,
    lst: 'Solution found, R1=0.0465, wR2=0.1511, GooF=1.066',
    res: 'CELL 0.71073 10.6 11.7 12.9 90 90 90\nLATT 1\nO1 1 0.1 0.2 0.3 1 0.02\nEND',
  })
  assert.equal(r.success, true)
  assert.ok(r.metrics!.r1 !== undefined, '应提取 R1')
})

test('verifyShelx: 缺 .res 原子 → 失败', () => {
  const r = verifyShelx('shelxt', {
    returncode: 0,
    lst: 'Solution found, R1=0.26',
    res: '', // 空 res → 无原子
  })
  assert.equal(r.success, false)
  assert.ok(r.repairHints!.length > 0, '应有修复提示')
})

test('verifyShelx: returncode≠0 → 失败', () => {
  const r = verifyShelx('shelxl', { returncode: 1, lst: '', res: '' })
  assert.equal(r.success, false)
  assert.match(r.repairHints!.join(' '), /Non-zero exit/)
})

test('parseLstMetrics 提取指标', () => {
  const m = parseLstMetrics('R1 = 0.0465, wR2 = 0.1511, GooF = 1.066, Shift/EsD = 0.01')
  assert.ok(Math.abs(m.r1! - 0.0465) < 1e-6)
  assert.ok(Math.abs(m.wR2! - 0.1511) < 1e-6)
  assert.ok(Math.abs(m.goof! - 1.066) < 1e-6)
  assert.ok(Math.abs(m.shiftSigma! - 0.01) < 1e-6)
})

test('parseRes 提取原子数与空间群', () => {
  const r = parseRes('CELL 0.71 10 11 12 90 90 90\nLATT 2\nCu1 3 0.1 0.2 0.3 1 0.02\nEND')
  assert.equal(r.atomCount, 1)
  assert.equal(r.spaceGroup, 'LATT 2')
})

test('ensure80Col 拆分超长 INS 行', () => {
  const long = 'DFIX 1.5 O1 C1 1.4 O2 C2 1.3 N1 C3 1.2 N2 C4 1.1 N3 C5 1.0 N4 C6 '.repeat(3)
  const out = ensure80Col([long])
  assert.ok(out.length > 1, '超长行应被拆分')
  for (const line of out) assert.ok(line.length <= 80, `行超80: ${line.length}`)
})

test('parseLstGeometry 解析 BOND 段（键长/键角/esd，来自 SHELXL），避免重复造轮子', () => {
  const lst = [
    ' Bond lengths and angles',
    '',
    ' Cu1A^a -        Distance        Angles',
    ' O003_$2   1.9701 (0.0025) ',
    ' O003_$1   1.9701 (0.0025)   92.51 (0.16)',
    ' N004      2.1904 (0.0048)   97.40 (0.10)  97.40 (0.10)',
    '                Cu1A^a          O003_$2       O003_$1',
    '',
    ' Structure factor calculation',
  ].join('\n')
  const bonds = parseLstGeometry(lst)
  assert.equal(bonds.length, 3, '应解析出 3 条键')
  assert.equal(bonds[0].center, 'Cu1A^a')
  assert.equal(bonds[0].neighbor, 'O003_$2')
  assert.ok(Math.abs(bonds[0].distance - 1.9701) < 1e-4)
  assert.ok(Math.abs(bonds[0].distEsd - 0.0025) < 1e-4)
  assert.equal(bonds[1].angles.length, 1)
  assert.ok(Math.abs(bonds[1].angles[0].angle - 92.51) < 1e-4)
  assert.ok(Math.abs(bonds[1].angles[0].esd - 0.16) < 1e-4)
})

test('parseFcf 解析 SHELXL .fcf（权威 F(000) + 反射表）', () => {
  const fcf = [
    '# h,k,l, Fc-squared, Fo-squared, sigma(Fo-squared), status flag',
    'data_cu-btb',
    "_shelx_title 'cu-btb'",
    '_exptl_crystal_F_000      5174.40',
    '_shelx_F_calc_maximum     679.75',
    'loop_',
    ' _refln_index_h',
    ' _refln_index_k',
    ' _refln_index_l',
    ' _refln_F_squared_calc',
    ' _refln_F_squared_meas',
    ' _refln_F_squared_sigma',
    ' _refln_observed_status',
    '   0   3   3     179711.98     169643.89      1609.18 o',
    '   2   3   3        654.84        766.18        20.17 o',
  ].join('\n')
  const d = parseFcf(fcf)
  assert.equal(d.f000, 5174.4)
  assert.equal(d.fCalcMax, 679.75)
  assert.equal(d.reflections.length, 2)
  assert.ok(Math.abs(d.reflections[0].Fc - Math.sqrt(179711.98)) < 1e-3)
  assert.ok(Math.abs(d.reflections[0].Fo - Math.sqrt(169643.89)) < 1e-3)
  assert.equal(d.reflections[0].observed, true)
})
