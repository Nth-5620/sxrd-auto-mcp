import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  runHealthCheck, discoverShelxDirs, buildGuidance, formatHealthSummary,
  looksLikePackageDir, findPackageRoot, findExeInDir, BINARY_SPECS,
} from '../doctor.ts'

async function tmpRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'doctor-'))
}

/** 临时清空 PATH/SHLEXE：机器上可能装了 SHELX（甚至被放进 PATH），"全缺"测试必须隔离环境才有探发性。 */
async function withoutShelxEnv(fn: () => Promise<void>): Promise<void> {
  const oldPath = process.env.PATH
  const oldShlexe = process.env.SHLEXE
  process.env.PATH = ''
  delete process.env.SHLEXE
  try { await fn() } finally {
    process.env.PATH = oldPath
    if (oldShlexe !== undefined) process.env.SHLEXE = oldShlexe
  }
}

test('自检：全缺 → ok=false，guidance 引导 crystal_config / 复检 / 下载', async () => {
  const ws = await tmpRoot()
  const pkg = await tmpRoot() // pkgBin=<pkg>/bin 不存在
  await withoutShelxEnv(async () => {
    const r = runHealthCheck({ workspace: ws, dataDir: ws, name: 'nope', pkgRoot: pkg })
    assert.equal(r.ok, false)
    const missingReq = r.binaries.filter((b) => b.required && b.status === 'missing').map((b) => b.program)
    assert.deepEqual(missingReq.sort(), ['shelxl', 'shelxt'])
    assert.ok(r.guidance.length >= 3)
    const joined = r.guidance.join('\n')
    assert.ok(joined.includes('crystal_config'), 'guidance 应指向 crystal_config 持久化')
    assert.ok(joined.includes('crystal_health'), 'guidance 应指向 crystal_health 复检')
    assert.ok(joined.includes('shelx.uni-goettingen.de'), 'guidance 应给出官方下载源')
    assert.ok(joined.includes('skills/environment-setup.md'), 'guidance 应指向 skills 手册')
  })
})

test('自检：stub bin 齐备 → ok=true + 路径命中；optional 缺失只降级为 warning', async () => {
  const ws = await tmpRoot()
  const bin = join(ws, 'bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'shelxt.exe'), 'stub')
  await writeFile(join(bin, 'shelxl.exe'), 'stub')
  const r = runHealthCheck({ workspace: ws, dataDir: ws, name: 'x', shelxDir: bin, pkgRoot: join(ws, 'pkg') })
  assert.equal(r.ok, true)
  const xt = r.binaries.find((b) => b.program === 'shelxt')
  assert.equal(xt?.status, 'ok')
  assert.ok(xt?.path?.toLowerCase().endsWith('shelxt.exe'))
  assert.ok(r.warnings.some((w) => w.includes('optional')), '缺 shelxs/platon 应有 optional warning')
})

test('本地发现：workspace/bin 含 stub → discoverShelxDirs 命中', async () => {
  const ws = await tmpRoot()
  const bin = join(ws, 'bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'shelxs.exe'), 'stub')
  const found = discoverShelxDirs(ws)
  const hit = found.find((d) => d.dir.toLowerCase() === bin.toLowerCase())
  assert.ok(hit, '应发现 workspace/bin')
  assert.ok(hit.found.includes('shelxs'))
})

test('guidance：discovered 结果注入 STEP 1（复用本地优先）', async () => {
  const ws = await tmpRoot()
  const pkg = await tmpRoot()
  const r = runHealthCheck({ workspace: ws, dataDir: ws, name: 'x', pkgRoot: pkg })
  const g = buildGuidance(r, { workspace: ws, pkgBin: join(pkg, 'bin') }, [
    { dir: 'D:/OLEX2/olex2', found: ['shelxt', 'shelxl'] },
  ])
  const step1 = g.find((s) => s.startsWith('STEP 1')) ?? ''
  assert.ok(step1.includes('D:/OLEX2/olex2'), 'STEP 1 应列出发现的本地目录')
  assert.ok(step1.includes('crystal_config'))
})

test('looksLikePackageDir：包特征命中 / 普通目录不误报', async () => {
  const pkg = await tmpRoot()
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@crystal-agent/crystal-mcp' }))
  assert.equal(looksLikePackageDir(pkg), true)
  const plain = await tmpRoot()
  assert.equal(looksLikePackageDir(plain), false)
})

test('findPackageRoot：dist/xxx.js 与 src/xxx.ts 都上跳一级', () => {
  assert.equal(findPackageRoot('C:/x/crystal-mcp/dist/server.js').replaceAll('\\', '/'), 'C:/x/crystal-mcp')
  assert.equal(findPackageRoot('C:/x/crystal-mcp/src/doctor.ts').replaceAll('\\', '/'), 'C:/x/crystal-mcp')
})

test('findExeInDir：命中 .exe 与无扩展名；目录命中不误报', async () => {
  const bin = await tmpRoot()
  await writeFile(join(bin, 'shelxt.exe'), 'stub')
  await writeFile(join(bin, 'shelxl'), 'stub')
  await mkdir(join(bin, 'platon.exe'), { recursive: true }) // 同名目录不算可执行
  assert.ok(findExeInDir(bin, 'shelxt'))
  assert.ok(findExeInDir(bin, 'shelxl'))
  assert.equal(findExeInDir(bin, 'platon'), null, '目录不应被当作可执行文件')
})

test('formatHealthSummary：READY/INCOMPLETE 与缺件列表', async () => {
  const ws = await tmpRoot()
  const pkg = await tmpRoot()
  await withoutShelxEnv(async () => {
    const bad = runHealthCheck({ workspace: ws, dataDir: ws, name: 'x', pkgRoot: pkg })
    const s1 = formatHealthSummary(bad)
    assert.ok(s1.includes('INCOMPLETE'))
    assert.ok(s1.includes('shelxt:MISSING'))
  })
  const bin = join(ws, 'bin2')
  await mkdir(bin, { recursive: true })
  for (const spec of BINARY_SPECS.filter((b) => b.required)) {
    await writeFile(join(bin, `${spec.program}.exe`), 'stub')
  }
  const good = runHealthCheck({ workspace: ws, dataDir: ws, name: 'x', shelxDir: bin, pkgRoot: pkg })
  assert.ok(formatHealthSummary(good).includes('READY'))
})
