/**
 * hkl.test.ts —— 原始衍射数据 .hkl 解析器测试（真实数据 + 边界）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseHkl, hklHealthCheck } from '../hkl.ts'

const FIXTURES = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'fixtures-private')

// 真实衍射数据夹具不随源码公开（见 src/olex2/__tests__/fixtures.ts）；缺失时跳过。
const HNO3_HKL = join(FIXTURES, 'HNO3_auto.hkl')
const HAS_HNO3 = existsSync(HNO3_HKL)

test('parseHkl: 真实 HNO3_auto.hkl 解析出大量反射且尾部元数据被过滤', { skip: !HAS_HNO3 && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const text = readFileSync(HNO3_HKL, 'utf-8')
  const refs = parseHkl(text)
  assert.ok(refs.length > 10000, `应解析出>10000条反射，实际 ${refs.length}`)
  // 全部应为整数 hkl（元数据行被过滤）
  assert.ok(refs.every((r) => Number.isInteger(r.h) && Number.isInteger(r.k) && Number.isInteger(r.l)))
  // 首条反射符合 SHELX 格式：h k l F sigma
  const r0 = refs[0]
  assert.equal(typeof r0.h, 'number')
  assert.ok(r0.F > 0, 'F 应为正')
  assert.ok(r0.sigma > 0, 'sigma 应为正')
})

test('parseHkl: 过滤尾部 SHELX 元数据（TITL/CELL/LATT/SYMM/UNIT/HKLF/END 不判为反射）', () => {
  // 构造带完整 SHELX 元数据的 .hkl
  const text = [
    '  -1   0   0 100.0 5.0 1',
    '   0  -1   0 120.0 6.0 1',
    '   0   0   0    0.00    0.00   0',
    '',
    'TITL HNO3_auto in I23',
    'CELL 0.71073  26.743980  26.743980  26.743980 90.0 90.0 90.0',
    'LATT -2',
    'SYMM -x,-y,z',
    'SFAC C H N O Cu',
    'UNIT 266 266 266 266 266',
    'HKLF 4',
    'END',
  ].join('\n')
  const refs = parseHkl(text)
  // 应有 3 条反射：-1 0 0、0 -1 0、0 0 0（衰减标记行也是合法反射数据）；`0 0 0` 不算元数据。
  // 关键断言：元数据行（TITL/CELL/LATT/SYMM/SFAC/UNIT/HKLF/END）全被过滤，未混入。
  assert.equal(refs.length, 3, `元数据行不应判为反射，实际 ${refs.length}`)
  assert.deepEqual(refs[0], { h: -1, k: 0, l: 0, F: 100.0, sigma: 5.0, observed: true })
  assert.deepEqual(refs[1], { h: 0, k: -1, l: 0, F: 120.0, sigma: 6.0, observed: true })
  // `0 0 0 0.00 0.00 0` 衰减标记行：第 6 列是数字相位(0) → parseHkl 判为 observed=true（解析器语义）
  assert.equal(refs[2].h, 0) && assert.equal(refs[2].k, 0) && assert.equal(refs[2].l, 0)
  assert.equal(refs[2].F, 0)
})

test('parseHkl: 非数值/非整数行被忽略（噪声）', () => {
  const text = ['1.5 0 0 10 1 o', 'a b c 10 1 o', '2 3 4 50.5 2.5 s'].join('\n')
  const refs = parseHkl(text)
  // 只有 `2 3 4` 合法；`1.5` 非整数 h 丢弃；`a b c` 丢弃；`s` 弱标记保留为 observed=false
  assert.equal(refs.length, 1)
  assert.deepEqual({ h: refs[0].h, k: refs[0].k, l: refs[0].l, F: refs[0].F, observed: refs[0].observed }, { h: 2, k: 3, l: 4, F: 50.5, observed: false })
})

test('hklHealthCheck: 空输入给 error，健康反射给出统计', () => {
  const empty = hklHealthCheck([])
  assert.equal(empty.n, 0)
  assert.equal(empty.error, 'no reflections parsed')
  const refs = parseHkl('1 0 0 10 2 o\n0 1 0 20 3 o\n2 0 0 30 4 s')
  const h = hklHealthCheck(refs)
  assert.equal(h.n, 3)
  assert.equal(h.meanF, 20)
  assert.equal(h.maxF, 30)
  assert.equal(h.minF, 10)
  // 2 个观测（s 标记的 observed=false）+ 1 个未观测 → 观测比 2/3
  assert.ok(Math.abs(h.observedRatio - 2 / 3) < 1e-9)
})
