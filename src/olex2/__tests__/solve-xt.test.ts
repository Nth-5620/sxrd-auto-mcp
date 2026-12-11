/**
 * solve-xt.test.ts —— SHELXT 双手解收集修复的回归测试（docs/48 HIGH-1）。
 *
 * 修复内容：collectResults 识别 SHELXT 的 <name>_a/_b.res + <name>.lxt 产物，
 * 解析 .lxt 末尾双手对照表（parseShelxtHands）、按可解释规则择手（selectShelxtHand）、
 * 规整为 <name>.res 并在 messages 完整披露 —— 此前 solve_xt 跑完必报 success=false 且静默。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { collectResults, parseShelxtHands, selectShelxtHand, handNotes, handComparisonNotes, type Kctx, type ShelxtHand } from '../runcore.ts'

// 真实 .lxt 末尾对照表片段（取自 HNO3_auto 实测；文件令牌替换为 XT1 以便复用）
const LXT_TABLE = `
   R1  Rweak Alpha SysAbs  Orientation      Space group  Flack_x  File        Formula
 0.247 0.035 0.047 0.00      as input       Im-3                 XT1_a  C41 N4 O11 Cu2
 0.230 0.033 0.048 0.00      as input       I23           0.49   XT1_b  C33 N12 O11 Cu2
`
// 非中心对称场景：双手都有 Flack_x（绝对构型可判）
const LXT_TABLE_FLACK = `
   R1  Rweak Alpha SysAbs  Orientation      Space group  Flack_x  File        Formula
 0.048 0.031 0.044 0.00      as input       P2(1)         0.02   XT2_a  C10 H12 O2
 0.051 0.033 0.046 0.00      as input       P2(1)         0.98   XT2_b  C10 H12 O2
`

/** 最小 .res 文本（atomCount 正则按 `label 数字 x y z` 计数；含 LATT 供空间群提取。
 * 注：不写 CELL/TITL 行 —— collectResults 的既有 atomCount 启发式会把它计入（真实基线同此行为）。 */
const resA = 'LATT -1\nC1 1 0.10 0.20 0.30\nO1 3 0.20 0.30 0.40\n'
const resB = 'LATT -2\nC1 1 0.10 0.20 0.30\nN1 2 0.20 0.30 0.40\nO1 3 0.30 0.40 0.50\n'

test('parseShelxtHands：解析真实 .lxt 对照表（中心对称：A 无 Flack / B 有 Flack）', () => {
  const hands = parseShelxtHands(LXT_TABLE, 'XT1')
  assert.equal(hands.length, 2)
  assert.deepEqual(
    { hand: hands[0].hand, r1: hands[0].r1, sg: hands[0].spaceGroup, flack: hands[0].flackX, formula: hands[0].formula },
    { hand: 'a', r1: 0.247, sg: 'Im-3', flack: undefined, formula: 'C41 N4 O11 Cu2' },
  )
  assert.deepEqual(
    { hand: hands[1].hand, r1: hands[1].r1, sg: hands[1].spaceGroup, flack: hands[1].flackX, formula: hands[1].formula },
    { hand: 'b', r1: 0.23, sg: 'I23', flack: 0.49, formula: 'C33 N12 O11 Cu2' },
  )
})

test('parseShelxtHands：无对照表时返回空数组', () => {
  assert.deepEqual(parseShelxtHands('no table here', 'XT1'), [])
})

test('selectShelxtHand：仅单手有 Flack（中心对称场景）→ 低 R1 规则', () => {
  const hands = parseShelxtHands(LXT_TABLE, 'XT1')
  const { pick, reason } = selectShelxtHand(hands)
  assert.equal(pick?.hand, 'b') // R1 0.230 < 0.247
  assert.match(reason, /R1/)
})

test('selectShelxtHand：双手都有 Flack（非中心对称）→ |Flack|→0 规则', () => {
  const hands = parseShelxtHands(LXT_TABLE_FLACK, 'XT2')
  const { pick, reason } = selectShelxtHand(hands)
  assert.equal(pick?.hand, 'a') // |0.02| < |0.98|
  assert.match(reason, /Flack/)
})

test('selectShelxtHand：空数组 → null + 默认原因', () => {
  const { pick, reason } = selectShelxtHand([] as ShelxtHand[])
  assert.equal(pick, null)
  assert.match(reason, /default/)
})

test('handNotes：Flack≈0.5 → 标注无绝对结构信息（docs/49 §3.3 Flack 陷阱）', () => {
  const hands = parseShelxtHands(LXT_TABLE, 'XT1')
  const b = hands.find((h) => h.hand === 'b')!
  const notes = handNotes(b)
  assert.ok(notes.some((n) => /near 0\.5/.test(n) && /no absolute-structure information/.test(n)), `应标注 Flack≈0.5 无意义: ${notes.join('; ')}`)
  const a = hands.find((h) => h.hand === 'a')!
  // A（Im-3，中心对称，无 Flack）→ 标注"中心对称空间群 Flack 不适用"
  const notesA = handNotes(a)
  assert.ok(notesA.some((n) => /centrosymmetric/.test(n)), `中心对称群应标注: ${notesA.join('; ')}`)
})

test('handComparisonNotes：两手化学式/空间群不同 → 中性对照备注', () => {
  const hands = parseShelxtHands(LXT_TABLE, 'XT1')
  const notes = handComparisonNotes(hands)
  assert.ok(notes.some((n) => /differ in formula/.test(n)), `应指出化学式不同: ${notes.join('; ')}`)
  assert.ok(notes.some((n) => /differ in space group/.test(n)), `应指出空间群不同: ${notes.join('; ')}`)
})

test('collectResults：SHELXT 双手产物 → success=true + 择手规整为 <name>.res + messages 完整披露', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'xt-fix-'))
  const outDir = await mkdtemp(join(tmpdir(), 'xt-out-'))
  await writeFile(join(tempDir, 'XT1_a.res'), resA, 'utf-8')
  await writeFile(join(tempDir, 'XT1_b.res'), resB, 'utf-8')
  await writeFile(join(tempDir, 'XT1.lxt'), `header\n${LXT_TABLE}\nSHELXT finished`, 'utf-8')
  const ctx: Kctx = { tempDir, dataDir: tempDir, name: 'XT1', outDir }
  const r = await collectResults(ctx)
  assert.equal(r.success, true, `expected success, got messages: ${r.messages.join(' | ')}`)
  assert.equal(r.atomCount, 3) // 优选手 B（3 原子，parseIns 口径非 Q 原子）
  assert.equal(r.spaceGroup, 'LATT -2') // 文件编码原文（保留）
  // 最小 fixture 无 SYMM 行 → 识别不到 HM 名（如实缺省）；真实带 SYMM 的识别在 periodicity.test
  assert.equal(r.spaceGroupHM, undefined)
  const names = r.products.map((p) => p.split(/[\\/]/).pop())
  for (const f of ['XT1.res', 'XT1_a.res', 'XT1_b.res', 'XT1.lxt']) assert.ok(names.includes(f), `missing product ${f}: ${names.join(',')}`)
  const shelxtMsgs = r.messages.filter((m) => m.includes('[shelxt]'))
  assert.ok(shelxtMsgs.length >= 2, 'should disclose hand table + selection')
  assert.match(shelxtMsgs.join(' '), /selected hand B/)
  assert.match(shelxtMsgs.join(' '), /lower R1/)
  // docs/49 §3.3：双手数据结构化回传，Flack≈0.5 有解读标注
  assert.ok(Array.isArray(r.hands) && r.hands!.length === 2, '应回传双手对照数据')
  assert.ok(r.hands!.some((h) => h.notes?.some((n) => /near 0\.5/.test(n))), 'Flack≈0.5 的手应有解读标注')
  assert.ok(r.handSelection, '应披露择手记录（requested/rule）')
  assert.equal(r.handSelection!.requested, 'auto')
})

test('collectResults：inputs.hand 择手覆盖（LLM 拍板，docs/49 §6.2）', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'xt-hand-'))
  const outDir = await mkdtemp(join(tmpdir(), 'xt-handout-'))
  await writeFile(join(tempDir, 'XT5_a.res'), resA, 'utf-8')
  await writeFile(join(tempDir, 'XT5_b.res'), resB, 'utf-8')
  await writeFile(join(tempDir, 'XT5.lxt'), `header\n${LXT_TABLE.replace(/XT1/g, 'XT5')}\nSHELXT finished`, 'utf-8')
  const ctx: Kctx = { tempDir, dataDir: tempDir, name: 'XT5', outDir }
  // auto 规则会选 B（低 R1），调用方拍板 A → 以 A 为准
  const r = await collectResults(ctx, { hand: 'a' })
  assert.equal(r.atomCount, 2, '应采用手 A（2 原子）')
  assert.equal(r.spaceGroup, 'LATT -1')
  assert.equal(r.handSelection?.requested, 'a')
  assert.equal(r.handSelection?.picked, 'a')
  assert.match(r.handSelection!.rule, /requested via inputs\.hand/)
  const sel = r.messages.find((m) => m.includes('selected hand'))
  assert.match(sel ?? '', /selected hand A/, '择手消息应写明 A')
})

test('collectResults：inputs.hand 请求不存在的手 → 回退 auto 并写明', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'xt-handx-'))
  const outDir = await mkdtemp(join(tmpdir(), 'xt-handxout-'))
  await writeFile(join(tempDir, 'XT6_a.res'), resA, 'utf-8')
  await writeFile(join(tempDir, 'XT6.lxt'), `header\n${LXT_TABLE.replace(/XT1/g, 'XT6').replace(/XT6_b/g, 'XT6_b (missing)')}\nSHELXT finished`, 'utf-8')
  const ctx: Kctx = { tempDir, dataDir: tempDir, name: 'XT6', outDir }
  // XT6_b.res 不存在 → hand='b' 拿不到内容 → 回退 auto（选 A，唯一在场的手）
  const r = await collectResults(ctx, { hand: 'b' })
  assert.equal(r.handSelection?.requested, 'b')
  assert.match(r.handSelection!.rule, /not present in hand table/)
  assert.equal(r.handSelection?.picked, 'a')
})

test('collectResults：无 SHELXT 痕迹 → 行为与旧版一致（不触发择手披露）', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'xt-old-'))
  const outDir = await mkdtemp(join(tmpdir(), 'xt-oldout-'))
  await writeFile(join(tempDir, 'XT3.res'), resA, 'utf-8')
  await writeFile(join(tempDir, 'XT3.lst'), 'R1 = 0.05\n', 'utf-8')
  const ctx: Kctx = { tempDir, dataDir: tempDir, name: 'XT3', outDir }
  const r = await collectResults(ctx)
  assert.equal(r.success, true)
  assert.ok(!r.messages.some((m) => m.includes('[shelxt]')), 'must not emit shelxt messages')
})

test('collectResults：SHELXT 痕迹比 <name>.res 旧（同 temp 后续跑过 SHELXS）→ 不误触发覆盖', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'xt-stale-'))
  const outDir = await mkdtemp(join(tmpdir(), 'xt-staleout-'))
  await writeFile(join(tempDir, 'XT4_a.res'), resA, 'utf-8')
  await writeFile(join(tempDir, 'XT4.lxt'), LXT_TABLE.replace(/XT1/g, 'XT4'), 'utf-8')
  // XT4.res 由"后续 SHELXS"重写：mtime 最新
  await writeFile(join(tempDir, 'XT4.res'), resB.replace('XT1', 'XT4'), 'utf-8')
  const old = new Date(Date.now() - 60_000)
  await utimes(join(tempDir, 'XT4.lxt'), old, old)
  await utimes(join(tempDir, 'XT4_a.res'), old, old)
  const ctx: Kctx = { tempDir, dataDir: tempDir, name: 'XT4', outDir }
  const r = await collectResults(ctx)
  assert.equal(r.success, true)
  assert.ok(!r.messages.some((m) => m.includes('[shelxt]')), 'stale shelxt traces must not trigger recovery')
  // outDir 里的 XT4.res 应仍是 SHELXS 版（LATT -2），未被旧痕迹的手 A（LATT -1）覆盖
  assert.equal(r.spaceGroup, 'LATT -2')
})
