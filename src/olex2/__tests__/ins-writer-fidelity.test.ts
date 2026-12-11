/**
 * ins-writer-fidelity.test.ts —— 「Olex2 的 ins 编辑器为什么从不把 SHELX 惹毛」的移植验收。
 *
 * 起因（2026-12-11）：本仓库此前生成的 .ins 会被 SHELXL 直接拒收（0 字节 .res），而 Olex2
 * 导出的 .ins 几乎不会。逐行读 Olex2 源码（xlib/ins.cpp, xlib/label_corrector.h）后结论是：
 *
 *   1. Olex2 **从不写文本**——它写的是内部模型（TAsymmUnit/RefinementModel）的序列化结果，
 *      而序列化前 FixTypeListAndLabels() 会先把会在 SHELX 里致命的构造修掉（标签长度/重名、
 *      SFAC 覆盖、UNIT 个数对齐）。所以"合法"是结构保证的，不是写出来再校验的。
 *   2. 折行走 HyphenateIns：断在空格、行尾 " ="、**续行必须以空格开头**。
 *
 * 本文件把这两条固化成测试。凡是标 [real-shelxl] 的用例都真的调用 bin/shelxl.exe 判定，
 * 其余用 lintIns 的实测规则表判定（那份表本身也是拿真实 SHELX 逐条试出来的）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, stat, copyFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'

import { parseIns, generateIns, generateInsEx, normalizeInsModel, hyphenateIns, type InsModel } from '../ins.ts'
import { applyDecisions, type Decision } from '../insgen.ts'
import { lintIns } from '../ins-builder.ts'
import { preflightIns, type Kctx } from '../runcore.ts'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN_DIR = join(PKG_ROOT, 'bin')
const SHELXL = join(BIN_DIR, 'shelxl.exe')
const HAS_SHELXL = existsSync(SHELXL)
// 真实衍射数据夹具不随源码公开（见 fixtures.ts），放到仓库外的 fixtures-private/
const PRIVATE_FIXTURES = join(PKG_ROOT, 'fixtures-private')
const hasPrivateFixtures = () => existsSync(join(PRIVATE_FIXTURES, 'e2e', 'sample_pmmm.res'))
const FIXTURE_RES = join(PRIVATE_FIXTURES, 'e2e', 'sample_pmmm.res')
const FIXTURE_HKL = join(PRIVATE_FIXTURES, 'e2e', 'sample_pmmm.hkl')

// ---------------------------------------------------------------------------
// 一、HyphenateIns 的折行契约（Olex2 xlib/ins.cpp:1566 的逐行移植）
// ---------------------------------------------------------------------------

test('hyphenateIns：短行原样返回，不做任何改写', () => {
  assert.deepEqual(hyphenateIns('SIMU 0.01 0.02 2 C1 C2'), ['SIMU 0.01 0.02 2 C1 C2'])
  assert.deepEqual(hyphenateIns('REM ' + 'x'.repeat(30)), ['REM ' + 'x'.repeat(30)])
})

test('hyphenateIns：断在空格处、行尾 "="、续行以空格开头（SHELX 唯一接受的组合）', () => {
  const names = Array.from({ length: 20 }, (_, i) => `C${String(i + 1).padStart(3, '0')}`)
  const line = `SIMU 0.01 0.02 2 ${names.join(' ')}`
  const out = hyphenateIns(line)
  assert.ok(out.length > 1, '20 原子的 SIMU 必须折行')
  for (const l of out) assert.ok(l.length <= 79, `折后行超 79：${l.length} ${l}`)
  // 除末行外，每行都以 " =" 结尾；除首行外，每行都以空格开头
  for (let i = 0; i < out.length - 1; i++) assert.match(out[i], / =$/, `第 ${i + 1} 段应以 " =" 结尾`)
  for (let i = 1; i < out.length; i++) assert.match(out[i], /^\s/, `第 ${i + 1} 段必须以空格开头（否则 SHELX: BAD CONTINUATION LINE）`)
  // token 不被撕开：拼回去应与输入等价（" =" 换成空格、前导空格去掉）
  const rejoined = out
    .map((l, i) => (i < out.length - 1 ? l.replace(/ =$/, '') : l))
    .map((l, i) => (i > 0 ? l.replace(/^ /, '') : l))
    .join(' ')
  assert.equal(rejoined.replace(/\s+/g, ' ').trim(), line.replace(/\s+/g, ' ').trim(), '折行不得增删 token 或改值')
})

test('hyphenateIns：无法在空格处断开时**抛错**，绝不硬切（硬切会静默改数值）', () => {
  const monster = 'X'.repeat(200)
  assert.throws(() => hyphenateIns(monster), /cannot wrap/)
})

test('hyphenateIns：TITL/REM 这类纯文本允许硬切（插空格不改变科学内容）', () => {
  const longTitle = `TITL ${'a'.repeat(120)}`
  const out = hyphenateIns(longTitle)
  assert.ok(out.length > 1)
  for (const l of out) assert.ok(l.length <= 79)
  for (let i = 1; i < out.length; i++) assert.match(out[i], /^\s/, '续行仍须以空格开头')
  // 去掉折行标记与插入的空格后，原文必须完整保留（空白对标题无意义，只比较非空白字符）
  const rejoined = out
    .map((l, i) => (i < out.length - 1 ? l.replace(/ =$/, '') : l))
    .map((l, i) => (i > 0 ? l.replace(/^ /, '') : l))
    .join('')
  assert.equal(rejoined.replace(/\s+/g, ''), longTitle.replace(/\s+/g, ''), '文本行硬切不得丢字')
})

test('hyphenateIns 幂等：已经合规的行再跑一次不变', () => {
  const line = `SIMU 0.01 0.02 2 ${Array.from({ length: 20 }, (_, i) => `C${i + 1}`).join(' ')}`
  const once = hyphenateIns(line)
  const twice = once.flatMap((l) => hyphenateIns(l))
  assert.deepEqual(twice, once)
})

// ---------------------------------------------------------------------------
// 二、写入前归一化（Olex2 FixTypeListAndLabels + LabelCorrector 的等价物）
// ---------------------------------------------------------------------------

function readModel(file: string): InsModel {
  return parseIns(readFileSync(file, 'utf-8')).model
}

test('normalizeInsModel：标签超 4 字符被截断（SHELX: ATOM NAMES NOT ALLOWED）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  m.atoms[0].name = 'ZN0001'
  const { model, warnings } = normalizeInsModel(m)
  assert.equal(model.atoms[0].name, 'ZN00', '应截到 4 字符')
  assert.ok(warnings.some((w) => /ZN0001/.test(w)), '必须留下 warning（不静默改模型）')
})

test('normalizeInsModel：重名标签被改掉（SHELX: DUPLICATE ATOM … IN RESIDUE 0）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  const dup = m.atoms[0].name
  m.atoms[1].name = dup
  const { model, warnings } = normalizeInsModel(m)
  const names = model.atoms.map((a) => a.name)
  assert.notEqual(names[0], names[1], '名字必须唯一')
  assert.ok(warnings.some((w) => /duplicates another atom/.test(w)))
})

test('normalizeInsModel：标签里的空格/下划线被去掉（会切错列）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  m.atoms[0].name = 'Z N_1'
  const { model } = normalizeInsModel(m)
  assert.doesNotMatch(model.atoms[0].name, /[\s_]/)
  assert.ok(model.atoms[0].name.length <= 4)
})

test('normalizeInsModel：SFAC 缺元素时补上（否则类型列只能写 1 = 静默改成第一种元素）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  m.instructions.SFAC = ['C', 'H']
  const { model, warnings } = normalizeInsModel(m)
  const sfac = model.instructions.SFAC!
  assert.ok(sfac.includes('Zn'), `SFAC 应补上 Zn，实际 ${sfac.join(' ')}`)
  assert.ok(warnings.some((w) => /SFAC did not contain Zn/.test(w)))
  // 生成时每个原子都能拿到自己的序号，不会全部退化成 1
  const ins = generateIns(model)
  const znLine = ins.split('\n').find((l) => l.startsWith('ZN01'))!
  assert.equal(znLine.slice(4, 8).trim(), String(sfac.indexOf('Zn') + 1))
})

test('normalizeInsModel：UNIT 个数与 SFAC 对齐（SHELX 静默写 0 字节 .res 的根因）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  m.instructions.SFAC = ['C', 'H', 'N', 'O', 'S', 'Zn', 'Cd'] // 7 个
  m.instructions.UNIT = ['11', '11', '11', '11', '11', '11'] // 6 个
  const { model, warnings } = normalizeInsModel(m)
  assert.equal(model.instructions.UNIT!.length, 7)
  assert.ok(warnings.some((w) => /UNIT had 6 values/.test(w)))
})

test('generateIns：SFAC/UNIT 归一化后自己写的文件必须过 lint', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  m.instructions.SFAC = ['C', 'H']
  const ins = generateIns(m)
  const lint = lintIns(ins)
  assert.deepEqual(lint.fatal, [], `生成的 INS 不应有致命构造：${lint.fatal.map((f) => f.message).join('; ')}`)
})

test('generateIns：TITL 原文保留（旧实现写死 "TITL ..."，每次往返都丢标题）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  const ins = generateIns(m)
  assert.match(ins.split('\n')[0], /^TITL sample_pmmm/, `TITL 应保留原文，实际：${ins.split('\n')[0]}`)
})

test('generateIns：波长保留（旧实现丢 wavelength → CELL 1）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  const ins = generateIns(m)
  assert.equal(ins.match(/^CELL (\S+)/m)![1], '0.71073')
})

test('applyDecisions：带过 wavelength / fvar（否则加氢会把 Cu 辐射改成 Mo、占位归 1）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  m.wavelength = 1.54184
  const { ins } = applyDecisions(m, [{ kind: 'setWeight', a: 0.1, b: 0 }])
  assert.equal(ins.match(/^CELL (\S+)/m)![1], '1.54184', 'add_h 链路不得改写辐射波长')
  assert.match(ins, /^FVAR\s+0\.6319/m, 'FVAR 值必须原样带过去')
})

test('applyDecisions：长约束片段也会被折行（旧实现让 20 原子 SIMU 以 91 列落盘）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  const m = readModel(FIXTURE_RES)
  const names = m.atoms.filter((a) => !a.isQpeak).map((a) => a.name)
  const dec: Decision[] = [{ kind: 'addRestraint', type: 'SIMU', atoms: names.slice(0, 15), value: 0.01, esd: 0.02, extra: 2 }]
  const { ins } = applyDecisions(m, dec)
  const long = ins.split('\n').filter((l) => l.length > 80)
  assert.deepEqual(long, [], `不应有超长行：${long.join(' | ')}`)
  const lint = lintIns(ins)
  assert.deepEqual(lint.fatal, [], lint.fatal.map((f) => f.message).join('; '))
})

// ---------------------------------------------------------------------------
// 三、lintIns 的实测规则表（每条都是真实 SHELXL 试出来的）
// ---------------------------------------------------------------------------

const GOOD = [
  'TITL good',
  'CELL 0.71073 12.3324 9.6252 8.1441 90 90 90',
  'ZERR 11 0.0007 0.0007 0.0007 0 0 0',
  'LATT 1',
  'SYMM -X,-Y,+Z',
  'SFAC C H N O S Zn',
  'UNIT 11 11 11 11 11 11',
  'ZN01  6    0.50000   1.00000   1.00000  10.12500   0.02205',
  'HKLF 4',
  'END',
].join('\n')

test('lintIns：正常文件零致命构造', () => {
  assert.deepEqual(lintIns(GOOD).fatal, [])
})

const RULE_CASES: Array<[string, string, RegExp]> = [
  ['超过 80 列', GOOD.replace('TITL good', `REM ${'x'.repeat(80)}`), /超过 80 列/],
  ['续行无前导空格', GOOD.replace('ZN01  6', 'ZN01  6').replace('\nHKLF', ' =\n0.03461\nHKLF'), /BAD CONTINUATION LINE/],
  ['标签超 4 字符', GOOD.replace('ZN01 ', 'ZN0001'), /超过 4 个字符/],
  ['类型列写元素符号', GOOD.replace('ZN01  6', 'ZN01  Zn'), /类型列/],
  ['类型序号超出 SFAC', GOOD.replace('ZN01  6', 'ZN01  9'), /超出 SFAC/],
  ['重名标签', GOOD.replace('HKLF', 'ZN01  6    0.50000   1.00000   1.00000  10.12500   0.02205\nHKLF'), /DUPLICATE ATOM/],
  ['缺 ZERR', GOOD.split('\n').filter((l) => !l.startsWith('ZERR')).join('\n'), /ZERR MISSING/],
  ['SYMM 在 SFAC 之后', ['TITL x', 'CELL 0.71073 10 10 10 90 90 90', 'ZERR 1 0 0 0 0 0 0', 'LATT 1', 'SFAC C', 'UNIT 1', 'SYMM -X,-Y,+Z', 'HKLF 4', 'END'].join('\n'), /MISPLACED SYMM/],
  ['LATT 在 SFAC 之后', ['TITL x', 'CELL 0.71073 10 10 10 90 90 90', 'ZERR 1 0 0 0 0 0 0', 'LATT 1', 'SFAC C', 'LATT 1', 'UNIT 1', 'HKLF 4', 'END'].join('\n'), /REPEATED LATT/],
  ['UNIT 在 SFAC 之前', ['TITL x', 'CELL 0.71073 10 10 10 90 90 90', 'ZERR 1 0 0 0 0 0 0', 'LATT 1', 'UNIT 1', 'SFAC C', 'HKLF 4', 'END'].join('\n'), /SFAC MISSING/],
  ['TEMP 在原子之后', GOOD.replace('\nHKLF', '\nTEMP -150\nHKLF'), /TEMP MUST PRECEDE ALL ATOMS/],
  ['UNIT 个数 ≠ SFAC', GOOD.replace('UNIT 11 11 11 11 11 11', 'UNIT 11 11 11 11 11'), /UNIT 数值个数/],
  ['未知元素符号', GOOD.replace('S Zn', 'S Uu'), /不是元素符号/],
]

for (const [name, text, re] of RULE_CASES) {
  test(`lintIns 实测规则：${name}`, () => {
    const lint = lintIns(text)
    assert.ok(lint.fatal.length > 0, `${name} 应被判为致命构造`)
    assert.ok(lint.fatal.some((f) => re.test(f.message)), `应匹配 ${re}，实际：${lint.fatal.map((f) => f.message).join(' | ')}`)
  })
}

test('lintIns：不误报——真实 SHELX 接受的大小写元素、MicroED 波长、多行标题', () => {
  // SFAC 大写元素（实测 `SFAC … ZN` 完全正常）
  assert.deepEqual(lintIns(GOOD.replace('S Zn', 'S ZN')).fatal, [])
  // MicroED 波长 0.025 Å 是合法输入（只该给警告，runCore.warnEdRegime 负责提示 SFAC）
  const ed = lintIns(GOOD.replace('0.71073', '0.0251'))
  assert.deepEqual(ed.fatal, [])
  assert.ok(ed.warnings.some((w) => /电子衍射/.test(w)))
  // Olex2 的多行标题（缩进续行）是合法写法
  const titled = GOOD.replace('TITL good', 'TITL good\n  whatever.res\n  created by SHELXL-2019/3')
  assert.deepEqual(lintIns(titled).fatal, [])
})

test('lintIns：真实 Olex2 导出文件零致命构造（不误伤生产文件）', { skip: !hasPrivateFixtures() && '真实数据夹具缺失（fixtures-private/）' }, () => {
  for (const f of ['e2e/sample_pmmm.res', 'cu-btb-chem47.res', 'cu-btb-chem47_final.ins']) {
    const lint = lintIns(readFileSync(join(PRIVATE_FIXTURES, f), 'utf-8'))
    assert.deepEqual(lint.fatal, [], `${f}: ${lint.fatal.map((x) => x.message).join('; ')}`)
  }
})

// ---------------------------------------------------------------------------
// 四、preflight：按程序区分要求（SHELXT 不需要 ZERR/HKLF/原子）
// ---------------------------------------------------------------------------

async function makeCtx(ins: string, hkl?: string): Promise<Kctx> {
  const dir = await mkdtemp(join(tmpdir(), 'ins-pre-'))
  await writeFile(join(dir, 'p.ins'), ins)
  if (hkl) await copyFile(hkl, join(dir, 'p.hkl'))
  return { tempDir: dir, dataDir: dir, name: 'p', shelxDir: BIN_DIR }
}

test('preflight：SHELXL 需要 ZERR，SHELXT 不需要（同一份文件两种结论）', async () => {
  const noZerr = GOOD.split('\n').filter((l) => !l.startsWith('ZERR')).join('\n')
  const ctx = await makeCtx(noZerr)
  assert.equal((await preflightIns(ctx, 'xl')).ok, false, 'SHELXL：缺 ZERR 必须拦')
  assert.equal((await preflightIns(ctx, 'xs')).ok, true, 'SHELXT：缺 ZERR 不该拦')
})

test('preflight：拒收理由带上 SHELXL 会打的原始错误串（便于对着 .lst 定位）', async () => {
  const bad = GOOD.replace('TITL good', `REM ${'x'.repeat(80)}`)
  const ctx = await makeCtx(bad)
  const r = await preflightIns(ctx, 'xl')
  assert.equal(r.ok, false)
  assert.match(String(r.message), /LONGER THAN 80 CHARACTERS/)
  assert.match(String(r.reason), /超过 80 列/)
})

// ---------------------------------------------------------------------------
// 五、[real-shelxl] 端到端：我们生成的 .ins 必须被真实 SHELXL 接受
// ---------------------------------------------------------------------------

function runShelxl(cwd: string, base: string): Promise<number> {
  return new Promise((resolve) => {
    execFile(SHELXL, [base], { cwd, timeout: 120000 }, (err) => {
      resolve(err && typeof (err as { code?: number }).code === 'number' ? (err as { code: number }).code : 0)
    })
  })
}

/** 会让 SHELXL 中止（0 字节 .res）的错误串。`Cell contents from UNIT … do not agree`
 *  是**非致命**警告（实测：12 个 cycle 全跑完、.res 正常），所以不在此列——它属于
 *  "UNIT 填的是占位值"这类化学问题，由 lint 的 warning 与 CheckCIF 负责。 */
const FATAL_BANNERS = [
  /ATOM NAMES NOT ALLOWED/,
  /MISPLACED SYMM INSTRUCTION/,
  /BAD CONTINUATION LINE/,
  /LONGER THAN 80 CHARACTERS/,
  /ZERR MISSING/,
  /SFAC MISSING/,
  /REPEATED LATT/,
  /UNIT MISSING/,
  /DUPLICATE ATOM/,
  /UNKNOWN ELEMENT/,
  /TEMP MUST PRECEDE ALL ATOMS/,
  /NO ATOMS FOR SFLS/,
]

test('[real-shelxl] 往返：真实 .res → parseIns → generateIns → SHELXL 能精修', { skip: (!HAS_SHELXL && 'shelxl binary not present') || (!hasPrivateFixtures() && '真实数据夹具缺失') }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ins-rt-'))
  const model = parseIns(await readFile(FIXTURE_RES, 'utf-8')).model
  await writeFile(join(dir, 'rt.ins'), generateIns(model))
  await copyFile(FIXTURE_HKL, join(dir, 'rt.hkl'))
  await runShelxl(dir, 'rt')
  const res = await stat(join(dir, 'rt.res'))
  assert.ok(res.size > 0, 'SHELXL 必须产出非空 .res（0 字节 = 输入被拒）')
  const lst = await readFile(join(dir, 'rt.lst'), 'utf-8')
  const banners = [...lst.matchAll(/^\s*\*\*.*\*\*\s*$/gm)].map((m) => m[0].trim())
  const fatal = banners.filter((b) => FATAL_BANNERS.some((re) => re.test(b)))
  assert.deepEqual(fatal, [], `不应有致命错误块：${fatal.join(' | ')}`)
  assert.match(lst, /Least-squares cycle\s+\d+/, '.lst 应有真实的精修 cycle')
  assert.match(lst, /wR2 =/, '.lst 应含精修指标')
})

test('[real-shelxl] 回归：归一化前的旧写法确实会被拒（证明这条测试真的在测东西）', { skip: (!HAS_SHELXL && 'shelxl binary not present') || (!hasPrivateFixtures() && '真实数据夹具缺失') }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ins-neg-'))
  // 旧实现的特征：20 原子 SIMU 单行 91 列
  const names = Array.from({ length: 20 }, (_, i) => `C${String(i + 1).padStart(3, '0')}`)
  const model = parseIns(await readFile(FIXTURE_RES, 'utf-8')).model
  const text = generateIns(model).replace(/\nHKLF/, `\nSIMU 0.01 0.02 2 ${names.join(' ')}\nHKLF`)
  assert.ok(text.split('\n').some((l) => l.length > 80), '夹具必须真的超长')
  await writeFile(join(dir, 'neg.ins'), text)
  await copyFile(FIXTURE_HKL, join(dir, 'neg.hkl'))
  await runShelxl(dir, 'neg')
  const res = await stat(join(dir, 'neg.res'))
  const lst = await readFile(join(dir, 'neg.lst'), 'utf-8')
  assert.equal(res.size, 0, '超长行应导致 0 字节 .res')
  assert.match(lst, /LONGER THAN 80 CHARACTERS/)
})

test('[real-shelxl] 归一化：重名标签文件被修正后 SHELXL 能跑完', { skip: (!HAS_SHELXL && 'shelxl binary not present') || (!hasPrivateFixtures() && '真实数据夹具缺失') }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ins-dup-'))
  const model = parseIns(await readFile(FIXTURE_RES, 'utf-8')).model
  model.atoms[1].name = model.atoms[0].name // 制造 DUPLICATE ATOM
  const { text, warnings } = generateInsEx(model)
  assert.ok(warnings.some((w) => /duplicates another atom/.test(w)), '应报告已改名')
  await writeFile(join(dir, 'dup.ins'), text)
  await copyFile(FIXTURE_HKL, join(dir, 'dup.hkl'))
  await runShelxl(dir, 'dup')
  const res = await stat(join(dir, 'dup.res'))
  assert.ok(res.size > 0, '归一化后应能精修出非空 .res')
})

// ---------------------------------------------------------------------------
// 六、[real-shelxl] ACTA × 最小二乘方式：真实收敛模型上的既有 bug
// ---------------------------------------------------------------------------

const MOF_RES = join(PKG_ROOT, 'fixtures-private', 'cu-btb-chem47.res')
const MOF_HKL = join(PKG_ROOT, 'fixtures-private', 'cu-btb-chem47_final.hkl')
const MOF_FAB = join(PKG_ROOT, 'fixtures-private', 'cu-btb-chem47_final.fab')

test('[real-shelxl] CGLS + ACTA 会被 SHELXL 拒收，而 L.S. + ACTA 正常（runcore 据此选写法）', { skip: (!HAS_SHELXL && 'shelxl binary not present') || (!hasPrivateFixtures() && '真实数据夹具缺失') }, async () => {
  // 用真实收敛模型（自带 ACTA + ABIN → 需要 .fab）分别试两种写法
  const src = await readFile(MOF_RES, 'utf-8')
  const strip = (t: string) => t.split('\n').filter((l) => !/^\s*(L\.S\.|CGLS)/i.test(l))
  for (const [name, directive] of [['cgls', 'CGLS 10'], ['ls', 'L.S. 10']] as const) {
    const dir = await mkdtemp(join(tmpdir(), `ins-acta-${name}-`))
    const lines = strip(src)
    const at = lines.findIndex((l) => /^\s*HKLF/i.test(l))
    lines.splice(at >= 0 ? at : lines.length - 1, 0, directive)
    await writeFile(join(dir, `${name}.ins`), lines.join('\n'))
    await copyFile(MOF_HKL, join(dir, `${name}.hkl`))
    await copyFile(MOF_FAB, join(dir, `${name}.fab`))
    await runShelxl(dir, name)
    const res = await stat(join(dir, `${name}.res`))
    const lst = await readFile(join(dir, `${name}.lst`), 'utf-8')
    if (name === 'cgls') {
      assert.equal(res.size, 0, 'CGLS + ACTA 应写 0 字节 .res')
      assert.match(lst, /CGLS incompatible with ACTA/)
    } else {
      assert.ok(res.size > 0, 'L.S. + ACTA 应正常产出 .res')
      assert.match(lst, /wR2 =/, 'L.S. + ACTA 应真的跑精修')
    }
  }
})
