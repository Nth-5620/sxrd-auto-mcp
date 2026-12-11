/**
 * debug-workflow-fixes.test.ts —— TPB20260916 真实工作流 debug 日志（llm-note p-*）回归。
 *
 * 每个用例对应一条真实事故/评估记录：
 *   - p-shelxl-abort-reported-success：SHELXL 致命输入错误曾被包装成 success:true
 *     "Refinement converged: R1=n/a"（80 列 REM 行 + DELU ">" 范围两个实例）。
 *   - p-refinen-input-clobbering：refine_n 每次从 dataDir 重拷 .ins，任务目录改模型被
 *     静默覆盖 → A/B 变体（Zn/Cu）两轮指标 4 位小数一致、对照实验静默失效。
 *   - p-connectivity-scripts-vs-mcp：特殊位置金属 CN 欠计（ZN1 在 2 次轴，CN=3 而真实 6）。
 *   - p-misc-ed-factors-unit-nav：ED 波长提示缺失 + UNIT 一致性不校验。
 *   - 导航摩擦：refine_n 自动跳 report；analysis 在 project 节点不可达。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

import { parseLstHealth } from '../../adapter/shelx.ts'
import {
  collectResults, prepareWorkspaceEx, prepareWorkspace, echoModelInput, warnEdRegime,
  refine, type Kctx,
} from '../runcore.ts'
import { analyzeFocus } from '../sym-environment.ts'
import { findRings, generateRestraints } from '../restraints.ts'
import { createMenuToolState, executeMenuAction } from '../menu-tool.ts'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN_DIR = join(PKG_ROOT, 'bin')
const HAS_SHELXL = existsSync(join(BIN_DIR, 'shelxl.exe')) || existsSync(join(BIN_DIR, 'shelxl'))

const ABORT_LST = [
  'TITL bad input',
  '** INPUT INSTRUCTION "REM ' + 'x'.repeat(70) + '" IS LONGER THAN 80 CHARACTERS **',
  '** INCORRECT USE OF > OR < SYMBOLS IN DELU INSTRUCTION **',
].join('\n')

const OK_LST = [
  'TITL ok',
  'Least-squares cycle 1.  Max. shift/esd = 0.12',
  'Least-squares cycle 2.  Max. shift/esd = 0.01',
  '** No extinction correction applied **',
  'R1 = 0.0432   wR2 = 0.1102   GooF = 1.04',
].join('\n')

// ---------------------------------------------------------------------------
// p-shelxl-abort-reported-success：.lst 健康解析 + collectResults 改判
// ---------------------------------------------------------------------------

test('parseLstHealth：0 精修圈 + 错误横幅 → aborted，横幅去重收集', () => {
  const h = parseLstHealth(ABORT_LST)
  assert.equal(h.aborted, true, '0 圈应判中止')
  assert.equal(h.cycles, 0)
  assert.equal(h.banners.length, 2, `应收集 2 条横幅，实际 ${h.banners.length}`)
  assert.ok(h.banners[0].includes('LONGER THAN 80'))
})

test('parseLstHealth：有精修圈 → 非 aborted（横幅作警告）', () => {
  const h = parseLstHealth(OK_LST)
  assert.equal(h.aborted, false)
  assert.equal(h.cycles, 2)
  assert.equal(h.banners.length, 1, '非致命横幅仍要披露')
})

test('collectResults(program=xl)：中止 .lst → success=false + abortReason + 不产空间群名', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'abort-'))
  const out = await mkdtemp(join(tmpdir(), 'about-'))
  await writeFile(join(temp, 'x.lst'), ABORT_LST)
  await writeFile(join(temp, 'x.res'), 'TITL echo\n') // 中止时的 .res 只是输入回显
  const ctx: Kctx = { tempDir: temp, outDir: out, dataDir: temp, name: 'x' }
  const r = await collectResults(ctx, { program: 'xl' })
  assert.equal(r.success, false, '中止必须改判失败（旧行为：.res 存在即 success:true）')
  assert.ok(r.abortReason && r.abortReason.includes('LONGER THAN 80'), `abortReason 应含原始错误行，实际 ${r.abortReason}`)
  assert.equal(r.spaceGroupHM, undefined, '中止时不得把 LATT 回退误报成空间群名')
  assert.ok(r.messages.some((m) => m.includes('ABORTED')), '消息里要有响亮的中止说明')
})

test('collectResults(program=xl)：正常精修（有圈）→ success 保持、横幅降级为警告', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'oklst-'))
  const out = await mkdtemp(join(tmpdir(), 'okout-'))
  await writeFile(join(temp, 'x.lst'), OK_LST)
  await writeFile(join(temp, 'x.res'), 'TITL ok\nCELL 0.71 4 5 6 90 90 90\nLATT 1\nSFAC C\nUNIT 1\nC1 1 0.1 0.1 0.1\nEND\n')
  const ctx: Kctx = { tempDir: temp, outDir: out, dataDir: temp, name: 'x' }
  const r = await collectResults(ctx, { program: 'xl' })
  assert.equal(r.success, true)
  assert.equal(r.abortReason, undefined)
  assert.ok(r.messages.some((m) => m.startsWith('[shelxl] warnings:')), '非致命横幅应披露为警告')
})

test('collectResults：GooF≪1 且 R1 高 → 统计解读提示（ED 数据 σ 偏大常见）', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'goof-'))
  const out = await mkdtemp(join(tmpdir(), 'goofout-'))
  await writeFile(join(temp, 'x.lst'), 'R1 = 0.4000   wR2 = 0.2000   GooF = 0.1500\nLeast-squares cycle 1\n')
  await writeFile(join(temp, 'x.res'), 'TITL ed\n')
  const ctx: Kctx = { tempDir: temp, outDir: out, dataDir: temp, name: 'x' }
  const r = await collectResults(ctx, { program: 'xl' })
  assert.ok(
    r.messages.some((m) => m.includes('[metrics]') && m.includes('inflated')),
    '应给 GooF/R1 组合的解读提示',
  )
})

// ---------------------------------------------------------------------------
// p-refinen-input-clobbering：显式模型输入 + 覆盖警告 + 回显
// ---------------------------------------------------------------------------

test('prepareWorkspaceEx：insText 显式模型直写 temp，跳过 dataDir 副本', async () => {
  const data = await mkdtemp(join(tmpdir(), 'clob-data-'))
  const temp = await mkdtemp(join(tmpdir(), 'clob-temp-'))
  await writeFile(join(data, 'v.ins'), 'TITL datadir version\n')
  const modelText = 'TITL my A/B variant\nCELL 0.0251 9 9 9 90 90 90\nSFAC CU\nUNIT 1\nCU1 1 0 0 0\nHKLF 4\nEND\n'
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'v' }
  const prep = await prepareWorkspaceEx(ctx, { insText: modelText })
  assert.equal(prep.insSource, 'inputs.insText')
  assert.equal(await readFile(join(temp, 'v.ins'), 'utf-8'), modelText, 'temp .ins 必须是调用方给的模型，而非 dataDir 副本')
  // 兼容入口仍可用
  const copied = await prepareWorkspace(ctx)
  assert.ok(copied.includes('.ins'))
  assert.ok((await readFile(join(temp, 'v.ins'), 'utf-8')).includes('datadir'), '默认路径仍从 dataDir 拷贝')
})

test('prepareWorkspaceEx：任务目录 .ins 较新且内容不同 → 覆盖警告（tempDir===outDir 任务签名）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'warn-data-'))
  const task = await mkdtemp(join(tmpdir(), 'warn-task-'))
  await writeFile(join(data, 'w.ins'), 'TITL original\n')
  // 先写 dataDir 再写任务目录 → 任务目录 mtime 天然较新（真实事故：改完任务目录 .ins 再 refine）
  await new Promise((r) => setTimeout(r, 20))
  await writeFile(join(task, 'w.ins'), 'TITL EDITED MODEL (Zn->Cu)\n')
  const ctx: Kctx = { tempDir: task, outDir: task, dataDir: data, name: 'w' } // 任务模式：temp===out
  const prep = await prepareWorkspaceEx(ctx)
  assert.ok(
    prep.warnings.some((m) => m.includes('OVERWRITE') && m.includes('inputs.insText')),
    `应给止损警告，实际 ${JSON.stringify(prep.warnings)}`,
  )
  // 连接级 cache（temp!==out）不警告——那里每轮重拷是设计行为
  const connTemp = await mkdtemp(join(tmpdir(), 'warn-conn-'))
  const connCtx: Kctx = { tempDir: connTemp, outDir: task, dataDir: data, name: 'w' }
  const prep2 = await prepareWorkspaceEx(connCtx)
  assert.equal(prep2.warnings.length, 0, '非任务作用域不应告警')
})

test('echoModelInput：回显 TITL/SFAC/sha1/非 Q 原子数', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'echo-'))
  const text = 'TITL demo model\nCELL 0.0251 9 9 9 90 90 90\nSFAC C CU O\nUNIT 2 1 1\nC1 1 0 0 0\nC2 1 0.1 0 0\nCU1 2 0.5 0.5 0.5\nQ1 3 0.2 0.2 0.2 1.0 10.0\nHKLF 4\nEND\n'
  await writeFile(join(temp, 'e.ins'), text)
  const echo = await echoModelInput({ tempDir: temp, dataDir: temp, name: 'e' }, 'inputs.insText')
  assert.ok(echo)
  assert.equal(echo.titl, 'demo model')
  assert.equal(echo.sfac, 'C CU O')
  assert.equal(echo.atomCount, 3, 'Q 峰不计入模型原子')
  assert.match(echo.hash, /^[0-9a-f]{12}$/)
  assert.equal(echo.source, 'inputs.insText')
})

test('warnEdRegime：CELL 波长 <0.1Å → ED 提示；Mo 靶波长 → null', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'ed-'))
  const ctx: Kctx = { tempDir: temp, dataDir: temp, name: 'ed' }
  await writeFile(join(temp, 'ed.ins'), 'CELL 0.0251 9.46 9.58 18.93 90 98.33 90\n')
  const ed = await warnEdRegime(ctx)
  assert.ok(ed && ed.includes('electron-diffraction') && ed.includes('0.0251'), 'MicroED 波长必须触发 ED 因子提示')
  await writeFile(join(temp, 'ed.ins'), 'CELL 0.71073 9.46 9.58 18.93 90 98.33 90\n')
  assert.equal(await warnEdRegime(ctx), null, 'X 射线波长不应提示')
})

// ---------------------------------------------------------------------------
// p-connectivity：特殊位置金属 CN 按镜像计数（3 给体×2 + 1 轴向 = 7）
// ---------------------------------------------------------------------------

const P2_MODEL = [
  'TITL CN symmetry test',
  'CELL 1.54184 10 10 10 90 90 90',
  'LATT -1',
  'SYMM -x, y, -z',
  'SFAC ZN O',
  'UNIT 1 4',
  'ZN1 1 0.0000 0.3000 0.5000',
  'O1 2 0.0500 0.4000 0.5500',
  'O2 2 0.0500 0.2000 0.5500',
  'O3 2 0.0500 0.3000 0.6000',
  'O4 2 0.0000 0.4500 0.5000',
  'END',
].join('\n')

test('analyzeFocus：2 次轴上的 ZN1 —— 每个给体标签的镜像都计入 CN（3×2+1 轴向=7）', () => {
  const env = analyzeFocus(P2_MODEL, 'ZN1')
  // 旧实现按标签去重 → CN=4；真实几何：O1/O2/O3 各有 2-fold 镜像（6）+ 轴上 O4（1）
  assert.equal(env.cn, 7, `CN 应按镜像计数为 7，实际 ${env.cn}`)
  for (const label of ['O1', 'O2', 'O3']) {
    const imgs = env.neighbors.filter((n) => n.id === label)
    assert.equal(imgs.length, 2, `${label} 应有原始像 + 对称镜像两个条目`)
    assert.notEqual(imgs[0].op, imgs[1].op, `${label} 两个镜像的对称操作标注应不同`)
    assert.ok(imgs.every((n) => n.dist > 0.5 && n.dist <= 2.6), `${label} 镜像距离应都在配位截断内`)
  }
  // 轴向给体 O4 恰在 2 次轴上：镜像与其自身重合 → 简并去重为 1 条
  const o4 = env.neighbors.filter((n) => n.id === 'O4')
  assert.equal(o4.length, 1, '特殊位置给体的重合镜像只记一次')
  // CSoM 用展开后的完整配位球：coordinateList 不再按标签折叠镜像
  const all = env.neighbors.length + env.metalBonds.length
  assert.ok(all >= 7)
})

// ---------------------------------------------------------------------------
// 约束生成器：SADI 相邻键 / DELU-SIMU 显式分块 / 80 列
// ---------------------------------------------------------------------------

const HEX = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6']
const hexBonds = HEX.map((a, i) => ({ a, b: HEX[(i + 1) % HEX.length] }))

test('findRings：六元环检出 1 个（环序排列）；两个环不重复计数', () => {
  const rings = findRings(hexBonds)
  assert.equal(rings.length, 1)
  assert.deepEqual([...rings[0]].sort(), HEX)
  // 萘式稠环：两个融合的六元环
  const naph: { a: string; b: string }[] = [
    { a: 'B1', b: 'B2' }, { a: 'B2', b: 'B3' }, { a: 'B3', b: 'B4' }, { a: 'B4', b: 'B5' }, { a: 'B5', b: 'B6' }, { a: 'B6', b: 'B1' },
    { a: 'B6', b: 'B7' }, { a: 'B7', b: 'B8' }, { a: 'B8', b: 'B9' }, { a: 'B9', b: 'B10' }, { a: 'B10', b: 'B5' },
  ]
  const naphRings = findRings(naph)
  assert.equal(naphRings.length, 2, `稠环应检出 2 个六元环，实际 ${naphRings.length}`)
})

test('generateRestraints：SADI 每行只约束环相邻 1-2 键，全部环边恰被覆盖一次，行 ≤80 列', () => {
  const atoms = HEX.map((id) => ({ id, element: 'C', adp: 'aniso' as const }))
  const r = generateRestraints(hexBonds, atoms, { simu: false, delu: false })
  assert.equal(r.sadiPairs, 6, '六元环应恰约束 6 对相邻键（不是 15 对两两距离）')
  const edges = new Set(hexBonds.map((b) => [b.a, b.b].sort().join('|')))
  const covered = new Set<string>()
  for (const line of r.lines) {
    assert.ok(line.length <= 80, `行超 80 列: ${line}`)
    assert.ok(line.startsWith('SADI '))
    const ids = line.slice(5).trim().split(/\s+/)
    assert.ok(ids.length >= 2)
    for (let i = 0; i < ids.length - 1; i++) {
      const key = [ids[i], ids[i + 1]].sort().join('|')
      assert.ok(edges.has(key), `SADI 约束了非环边 ${key}（旧事故：把全部两两距离塞进 SADI）`)
      assert.ok(!covered.has(key), `环边 ${key} 被重复约束`)
      covered.add(key)
    }
  }
  assert.equal(covered.size, 6, '6 条环边都应被覆盖')
})

test('generateRestraints：DELU 只含各向异性原子；SIMU 显式列表分块；全文无 ">" 范围、≤80 列', () => {
  // 40 原子链：强制 SIMU 分块
  const chain = Array.from({ length: 40 }, (_, i) => ({ id: `F${String(i + 1).padStart(2, '0')}`, element: 'C', adp: 'aniso' as const }))
  const chainBonds = chain.slice(1).map((a, i) => ({ a: chain[i].id, b: a.id }))
  const r = generateRestraints(chainBonds, chain)
  assert.ok(r.lines.length > 1, '长列表应分块（真实事故：DELU ">" 范围直接中止）')
  for (const line of r.lines) {
    assert.ok(line.length <= 80, `行超 80 列: ${line.length}`)
    assert.ok(!line.includes('>'), '不得用 ">" 范围（SHELXL 按文件顺序展开，真实事故直接中止）')
  }
  const simuAtoms = r.lines.filter((l) => l.startsWith('SIMU')).flatMap((l) => l.slice(5).trim().split(/\s+/))
  assert.deepEqual(simuAtoms.slice().sort(), chain.map((a) => a.id).sort(), 'SIMU 块拼起来应覆盖全部原子且不重复')
  // 混入各向同性 H：DELU 不得包含
  const withH = [...chain.slice(0, 3), { id: 'H1', element: 'H', adp: 'iso' as const }]
  const withHBonds = [{ a: chain[0].id, b: 'H1' }, { a: chain[1].id, b: 'H1' }]
  const r2 = generateRestraints(withHBonds, withH, { sadi: false, simu: false })
  const deluAtoms = r2.lines.filter((l) => l.startsWith('DELU')).flatMap((l) => l.slice(5).trim().split(/\s+/))
  assert.ok(!deluAtoms.includes('H1'), 'riding H 不进 DELU')
  assert.equal(r2.deluAtoms, 3)
})

// ---------------------------------------------------------------------------
// 菜单接线：中止语义 + stay 导航 + 门禁放宽 + project→analysis
// ---------------------------------------------------------------------------

const BAD_INS = [
  'TITL bad input model',
  `REM ${'x'.repeat(80)}`, // 83+ 列 → SHELXL 直接中止（真实事故 #1）
  'CELL 0.0251 9.467 9.578 18.927 90 98.33 90',
  'LATT 1',
  'SFAC C ZN O',
  'UNIT 8 1 8',
  'ZN1 2 0.0000 0.3180 0.5000',
  'C1 1 0.1000 0.4000 0.5500',
  'O1 3 0.9000 0.2000 0.4500',
].join('\n')

/** 同一模型去掉那条 83 列的 REM：能过 INS preflight，SHELX 会真的被调用。
 *  ZERR/END 是实测的硬要求（缺 ZERR → 0 字节 .res；缺 END → 指令读取不完整），
 *  夹具补齐它们，才能测到"程序确实在任务目录跑过"这件事。 */
const CLEAN_INS = [
  ...BAD_INS.split('\n').filter((l) => !l.startsWith('REM ')).slice(0, 2),
  'ZERR 4 0 0 0 0 0 0',
  ...BAD_INS.split('\n').filter((l) => !l.startsWith('REM ')).slice(2),
  'HKLF 4',
  'END',
].join('\n')

test('refine_n：80 列中止 → "Refinement aborted" + success=false（真实 shelxl）', { skip: !HAS_SHELXL && 'shelxl binary not present' }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'menu-abort-'))
  const temp = await mkdtemp(join(tmpdir(), 'menu-abort-t-'))
  const out = await mkdtemp(join(tmpdir(), 'menu-abort-o-'))
  await writeFile(join(data, 'bad.ins'), BAD_INS)
  const ctx: Kctx = { tempDir: temp, outDir: out, dataDir: data, name: 'bad', shelxDir: BIN_DIR }
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'refine' }, () => ctx)
  const res = await executeMenuAction(state, { action: 'select', option: 'refine_n', inputs: { cycles: 5, stay: true } }, () => ctx)
  assert.ok(!res.error, `不应被门禁拦截: ${res.error}`)
  assert.equal(res.node, 'refine', 'stay=true 应留在 refine 节点（旧：自动跳 report）')
  assert.match(String(res.message), /^Refinement aborted:/, `message 应以 Refinement aborted 开头，实际: ${res.message}`)
  assert.match(String(res.message), /LONGER THAN 80/i, 'abortReason 应含 SHELXL 原始错误行')
  const data2 = res.result as Record<string, unknown>
  assert.equal(data2.success, false, 'success 必须为 false（旧行为：success:true + R1=n/a）')
  assert.ok((data2.messages as string[]).some((m) => m.startsWith('[model]')), '应回显本次模型输入指纹')
})

test('refine_n：insText 显式模型直写 temp（A/B 变体通道）', { skip: !HAS_SHELXL && 'shelxl binary not present' }, async () => {
  const data = await mkdtemp(join(tmpdir(), 'menu-ins-'))
  const temp = await mkdtemp(join(tmpdir(), 'menu-ins-t-'))
  const out = await mkdtemp(join(tmpdir(), 'menu-ins-o-'))
  await writeFile(join(data, 'ab.ins'), BAD_INS)
  const ctx: Kctx = { tempDir: temp, outDir: out, dataDir: data, name: 'ab', shelxDir: BIN_DIR }
  const variant = BAD_INS.replace('ZN1 2', 'CU1 2').replace('SFAC C ZN O', 'SFAC C CU O') // A/B：Zn→Cu
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'refine' }, () => ctx)
  const res = await executeMenuAction(state, { action: 'select', option: 'refine_n', inputs: { cycles: 5, insText: variant } }, () => ctx)
  assert.ok(!res.error, `不应被拦截: ${res.error}`)
  const tempIns = await readFile(join(temp, 'ab.ins'), 'utf-8')
  assert.ok(tempIns.includes('CU1 2'), 'temp .ins 必须是调用方的变体模型（旧事故：被 dataDir 副本覆盖成 Zn 轮）')
  assert.ok(tempIns.includes('SFAC C CU O'))
  const msgs = (res.result as Record<string, unknown>).messages as string[]
  assert.ok(msgs.some((m) => m.includes('source=inputs.insText') && m.includes('sha1=')), '回显应标明模型来源与指纹')
})

test('refine 门禁放宽：只有含模型原子的 .ins（无 .res）也可进入 refine', async () => {
  const data = await mkdtemp(join(tmpdir(), 'gate-'))
  const temp = await mkdtemp(join(tmpdir(), 'gate-t-'))
  // .ins 有原子、无 .res（旧门禁：强制先手工 cp .ins .res 种子）
  await writeFile(join(data, 'g.ins'), 'TITL continue from ins\nCELL 0.71 4 5 6 90 90 90\nLATT 1\nSFAC C\nUNIT 1\nC1 1 0.1 0.1 0.1\nHKLF 4\nEND\n')
  const ctx: Kctx = { tempDir: temp, outDir: temp, dataDir: data, name: 'g' }
  const state = createMenuToolState()
  const res = await executeMenuAction(state, { action: 'select', option: 'refine' }, () => ctx)
  assert.ok(!res.error, `含原子 .ins 应放行 refine，实际: ${res.error}`)
  assert.equal(res.node, 'refine')
})

test('project 节点可直接进 analysis 子菜单（旧：必须先回 main，多两跳）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nav-'))
  const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'n' }
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'project' }, () => ctx)
  const res = await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  assert.ok(!res.error, `project→analysis 应可达: ${res.error}`)
  assert.equal(res.node, 'analysis')
  const back = await executeMenuAction(state, { action: 'select', index: 0 }, () => ctx)
  assert.equal(back.node, 'project', '0 应回到 project（而非 main）')
})

test('structure_overview：UNIT 与模型不一致 → WARNING（SHELXL 不校验 UNIT）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unit-'))
  // UNIT C 计数 1 < 模型 2 个 C（真实事故：2 次轴金属被错误乘 2 后 UNIT 与模型脱节）
  const txt = [
    'TITL unit check',
    'CELL 0.0251 9.467 9.578 18.927 90 98.33 90',
    'LATT 1',
    'SFAC C O ZN',
    'UNIT 1 4 1',
    'ZN1 3 0.0000 0.3180 0.5000',
    'C1 1 0.1000 0.4000 0.5500',
    'C2 1 0.2000 0.4000 0.5500',
    'O1 2 0.9000 0.2000 0.4500',
    'O2 2 0.8000 0.2000 0.4500',
    'O3 2 0.7000 0.2000 0.4500',
    'O4 2 0.6000 0.2000 0.4500',
    'HKLF 4',
    'END',
  ].join('\n')
  await writeFile(join(dir, 'u.ins'), txt)
  await writeFile(join(dir, 'u.res'), txt)
  const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'u' }
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const res = await executeMenuAction(state, { action: 'select', option: 'structure_overview' }, () => ctx)
  assert.ok(!res.error, `不应失败: ${res.error}`)
  assert.match(String(res.message), /WARNING: UNIT count for C is 1 but the model lists 2/)
})

test('constraints_gen：菜单级生成环 SADI + DELU/SIMU 分块（ins 字段可直接并入 .ins）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cgen-'))
  // 苯环 C1..C6（真实六边形，边长 1.39Å）+ 远处的金属
  const cell = { a: 9.467, b: 9.578, c: 18.927 }
  const hexPts = Array.from({ length: 6 }, (_, i) => {
    const th = (Math.PI / 3) * i
    return { x: 2 + 1.39 * Math.cos(th), y: 2 + 1.39 * Math.sin(th), z: 2 }
  })
  const ring = hexPts.map((p, i) => `C${i + 1} 1 ${(p.x / cell.a).toFixed(4)} ${(p.y / cell.b).toFixed(4)} ${(p.z / cell.c).toFixed(4)}`)
  const txt = [
    'TITL ring gen',
    `CELL 0.0251 ${cell.a} ${cell.b} ${cell.c} 90 98.33 90`,
    'LATT 1',
    'SFAC C ZN',
    'UNIT 6 1',
    ...ring,
    'ZN1 2 0.5000 0.3180 0.5000',
    'HKLF 4',
    'END',
  ].join('\n')
  await writeFile(join(dir, 'cg.ins'), txt)
  await writeFile(join(dir, 'cg.res'), txt)
  const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'cg' }
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const res = await executeMenuAction(state, { action: 'select', option: 'constraints_gen' }, () => ctx)
  assert.ok(!res.error, `不应失败: ${res.error}`)
  const data = res.result as { metrics: { sadiPairs: number }; ins: string; rings: { size: number }[] }
  assert.equal(data.metrics.sadiPairs, 6, `六元环应生成 6 对 SADI，实际 ${JSON.stringify(data.metrics)}`)
  const ins = String(data.ins)
  assert.ok(ins.split('\n').every((l) => l.length <= 80), '生成行必须全部 ≤80 列')
  assert.ok(!ins.includes('>'), '不得包含 ">" 范围')
  assert.match(String(res.message), /1 ring\(s\)/)
})

test('任务 ctx 端到端：insText 变体 + stay 在任务作用域下照常工作', { skip: !HAS_SHELXL && 'shelxl binary not present' }, async () => {
  // 回归 p-refinen-input-clobbering 的原始场景形状：任务目录（temp===out）里跑 A/B 变体。
  // 这里刻意**不给 .hkl**：模型本身能过 preflight，SHELX 照常被调用并留下 .lst，
  // 只是没有数据可精修 → 0 字节 .res → 中止（该测试要验的是"模型落到任务目录"与"程序在
  // 任务目录运行"，不是某类具体错误）。
  const data = await mkdtemp(join(tmpdir(), 'task-data-'))
  const task = await mkdtemp(join(tmpdir(), 'task-dir-'))
  await writeFile(join(data, 'tpb.ins'), BAD_INS)
  const ctx: Kctx = { tempDir: task, outDir: task, dataDir: data, name: 'tpb', shelxDir: BIN_DIR }
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'refine' }, () => ctx)
  const res = await executeMenuAction(state, { action: 'select', option: 'refine_n', inputs: { cycles: 5, stay: true, insText: CLEAN_INS.replace('ZN1 2', 'CU1 2') } }, () => ctx)
  assert.equal(res.node, 'refine')
  assert.match(String(res.message), /^Refinement aborted:/)
  const taskIns = await readFile(join(task, 'tpb.ins'), 'utf-8')
  assert.ok(taskIns.includes('CU1 2'), '任务目录 .ins 应为本次变体（旧事故被 dataDir 副本覆盖）')
  const stat1 = await stat(join(task, 'tpb.lst'))
  assert.ok(stat1.isFile(), 'SHELXL 应在任务目录留下 .lst')
})
