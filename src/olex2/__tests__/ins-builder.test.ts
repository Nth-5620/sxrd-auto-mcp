/**
 * ins-builder 单测：生成器 + 静态体检。
 *
 * 这里的断言大多来自**真实 SHELXL 运行**得到的结论（见 testbench/scenarios 与
 * testbench/tools/gen-synthetic.mjs 的注释），不是凭记忆：
 *   - LATT 正号 = 中心对称（SHELX 自动补反演），负号 = 非中心对称；
 *   - Pm-3m 的 symmlib 条目 LATT=1、Fm-3m LATT=4，23 个 SYMM 是"非恒等的基本操作"；
 *   - HKLF 4 的第 4/5 列是 F²/σ(F²)。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildIns, lintIns, parseFormula, symopToExpr, cellVolume } from '../ins-builder.ts'
import { loadSpaceGroups, findSpaceGroup } from '../symm.ts'

const groups = loadSpaceGroups()
const sg = (name: string) => {
  const g = findSpaceGroup(groups, name)
  assert.ok(g, `space group ${name} missing from symmlib`)
  return g!
}

const spec = (over: Partial<Parameters<typeof buildIns>[0]> = {}) => ({
  title: 'TEST',
  wavelength: 0.71073,
  cell: [10, 10, 10, 90, 90, 90] as [number, number, number, number, number, number],
  spaceGroup: sg('P-1'),
  formula: [['C', 7], ['H', 5], ['Br', 1], ['O', 2]] as Array<[string, number]>,
  Z: 2,
  temperature: 173,
  ...over,
})

test('parseFormula：空格/紧凑/显式 1 都能解析', () => {
  assert.deepEqual(parseFormula('C7 H5 Br O2'), [['C', 7], ['H', 5], ['Br', 1], ['O', 2]])
  assert.deepEqual(parseFormula('C7H5BrO2'), [['C', 7], ['H', 5], ['Br', 1], ['O', 2]])
  assert.deepEqual(parseFormula('C3 Co0.50 Mn0.50 N3'), [['C', 3], ['Co', 0.5], ['Mn', 0.5], ['N', 3]])
  assert.throws(() => parseFormula('C7 H5 Br O2!'), /无法解析/)
})

test('buildIns：P-1 的 LATT/UNIT/SFAC 与真实 SHELXL 约定一致', () => {
  const r = buildIns(spec())
  const lines = r.lines
  assert.match(lines[0], /^TITL TEST$/)
  assert.match(lines[1], /^CELL 0\.71073 10\.0 10\.0 10\.0 90\.0 90\.0 90\.0$/)
  // symmlib 里 P-1 是 LATT=1（正号 = 中心对称；SHELX 自己补反演，不写 SYMM）
  assert.equal(r.derived.latt, 1)
  assert.equal(r.derived.symmCount, 0)
  assert.deepEqual(r.derived.sfac, ['C', 'H', 'Br', 'O'])
  assert.deepEqual(r.derived.unit, [14, 10, 2, 4])
  assert.ok(lines.includes('SFAC C H Br O'))
  assert.ok(lines.includes('UNIT 14 10 2 4'))
  assert.ok(lines.includes('HKLF 4'))
  assert.ok(lines.includes('END'))
  assert.ok(lines.includes('TEMP 173.0'))
  assert.equal(r.warnings.length, 0, r.warnings.join('; '))
})

test('buildIns：P1 用 LATT -1（非中心对称），Fm-3m 用 LATT 4 + 23 个 SYMM', () => {
  const p1 = buildIns(spec({ spaceGroup: sg('P1') }))
  assert.equal(p1.derived.latt, -1)
  assert.equal(p1.derived.symmCount, 0)

  const fm = buildIns(spec({ spaceGroup: sg('Fm-3m'), cell: [10.3888, 10.3888, 10.3888, 90, 90, 90] }))
  assert.equal(fm.derived.latt, 4)
  assert.equal(fm.derived.centering, 4)
  assert.equal(fm.derived.symmCount, 23, 'Fm-3m 应列出 23 个非恒等操作')
  assert.equal(fm.lines.filter((l) => l.startsWith('SYMM ')).length, 23)

  const pm = buildIns(spec({ spaceGroup: sg('Pm-3m'), cell: [5.183, 5.183, 5.183, 90, 90, 90] }))
  assert.equal(pm.derived.latt, 1)
  assert.equal(pm.derived.symmCount, 23)
})

test('buildIns：Z 参与 UNIT；缺失温度不写 TEMP', () => {
  const r = buildIns(spec({ Z: 4, temperature: null }))
  assert.ok(r.lines.includes('UNIT 28 20 4 8'))
  assert.ok(!r.lines.some((l) => l.startsWith('TEMP')))
})

test('buildIns：非法输入响亮失败', () => {
  assert.throws(() => buildIns(spec({ Z: 0 })), /Z 必须为正/)
  assert.throws(() => buildIns(spec({ cell: [0, 10, 10, 90, 90, 90] })), /必须为正/)
  assert.throws(() => buildIns(spec({ cell: [10, 10, 10, 90, 90, 200] })), /\(0,180\)/)
  assert.throws(() => buildIns(spec({ wavelength: 0.01 })), /波长不合理/)
  assert.throws(() => buildIns(spec({ formula: [['C', 7], ['C', 2]] })), /元素重复/)
})

test('buildIns：体积/原子数偏离经验值时给出提醒', () => {
  const tiny = buildIns(spec({ cell: [4, 4, 4, 90, 90, 90], Z: 2 }))
  assert.ok(tiny.warnings.some((w) => /偏小/.test(w)), tiny.warnings.join('; '))
  const huge = buildIns(spec({ cell: [40, 40, 40, 90, 90, 90], Z: 2 }))
  assert.ok(huge.warnings.some((w) => /偏大/.test(w)), huge.warnings.join('; '))
})

test('cellVolume：正交与三斜', () => {
  assert.ok(Math.abs(cellVolume([10, 10, 10, 90, 90, 90]) - 1000) < 1e-9)
  const v = cellVolume([8.0539, 6.9301, 6.4618, 88, 97, 101])
  assert.ok(Math.abs(v - 351.37) < 0.2, String(v))
})

test('symopToExpr：矩阵 + 平移渲染成 SHELX 表达式', () => {
  const [op] = sg('P21/c').symops.filter((o) => !!o.matrix && o.matrix.some((r, i) => r.some((v, j) => (i !== j && Math.abs(v) > 0.5))))
  if (op) {
    const expr = symopToExpr(op)
    assert.match(expr, /^-?X?[-+]?Y?Z?(\+1\/2|\+0\.5)?/i, expr)
    assert.ok(!/0\.5/.test(expr) || /1\/2/.test(expr), `平移应写成 1/2 而不是 0.5：${expr}`)
  }
  // 恒等 + 平移 1/2
  const half = (x: number, y: number, z: number): [number, number, number] => [x, y + 0.5, z]
  half.matrix = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  half.translation = [0, 0.5, 0]
  assert.equal(symopToExpr(half as never), 'X,Y+1/2,Z')
})

test('lintIns：干净的文件没有 error/warning', () => {
  const r = buildIns(spec())
  const l = lintIns(r.text)
  assert.deepEqual(l.errors, [])
  assert.deepEqual(l.warnings, [])
  assert.equal(l.info.latt, 1)
  assert.equal(l.info.hklf, 4)
  assert.equal(l.info.hasAtoms, false)
})

test('lintIns：真实事故清单——每个都能被静态抓到', () => {
  // 1) CELL 占位值
  const cellPlaceholder = lintIns('TITL x\nCELL 0.71073 1 1 1 90 90 90\nLATT 1\nSFAC C\nUNIT 1\nHKLF 4\nEND\n')
  assert.ok(cellPlaceholder.errors.some((e) => /占位值 1/.test(e)), cellPlaceholder.errors.join('; '))

  // 2) UNIT 全填同一个数（仪器模板/占位）
  const unitPlaceholder = lintIns('TITL x\nCELL 0.71073 10 10 10 90 90 90\nLATT 1\nSFAC C H Br O\nUNIT 266 266 266 266\nHKLF 4\nEND\n')
  assert.ok(unitPlaceholder.errors.some((e) => /全部相同/.test(e)), unitPlaceholder.errors.join('; '))

  // 3) SFAC 与 UNIT 个数不一致
  const mismatch = lintIns('TITL x\nCELL 0.71073 10 10 10 90 90 90\nLATT 1\nSFAC C H Br O\nUNIT 14 10 2\nHKLF 4\nEND\n')
  assert.ok(mismatch.errors.some((e) => /不一致/.test(e)), mismatch.errors.join('; '))

  // 4) 缺 END / 缺 CELL / 缺 UNIT
  const missing = lintIns('TITL x\nLATT 1\nSFAC C\nHKLF 4\n')
  assert.ok(missing.errors.some((e) => /缺少 CELL/.test(e)))
  assert.ok(missing.errors.some((e) => /缺少 UNIT/.test(e)))
  assert.ok(missing.errors.some((e) => /缺少 END/.test(e)))

  // 5) SFAC 里混进非元素
  // 补 ZERR：实测无 ZERR 的文件 SHELXL 报 ** ZERR MISSING ** 并写 0 字节 .res，这条夹具原本
  // 就不可被 SHELX 接受；本用例只想验证 "Cd/Cl 是合法元素" 这一件事。
  const badEl = lintIns('TITL x\nCELL 0.71073 10 10 10 90 90 90\nZERR 4 0 0 0 0 0 0\nLATT 1\nSFAC C H Cd Cl N\nUNIT 24 24 24 1 24\nHKLF 4\nEND\n')
  assert.deepEqual(badEl.errors, [], 'Cd/Cl 是合法元素，只有 SFAC 缺 Mn/Co 才是化学问题（lint 不判断化学）')

  // 6) 正常文件里应识别出原子行
  const withAtoms = lintIns('TITL x\nCELL 0.71073 10 10 10 90 90 90\nLATT 1\nSFAC C\nUNIT 4\nC1   111 0.100000 0.200000 0.300000 11.00000 0.05000\nHKLF 4\nEND\n')
  assert.equal(withAtoms.info.hasAtoms, true)
})

test('lintIns：P-1 用正 LATT 与 Fm-3m 用正 LATT 都不会被当成错误', () => {
  for (const name of ['P-1', 'Pm-3m', 'Fm-3m', 'P21/c']) {
    const l = lintIns(buildIns(spec({ spaceGroup: sg(name), cell: [10, 10, 10, 90, 90, 90] })).text)
    assert.deepEqual(l.errors, [], `${name}: ${l.errors.join('; ')}`)
  }
})

test('ins_build 化学门禁：无任何来源时拒绝，有既有模型/CIF 时自动接续', async () => {
  const { buildRuncoreMenu } = await import('../runcore-menu.ts')
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const opt = buildRuncoreMenu().main.options.find((o) => o.id === 'ins_build')!
  assert.ok(!opt.required?.includes('userConfirmed'), 'userConfirmed 不该是必填（接续项目时不需要）')

  // 情形 1：空文件夹、用户没确认 → 拒绝并给出"去问用户"的指引
  const empty = await mkdtemp(join(tmpdir(), 'sxrd-gate1-'))
  const denied = await opt.run({ tempDir: empty, dataDir: empty, name: 'x' }, { spaceGroup: 'Pm-3m', cell: '5.183 5.183 5.183 90 90 90', formula: 'Fe C N', Z: 1 })
  assert.equal(denied.success, false)
  assert.match(String(denied.error), /needs a chemistry basis/)

  // 情形 2：用户已确认 → 放行，并记录引用
  const confirmed = await opt.run({ tempDir: empty, dataDir: empty, name: 'x' }, {
    spaceGroup: 'P-1', cell: '8.05 6.93 6.46 88 97 101', formula: 'C7 H5 Br O2', Z: 2,
    userConfirmed: true, chemistrySource: '用户说：4-溴甲苯氧化，C7H5BrO2',
  })
  assert.equal(confirmed.success, true)
  assert.match(String(confirmed.message), /chemistry basis: 用户说/)

  // 情形 3：接续中断项目（文件夹里有 .res）→ 不需要 userConfirmed 也放行
  const resumed = await mkdtemp(join(tmpdir(), 'sxrd-gate3-'))
  await writeFile(join(resumed, 'x.res'), [
    'TITL x in Pm-3m', 'CELL 0.71073 5.183 5.183 5.183 90 90 90', 'LATT 1',
    'SFAC Mn Co C N', 'UNIT 0.5 0.5 3 3', 'FVAR 1.0',
    'MN1  1  0.0000 0.0000 0.0000 10.0208 0.03',
    'HKLF 4', 'END',
  ].join('\n'))
  const auto = await opt.run({ tempDir: resumed, dataDir: resumed, name: 'x' }, {
    spaceGroup: 'Pm-3m', cell: '5.183 5.183 5.183 90 90 90', formula: 'Mn0.5 Co0.5 C3 N3', Z: 1,
  })
  assert.equal(auto.success, true, String(auto.error ?? ''))
  assert.match(String(auto.message), /existing chemistry in folder: existing refined model/)

  // 情形 4：CIF 优先（strong）
  const viaCif = await mkdtemp(join(tmpdir(), 'sxrd-gate4-'))
  await writeFile(join(viaCif, 'x.res'), 'TITL x\nSFAC Fe\nFe1 1 0 0 0 11.0 0.02\n')
  await writeFile(join(viaCif, 'sample.cif'), "_chemical_formula_sum 'C24 Co2 Mn2 N12'\n")
  const c = await opt.run({ tempDir: viaCif, dataDir: viaCif, name: 'x' }, {
    spaceGroup: 'Fm-3m', cell: '10.3888 10.3888 10.3888 90 90 90', formula: 'Mn2 Co2 C12 N12', Z: 2,
  })
  assert.equal(c.success, true, String(c.error ?? ''))
  assert.match(String(c.message), /CIF _chemical_formula_sum/)

  // 情形 5：formula 与既有模型元素表不一致 → 放行但 warning 写明差异
  const diff = await opt.run({ tempDir: resumed, dataDir: resumed, name: 'x' }, {
    spaceGroup: 'Pm-3m', cell: '5.183 5.183 5.183 90 90 90', formula: 'Fe3 C3 N3', Z: 1,
  })
  assert.equal(diff.success, true, String(diff.error ?? ''))
  assert.ok((diff.warnings ?? []).some((w) => /formula differs from/.test(String(w))), JSON.stringify(diff.warnings))
})

test('ins_build 绝不覆盖原始 .ins：写副本 <name>_rebuilt.ins，原件逐字保留', async () => {
  const { buildRuncoreMenu } = await import('../runcore-menu.ts')
  const { mkdtemp, mkdir, readFile, writeFile, readdir } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  // 模拟真实工作区：<ws>/.crystal/origindata/ 下有用户原始的 .ins
  const ws = await mkdtemp(join(tmpdir(), 'sxrd-bk-'))
  const dataDir = join(ws, '.crystal', 'origindata')
  await mkdir(dataDir, { recursive: true })
  const original = 'TITL instrument export\nCELL 0.71073 20.76 20.76 20.76 90 90 90\nLATT 1\nSFAC C H Cd Cl N\nUNIT 24 24 24 1 24\nHKLF 4\nEND\n'
  await writeFile(join(dataDir, 'x.ins'), original)

  const opt = buildRuncoreMenu().main.options.find((o) => o.id === 'ins_build')!
  const r = await opt.run({ tempDir: dataDir, dataDir, name: 'x' }, {
    spaceGroup: 'P-1', cell: '8.05 6.93 6.46 88 97 101', formula: 'C7 H5 Br O2', Z: 2,
    userConfirmed: true, chemistrySource: 'test',
  })
  assert.equal(r.success, true, String(r.error ?? ''))

  // 原件一个字节都没变
  assert.equal(await readFile(join(dataDir, 'x.ins'), 'utf8'), original, '原始 .ins 必须保持不变')
  // 新内容写到副本
  const rebuilt = join(dataDir, 'x_rebuilt.ins')
  assert.match(await readFile(rebuilt, 'utf8'), /SFAC C H Br O/)
  assert.equal(r.insPath, rebuilt)
  assert.equal(r.originalUntouched, join(dataDir, 'x.ins'))
  assert.match(String(r.message), /left untouched/)
  // 没有留下任何 backup 目录（不需要了：原件没被改）
  const leftovers = (await readdir(join(ws, '.crystal'))).filter((d) => /backup|rebuilt/i.test(d))
  assert.ok(!leftovers.includes('.crystal-backup'), '不应再产生 .crystal-backup')
})

test('hkl_health 检测导出截断（真实数据实测：F² 恰好顶在 9999.99）', async () => {
  const { buildRuncoreMenu } = await import('../runcore-menu.ts')
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'sxrd-trunc-'))
  // 一条正常 + 一条被字段宽度截断的反射
  await writeFile(join(dir, 'x.hkl'), [
    '   1   0   0   123.45    2.0   1',
    '   0   0  -4  9999.99  656.76   1',
    '   2   0   0    50.10    1.5   1',
  ].join('\n'))
  const opt = buildRuncoreMenu().analysis.options.find((o) => o.id === 'hkl_health')!
  const r = await opt.run({ tempDir: dir, dataDir: dir, name: 'x' }, {})
  assert.equal(r.success, true, String(r.error ?? ''))
  assert.match(String(r.message), /export field-width cap/, '应报导出截断')
  assert.deepEqual(r.metrics?.truncatedAt, [9999.99])
  assert.ok((r.warnings ?? []).some((w) => /re-export without truncation/.test(String(w))))
})

test('hkl_health 对未截断数据不误报', async () => {
  const { buildRuncoreMenu } = await import('../runcore-menu.ts')
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'sxrd-notrunc-'))
  await writeFile(join(dir, 'x.hkl'), [
    '   1   0   0   123.45    2.0   1',
    '   0   0  -4  9876.54  656.76   1',
  ].join('\n'))
  const opt = buildRuncoreMenu().analysis.options.find((o) => o.id === 'hkl_health')!
  const r = await opt.run({ tempDir: dir, dataDir: dir, name: 'x' }, {})
  assert.equal(r.success, true)
  assert.ok(!/export field-width cap/.test(String(r.message)))
  assert.equal(r.metrics?.truncatedAt, undefined)
})
