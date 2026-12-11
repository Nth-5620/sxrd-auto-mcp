import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { prepareWorkspace, findHkl, resolveShelx, splitPathList, preprocessIns, ensureActa, collectResults, type Kctx } from '../runcore.ts'

test('findHkl 能找 .hkl', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hkl-'))
  await writeFile(join(dir, 'test.hkl'), 'dummy')
  const p = await findHkl(dir, 'test')
  assert.ok(p && p.endsWith('.hkl'), `应找到 .hkl，实际 ${p}`)
})

test('findHkl 找不到返回 null', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hklnone-'))
  const p = await findHkl(dir, 'nonexist')
  assert.equal(p, null)
})

test('prepareWorkspace 拷 .ins/.hkl 到 temp（存在则拷）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'x.ins'), 'TITL x')
  await writeFile(join(data, 'x.hkl'), 'hkl data')
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  const copied = await prepareWorkspace(ctx)
  assert.ok(copied.includes('.ins'), '应拷 .ins')
  assert.ok(copied.includes('.hkl'), '应拷 .hkl')
  // 验证 temp 里已有文件
  assert.ok((await import('node:fs/promises')).access(join(temp, 'x.ins')))
  assert.ok((await import('node:fs/promises')).access(join(temp, 'x.hkl')))
})

test('resolveShelx 找不到时抛错（隔离 PATH/SHLEXE——机器上可能装了 SHELX）', async () => {
  const ctx: Kctx = { tempDir: '/tmp', dataDir: '/tmp', name: 'x', shelxDir: '/nonexistent' }
  const oldPath = process.env.PATH
  const oldShlexe = process.env.SHLEXE
  process.env.PATH = ''
  delete process.env.SHLEXE
  try {
    await assert.rejects(() => resolveShelx(ctx, 'xl'), /shelxl not found/)
  } finally {
    process.env.PATH = oldPath
    if (oldShlexe !== undefined) process.env.SHLEXE = oldShlexe
  }
})

test('splitPathList：按平台分隔符切分（POSIX ":" / Windows ";"）', () => {
  assert.deepEqual(splitPathList('/usr/bin:/opt/shelx:', 'linux'), ['/usr/bin', '/opt/shelx'])
  assert.deepEqual(splitPathList('C:\\Windows;D:\\shelx;', 'win32'), ['C:\\Windows', 'D:\\shelx'])
  assert.deepEqual(splitPathList(undefined, 'linux'), [])
  // 回归（WSL2 测试平台实测）：Windows 风格的 ";" 串在 POSIX 下是一个（不存在的）目录名，不得被拆成多项
  assert.deepEqual(splitPathList('a;b', 'linux'), ['a;b'])
})

test('resolveShelx 经 PATH 回退命中（分隔符随平台；事故：POSIX 下曾恒按 ";" 切分，doctor 报 READY 而 solve 报 not found）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pathbin-'))
  const isWin = process.platform === 'win32'
  const name = isWin ? 'shelxl.exe' : 'shelxl'
  await writeFile(join(dir, name), 'stub')
  const oldPath = process.env.PATH
  const oldShlexe = process.env.SHLEXE
  try {
    // 只留这一个目录，前后各夹一个不存在的目录：证明是"逐目录遍历"而非整串命中
    process.env.PATH = [join(dir, '..', 'nope-a'), dir, join(dir, '..', 'nope-b')].join(isWin ? ';' : ':')
    delete process.env.SHLEXE
    const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'x' }
    assert.equal(await resolveShelx(ctx, 'xl'), join(dir, name))
  } finally {
    process.env.PATH = oldPath
    if (oldShlexe !== undefined) process.env.SHLEXE = oldShlexe
  }
})

test('resolveShelx：POSIX 下目录里只有 .exe 也可命中（WSL interop 跑 Windows 版 SHELX）；同名目录不算命中', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'exebins-'))
  await writeFile(join(dir, 'shelxt.exe'), 'stub')
  assert.equal(await resolveShelx({ tempDir: dir, dataDir: dir, name: 'x', shelxDir: dir }, 'shelxt'), join(dir, 'shelxt.exe'))
  // 同名目录不算命中（隔离 PATH/SHLEXE：机器上可能装了 SHELX）
  const dirLike = await mkdtemp(join(tmpdir(), 'dirlike-'))
  await mkdirSync(join(dirLike, 'shelxl'))
  const oldPath = process.env.PATH
  const oldShlexe = process.env.SHLEXE
  process.env.PATH = ''
  delete process.env.SHLEXE
  try {
    await assert.rejects(() => resolveShelx({ tempDir: dirLike, dataDir: dirLike, name: 'x', shelxDir: dirLike }, 'xl'), /shelxl not found/)
  } finally {
    process.env.PATH = oldPath
    if (oldShlexe !== undefined) process.env.SHLEXE = oldShlexe
  }
})

test('preprocessIns: 补 HKLF 4/END（不复补 ACTA，CIF 是最终产品非每轮产物）', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'pre-'))
  // 模拟 OLEX2 .ins：无 HKLF/ACTA/END（chem47 特征）
  await writeFile(join(temp, 'x.ins'), 'CELL 0.71 10 11 12 90 90 90\nFVAR 0.1\n')
  const ctx: Kctx = { tempDir: temp, dataDir: temp, name: 'x' }
  const added = await preprocessIns(ctx, 'xl')
  assert.ok(added.includes('HKLF 4'), '精修应补 HKLF 4')
  assert.ok(!added.includes('ACTA'), '每轮精修不应补 ACTA（CIF 是最终产品，见 ensureActa）')
  assert.ok(added.includes('END'), '应补 END')
  const ins = await readFile(join(temp, 'x.ins'), 'utf-8')
  assert.ok(ins.includes('HKLF 4'), '写回的 .ins 应含 HKLF 4')
})

test('ensureActa: 无 ACTA 时补上（生成 CIF），已有则不重复', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'acta-'))
  await writeFile(join(temp, 'x.ins'), 'CELL 0.71 10 11 12 90 90 90\nHKLF 4\nEND\n')
  const ctx: Kctx = { tempDir: temp, dataDir: temp, name: 'x' }
  const added = await ensureActa(ctx)
  assert.ok(added.includes('ACTA'), '应补 ACTA')
  const added2 = await ensureActa(ctx)
  assert.ok(!added2.includes('ACTA'), '已有 ACTA 不重复补')
})

test('preprocessIns: 求解(kind=xs)不需要 HKLF', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'pre2-'))
  await writeFile(join(temp, 'x.ins'), 'CELL 0.71 10 11 12 90 90 90\nSFAC C O\n')
  const ctx: Kctx = { tempDir: temp, dataDir: temp, name: 'x' }
  const added = await preprocessIns(ctx, 'xs')
  assert.ok(!added.includes('HKLF 4'), '求解不应补 HKLF')
  assert.ok(added.includes('END'), '但应补 END')
})

test('preprocessIns: 已有 HKLF 则不重复补', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'pre3-'))
  await writeFile(join(temp, 'x.ins'), 'CELL 0.71 10 11 12 90 90 90\nHKLF 4\nACTA\nEND\n')
  const ctx: Kctx = { tempDir: temp, dataDir: temp, name: 'x' }
  const added = await preprocessIns(ctx, 'xl')
  assert.ok(!added.includes('HKLF 4'), '已有 HKLF 不重复补')
})

// ---------------------------------------------------------------------------
// 审核报告 §3.4/§4.1/§4.6 回归：END 前插指令 / .res→.ins promote / L.S. cycles / .ins 缺失显式失败
// ---------------------------------------------------------------------------

import { promoteResToIns, setLeastSquaresCycles, warnMissingUnit } from '../runcore.ts'

test('preprocessIns: HKLF 插入在 END 之前（SHELX 以 END 终止指令读取）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'y.ins'), 'TITL y\nUNIT 1 1\nHKLF 4\nEND\n')
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'y' }
  const { copyFile } = await import('node:fs/promises')
  await copyFile(join(data, 'y.ins'), join(temp, 'y.ins'))
  await preprocessIns({ ...ctx, tempDir: temp }, 'xl')
  const text = await readFile(join(temp, 'y.ins'), 'utf-8')
  // 原文已含 HKLF/END，无改动可补 —— 构造一个缺 HKLF 的变体验证插入位置
  await writeFile(join(temp, 'y.ins'), 'TITL y\nUNIT 1 1\nMOLE 1\nEND\n')
  const added = await preprocessIns({ ...ctx, tempDir: temp }, 'xl')
  assert.ok(added.includes('HKLF 4'), '应补 HKLF 4')
  const text2 = await readFile(join(temp, 'y.ins'), 'utf-8')
  const lines2 = text2.trim().split('\n').map((l) => l.trim().toUpperCase())
  assert.ok(lines2.indexOf('HKLF 4') < lines2.indexOf('END'), `HKLF 4 必须在 END 前:\n${text2}`)
})

test('ensureActa: ACTA 插入在 END 之前而非追加到末尾（.cif 链路断因之一）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(temp, 'z.ins'), 'TITL z\nUNIT 1 1\nHKLF 4\nEND\n')
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'z' }
  const added = await ensureActa(ctx)
  assert.ok(added.includes('ACTA'))
  const text = await readFile(join(temp, 'z.ins'), 'utf-8')
  const lines = text.trim().split('\n').map((l) => l.trim().toUpperCase())
  assert.ok(lines.indexOf('ACTA') < lines.indexOf('END'), `ACTA 必须在 END 前:\n${text}`)
  assert.equal(lines[lines.length - 1], 'END', 'END 仍是最后一行')
})

test('prepareWorkspace: .ins 缺失时显式抛错（不再静默吞掉致假成功）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'missing' }
  await assert.rejects(() => prepareWorkspace(ctx), /not found.*\.ins/)
})

test('promoteResToIns: .ins 无原子而 .res 有解出模型时提升（剥 TREF）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(temp, 'p.ins'), 'TITL p\nLATT 1\nSFAC C\nUNIT 1\nHKLF 4\nTREF\nEND\n')
  await writeFile(join(temp, 'p.res'), 'TITL p\nLATT 1\nSFAC C\nUNIT 1\nC1  1  0.1 0.2 0.3  11.0  0.03\nQ1  1  0.4 0.4 0.4  11.0  0.1\nHKLF 4\nEND\n')
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'p' }
  const msg = await promoteResToIns(ctx)
  assert.ok(msg && msg.includes('promoted'), `应提升，实际 ${msg}`)
  const text = await readFile(join(temp, 'p.ins'), 'utf-8')
  assert.ok(text.includes('C1'), '提升后 .ins 应含解出原子')
  assert.ok(!text.toUpperCase().includes('TREF'), '提升后应剥掉 TREF')
  // 再次调用：.ins 已有原子 → 不再提升
  const msg2 = await promoteResToIns(ctx)
  assert.equal(msg2, null)
})

test('setLeastSquaresCycles: 移除旧 L.S./CGLS，CGLS n 插在 HKLF 之前（HKLF 后会被 SHELXL 忽略）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(temp, 'c.ins'), 'TITL c\nL.S. 2\nUNIT 1 1\nHKLF 4\nEND\n')
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'c' }
  const msg = await setLeastSquaresCycles(ctx, 9)
  assert.ok(msg && msg.includes('CGLS 9'))
  const text = await readFile(join(temp, 'c.ins'), 'utf-8')
  const lines = text.trim().split('\n').map((l) => l.trim().toUpperCase())
  assert.equal(lines.filter((l) => l.startsWith('L.S.')).length, 0, '弃用的旧 L.S. 应被移除')
  assert.equal(lines.filter((l) => l.startsWith('CGLS')).length, 1, '旧 CGLS 也应去重')
  assert.ok(lines.includes('CGLS 9'))
  assert.ok(lines.indexOf('CGLS 9') < lines.indexOf('HKLF 4'), 'CGLS 必须位于 HKLF 之前')
  assert.ok(lines.indexOf('CGLS 9') < lines.indexOf('END'))
})

test('setLeastSquaresCycles: 无 HKLF 行时 CGLS 退回 END 前', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(temp, 'd.ins'), 'TITL d\nUNIT 2 1\nEND\n')
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'd' }
  await setLeastSquaresCycles(ctx, 5)
  const lines = (await readFile(join(temp, 'd.ins'), 'utf-8')).trim().split('\n').map((l) => l.trim().toUpperCase())
  assert.ok(lines.includes('CGLS 5'))
  assert.ok(lines.indexOf('CGLS 5') < lines.indexOf('END'))
})

test('setLeastSquaresCycles: 有 ACTA 时必须写 L.S.（SHELXL 报 CGLS incompatible with ACTA）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  // 真实形状：Olex2 导出的 .res 带 ACTA，且原 L.S. 行在 header
  await writeFile(join(temp, 'a.ins'), 'TITL a\nL.S. 60 0 0\nSFAC C\nUNIT 1\nACTA\nHKLF 4\nEND\n')
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'a' }
  const msg = await setLeastSquaresCycles(ctx, 10)
  assert.ok(msg && msg.includes('ACTA present'), `应说明改用了 L.S.：${msg}`)
  const text = await readFile(join(temp, 'a.ins'), 'utf-8')
  const lines = text.trim().split('\n').map((l) => l.trim().toUpperCase())
  assert.ok(!lines.some((l) => l.startsWith('CGLS')), '有 ACTA 时不得写 CGLS')
  assert.ok(lines.includes('L.S. 10'), '应写全矩阵 L.S. 10')
  assert.ok(lines.indexOf('L.S. 10') < lines.indexOf('HKLF 4'), 'L.S. 仍须在 HKLF 之前')
  assert.equal(lines.filter((l) => l.startsWith('L.S.')).length, 1, '旧 L.S. 应被替换而不是叠加')
})

test('warnMissingUnit: 求解程序缺 UNIT 给可操作警告；有 UNIT 或精修程序不警告', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'u' }
  await writeFile(join(temp, 'u.ins'), 'TITL u\nCELL 0.7 9 9 9 90 90 90\nLATT 1\nEND\n')
  const warn = await warnMissingUnit(ctx, 'shelxt')
  assert.ok(warn?.includes('UNIT') && warn.includes('ins_edit'), '缺 UNIT 应给可操作警告')
  assert.equal(await warnMissingUnit(ctx, 'xl'), null, '精修程序（shelxl）不要求 UNIT 警告')
  await writeFile(join(temp, 'u.ins'), 'TITL u\nUNIT 10 4 2\nHKLF 4\nEND\n')
  assert.equal(await warnMissingUnit(ctx, 'shelxt'), null, '已有 UNIT 不警告')
})

test('collectResults(wantCif): shelxl 不产 .cif 时给出带指引的明确错误（审核 §3.4b）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  const fakeBin = await mkdtemp(join(tmpdir(), 'bin-'))
  // 假 shelxl：execFile 会失败 → 被捕获 → .cif 缺失 → 必须出现 CIF NOT generated 指引
  await writeFile(join(fakeBin, 'shelxl.exe'), 'not a real executable')
  await writeFile(join(temp, 'k.ins'), ['TITL k', 'UNIT 1 1', 'HKLF 4', 'END'].join('\n'))
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'k', shelxDir: fakeBin }
  const r = await collectResults(ctx, { wantCif: true })
  const all = r.messages.join('\n')
  assert.ok(all.includes('CIF NOT generated'), `应有 CIF NOT generated 指引:\n${all}`)
  assert.ok(all.includes('ACTA'), '指引前应先尝试补 ACTA')
  assert.ok(!r.products.some((p) => p.endsWith('.cif')), '不应有 .cif 产物')
})
