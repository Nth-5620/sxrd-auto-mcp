/**
 * docs49-refactor.test.ts —— docs/49 §6 改造的回归测试（输出分层/去引导/择手参数化/周期性块）。
 *
 * 钉住四类行为：
 *   1. show/perceive 不携带粘性 lastResult（§5.2）；
 *   2. select 响应 message 单通道 + verdict 独立通道（§6.1/§6.5），reliability 分类带 rule/threshold
 *      provenance 且无祈使句（§3.2/§6.2）；
 *   3. template_match 披露模板库内容（§3.1：matched 0 ≠ 库外不存在），取代基在 verdict 通道；
 *   4. solve_xt 标签机制事实化（§6.4）、hand 参数化择手（§6.2）、structure_overview 周期性块（§6.3）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createMenuToolState, executeMenuAction } from '../menu-tool.ts'
import { buildRuncoreMenu } from '../runcore-menu.ts'
import type { Kctx } from '../runcore.ts'

/** 最小可解析 .res（P-1，含 UNIT/SFAC 供每胞成分回退） */
const RES = 'CELL 1 10 11 12 90 90 90\nLATT 1\nSYMM -x,-y,-z\nSFAC C O\nUNIT 8 4\nC1 1 0.10 0.20 0.30 1 0.02\nO1 2 0.20 0.30 0.40 1 0.02\nEND\n'

async function resCtx(): Promise<{ ctx: Kctx; cleanup: () => Promise<void> }> {
  const data = await mkdtemp(join(tmpdir(), 'd49-data-'))
  const temp = await mkdtemp(join(tmpdir(), 'd49-tmp-'))
  await writeFile(join(data, 'x.res'), RES)
  return {
    ctx: { tempDir: temp, dataDir: data, name: 'x' },
    cleanup: async () => { /* tmpdir 自清理 */ },
  }
}

test('show/perceive 不携带粘性 lastResult（docs/49 §5.2）', async () => {
  const { ctx } = await resCtx()
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'prep' }, () => ctx)
  const show1 = await executeMenuAction(state, { action: 'show' }, () => ctx)
  assert.ok(!('lastResult' in show1), 'show 不应携带 lastResult')
  const per = await executeMenuAction(state, { action: 'perceive' }, () => ctx)
  assert.ok(!('lastResult' in per), 'perceive 不应携带 lastResult')
})

test('主菜单流程路线编号唯一来源 flow.step，标签无手写序号（docs/49 §5.3）', () => {
  const menu = buildRuncoreMenu()
  for (const opt of menu.main.options) {
    assert.ok(!/^\d+\.\s/.test(opt.label), `标签不应以手写序号开头: ${opt.label}`)
  }
  const steps = menu.main.options.map((o) => o.flow?.step ?? -1)
  // 编号必须覆盖 1..N 且无空洞；同一阶段内的多个入口（如 prep 与 ins_build 都属于"准备"）共用阶段号。
  const distinct = [...new Set(steps)].sort((a, b) => a - b)
  assert.deepEqual(distinct, distinct.map((_, i) => i + 1), `flow.step 应为连续的阶段号（实际：${steps.join(',')}）`)
})

test('solve_xt/solve_xs 标签只写机制事实（docs/49 §6.4：无 generally best / small molecule）', () => {
  const menu = buildRuncoreMenu()
  const xt = menu.solve.options.find((o) => o.id === 'solve_xt')!
  const xs = menu.solve.options.find((o) => o.id === 'solve_xs')!
  for (const label of [xt.label, xs.label]) {
    assert.ok(!/best|small molecule/i.test(label), `标签不应含评价性措辞: ${label}`)
  }
  assert.match(xt.label, /dual-space/, 'solve_xt 标签写机制（dual-space）')
  assert.match(xs.label, /direct methods/, 'solve_xs 标签写机制（direct methods）')
  assert.ok(xt.params?.hand, 'solve_xt 应有 hand 参数（择手参数化）')
})

test('structure_overview 菜单项输出周期性数据块（HM 空间群 + 不对称单元标注）', async () => {
  const { ctx } = await resCtx()
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const r = await executeMenuAction(state, { action: 'select', option: 'structure_overview' }, () => ctx)
  assert.ok(!r.error, `不应报错: ${String(r.error)}`)
  const msg = String(r.message)
  assert.match(msg, /Space group: P-1 \(#2, triclinic, centrosymmetric/)
  assert.match(msg, /Asymmetric unit \(what the model file contains, NOT the full cell\)/)
  assert.match(msg, /Unit-cell content \(UNIT instruction\): 12 atoms — C 8, O 4/)
  const ov = (r.result as Record<string, unknown>).overview as Record<string, unknown>
  assert.equal((ov.spaceGroup as Record<string, unknown>).name, 'P-1')
})

test('structure_focus：verdict 独立通道 + reliability 带 rule/threshold provenance（docs/49 §6.1）', async () => {
  const { ctx } = await resCtx()
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const r = await executeMenuAction(state, { action: 'select', option: 'structure_focus', inputs: { atom: 'C1' } }, () => ctx)
  assert.ok(!r.error, `不应报错: ${String(r.error)}`)
  assert.ok(r.verdict, 'focus 应有 verdict 通道')
  const verdict = r.verdict as Record<string, unknown>
  assert.ok(verdict.reliability, 'verdict 含 reliability')
  assert.ok((r.result as Record<string, unknown>).focus, 'result 含 focus 数据（env/coordination/summary）')
  // 响应瘦身：message 不再等于完整 summary（单通道短摘要）
  const msgLen = String(r.message).length
  const focusData = (r.result as Record<string, unknown>).focus as Record<string, unknown>
  const summaryLen = String(focusData.summary ?? '').length
  assert.ok(msgLen < summaryLen, `message(${msgLen}) 应短于完整 summary(${summaryLen})`)
})

test('reliability 提示无祈使句（docs/49 §6.2：do NOT 类措辞移出数据通道）', async () => {
  const { ctx } = await resCtx()
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const r = await executeMenuAction(state, { action: 'select', option: 'structure_focus', inputs: { atom: 'C1' } }, () => ctx)
  const verdict = (r.verdict ?? {}) as Record<string, unknown>
  const rel = verdict.reliability as { attention?: string; flags?: { rule?: string; threshold?: string }[] }
  assert.ok(rel.attention != null)
  assert.ok(!/do NOT|do not |must not/i.test(rel.attention ?? ''), `attention 不应含祈使句: ${rel.attention}`)
  for (const f of rel.flags ?? []) {
    if (f.rule != null) assert.ok(!/do NOT|do not /i.test(f.rule), `rule 不应含祈使句: ${f.rule}`)
  }
})

test('template_match：披露模板库内容，matched 0 ≠ 库外不存在（docs/49 §3.1）', async () => {
  const { ctx } = await resCtx()
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const r = await executeMenuAction(state, { action: 'select', option: 'template_match' }, () => ctx)
  assert.ok(!r.error, `不应报错: ${String(r.error)}`)
  const msg = String(r.message)
  assert.match(msg, /library \(\d+ templates?/, '消息应披露库规模')
  assert.match(msg, /→ 0 matched/, 'matched 0 是中性计数表述')
  assert.ok(!/\(no metal-cluster SBU matched\)/.test(msg), '不再输出裸否定断言')
  const result = r.result as Record<string, unknown>
  const data = result.data as Record<string, unknown>
  assert.ok(data?.library, 'result.data.library 应披露库内容')
  const note = String((data.library as Record<string, unknown>).note ?? '')
  assert.match(note, /no SBU exists/, '库披露应说明 matched 0 的含义边界')
})

test('hkl_health 消息写明 maxIndex 语义（docs/49 §5.4）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'd49-hkl-'))
  const temp = await mkdtemp(join(tmpdir(), 'd49-hklt-'))
  await writeFile(join(data, 'x.hkl'), '   0   6   0   512.0   12.1\n   1   0   0    48.0    3.2\n')
  await writeFile(join(data, 'x.res'), RES)
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const r = await executeMenuAction(state, { action: 'select', option: 'hkl_health' }, () => ctx)
  const msg = String(r.message)
  assert.match(msg, /strongest reflection \(max \|F\|\): hkl=\(0,6,0\)/, '应写明 strongest-F 语义')
})

// ── 跨层自动导航（平台实测：LLM 常在子菜单里直接点名父/兄弟菜单项）─────────────────────────
test('跨层自动导航：在子菜单里点名只存在于别处的项，自动切换而不是报错', async () => {
  const { ctx } = await resCtx()
  const state = createMenuToolState()
  // 用无前置的 project 子菜单做起点（solve 有 .ins 硬前置，空目录下进不去）
  await executeMenuAction(state, { action: 'select', option: 'project' }, () => ctx)
  assert.equal(state.currentNodeId, 'project')
  // ins_build 只存在于 main（project 子菜单没有同名项）→ 必须触发跨层导航
  const r = await executeMenuAction(state, { action: 'select', option: 'ins_build', inputs: { spaceGroup: 'P-1', cell: '8 7 6 88 97 101', formula: 'C7 H5 Br O2', Z: 2, userConfirmed: true } }, () => ctx)
  assert.ok(!r.error, `不应报错：${String(r.error)}`)
  assert.equal(state.currentNodeId, 'main', '应已切到 main 节点')
  assert.match(String(r.message ?? ''), /auto-navigated/, '消息里说明发生了自动导航')
  await executeMenuAction(state, { action: 'select', index: 0 }, () => ctx)
  assert.equal(state.currentNodeId, 'project', '0 返回应回到 project（导航栈记住了来路）')
})

test('跨层自动导航：id 不存在时错误消息给出全菜单的可用 id', async () => {
  const { ctx } = await resCtx()
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'select', option: 'no_such_option' }, () => ctx)
  assert.ok(r.error, '应报错')
  assert.match(String(r.error), /option ids exist in the whole menu/)
})
