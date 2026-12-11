import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildRuncoreMenu, discloseNode, getVisibleOptions } from '../runcore-menu.ts'
import type { Kctx } from '../runcore.ts'

function emptyCtx(): Kctx {
  return { tempDir: '/nonexistent-temp', dataDir: '/nonexistent-data', name: 'x' }
}

test('披露式菜单：主菜单含完整流程 + 领域分析入口 + 项目/任务管理 + 报告（docs/43/47）', () => {
  const menu = buildRuncoreMenu()
  // 10 项：prep/ins_build/solve/refine/collect/squeeze/checkcif/project/analysis/report
  // （docs/43 新增 analysis、report 导航；docs/47 新增 project；ins_build = 从化学信息生成 .ins）
  assert.equal(menu.main.options.length, 10)
  const ids = menu.main.options.map((o) => o.id)
  // docs/49 §6.5：流程编号统一后，菜单项按流程步序排列（project 管理排在最后）
  assert.deepEqual(ids, ['prep', 'ins_build', 'solve', 'refine', 'collect', 'squeeze', 'checkcif', 'analysis', 'report', 'project'])
})

test('领域能力全覆盖：analysis 子菜单暴露全部领域能力（docs/43 §3）', () => {
  const menu = buildRuncoreMenu()
  const analysis = menu.analysis
  assert.ok(analysis, '应含 analysis 子菜单')
  const ids = analysis.options.map((o) => o.id)
  // analyzeStructure / structureQuery / structureFocus / structureExtend / geometry_coordination /
  // disorder_merge / ins_decision / ins_edit / hkl_health / symmetry_expand / template_match
  assert.ok(ids.includes('structure_summary'), '应含结构解析 analyzeStructure')
  assert.ok(ids.includes('structure_query'), '应含按需查询 structureQuery')
  assert.ok(ids.includes('structure_focus'), '应含焦点解析 structureFocus')
  assert.ok(ids.includes('structure_extend'), '应含焦点延拓 structureExtend')
  assert.ok(ids.includes('geometry_coordination'), '应含几何置信 classifyCoordination')
  assert.ok(ids.includes('disorder_merge'), '应含无序归并 mergeDisorderSites')
  assert.ok(ids.includes('ins_decision'), '应含 INS 指令决策 insgen')
  assert.ok(ids.includes('ins_edit'), '应含 INS 指令编辑 insEditor')
  assert.ok(ids.includes('hkl_health'), '应含数据健康检查 parseHkl/hklHealthCheck')
  assert.ok(ids.includes('symmetry_expand'), '应含空间群展开 expandSymmetry')
  assert.ok(ids.includes('template_match'), '应含化学模板匹配/取代基')
  // docs/47：统计面板 + AI 标注账本
  assert.ok(ids.includes('structure_panel'), '应含统计面板')
  assert.ok(ids.includes('mark_fragment'), '应含 AI 标注 mark_fragment')
  assert.ok(ids.includes('view_ledger'), '应含查看账本 view_ledger')
  assert.ok(ids.includes('reset_ledger'), '应含清空账本 reset_ledger')
})

test('项目/任务管理子菜单：project 节点暴露隔离/索引/经验笔记（docs/47）', () => {
  const menu = buildRuncoreMenu()
  const proj = menu.project
  assert.ok(proj, '应含 project 子菜单')
  const ids = proj.options.map((o) => o.id)
  assert.ok(ids.includes('project_new'), '应含新建项目/任务 project_new')
  assert.ok(ids.includes('project_list'), '应含列出项目/任务 project_list')
  assert.ok(ids.includes('task_switch'), '应含切换当前任务 task_switch')
  assert.ok(ids.includes('task_notes'), '应含经验笔记 task_notes')
  assert.ok(ids.includes('past_notes'), '应含检索过去经验 past_notes')
  assert.ok(ids.includes('task_finish'), '应含完工记录 task_finish')
})

test('流程约束：solve 需要 .ins 前置（硬门禁，未满足则不可见）', async () => {
  const menu = buildRuncoreMenu()
  const visible = await getVisibleOptions(menu.main, emptyCtx())
  // prep 无 requires 始终可见；solve/refine 需前置文件，空目录下不可见；
  // suggest 项（collect/squeeze/checkcif/analysis/report）跳过前置仍可见（允许跳过）
  assert.ok(visible.some((o) => o.id === 'prep'), 'prep 应可见')
  assert.ok(!visible.some((o) => o.id === 'solve'), 'solve 需 .ins，空目录不可见')
  assert.ok(!visible.some((o) => o.id === 'refine'), 'refine 需 .res，空目录不可见')
  assert.ok(visible.some((o) => o.id === 'analysis'), 'analysis 是 suggest，空目录应可见')
})

test('流程约束：提供 .ins 后 solve 可见，.res 后 refine 可见', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'x.ins'), 'TITL x')   // .ins 就位
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  const v1 = await getVisibleOptions(buildRuncoreMenu().main, ctx)
  assert.ok(v1.some((o) => o.id === 'solve'), '有 .ins 时 solve 应可见')
  assert.ok(!v1.some((o) => o.id === 'refine'), '无 .res 时 refine 仍不可见')

  // 加上 .res（solve 产物）后 refine 可见
  await writeFile(join(data, 'x.res'), 'CELL 1 10 11 12 90 90 90\nLATT 1\nEND')
  const v2 = await getVisibleOptions(buildRuncoreMenu().main, ctx)
  assert.ok(v2.some((o) => o.id === 'refine'), '有 .res 时 refine 应可见')
})

test('披露：只显示当前可见项 + 流程路线（不泄露未解锁项）', async () => {
  const menu = buildRuncoreMenu()
  // 空目录：只有 prep / suggest 项可见
  const text = await discloseNode(menu.main, emptyCtx())
  assert.ok(text.includes('Flow route'), '应含 Flow route')
  assert.ok(text.includes('Prepare data'), 'prep 可见')
  assert.ok(text.includes('hard gate'), '应标注 hard gate')
  // 当前可执行部分不含 solve（未解锁）。按条目 id 判断——标签正文里出现 "solve" 字样（如 ins_build 的说明）不算。
  const executable = text.split('Currently executable:')[1] ?? ''
  const ids = executable.split('\n').map((l) => /^\s*\d+:\s*(\S+)/.exec(l)?.[1]).filter(Boolean)
  assert.ok(!ids.includes('solve'), `未解锁的 solve 不应出现在「Currently executable」（实际：${ids.join(', ')}）`)
})

test('流程约束：suggest 项（collect）在前置未满足时仍可见（允许跳过）', async () => {
  const menu = buildRuncoreMenu()
  const visible = await getVisibleOptions(menu.main, emptyCtx())
  // collect 是 suggest：即使 .res 未就位也保留可见（允许跳过），而非隐藏
  assert.ok(visible.some((o) => o.id === 'collect'), 'suggest 项 collect 应始终可见')
})

test('披露：suggest 项在「Currently executable」区可见并可跳过', async () => {
  const menu = buildRuncoreMenu()
  const text = await discloseNode(menu.main, emptyCtx())
  const executable = text.split('Currently executable:')[1] ?? ''
  assert.ok(executable.includes('collect'), 'suggest 项应出现在当前可执行（可跳过）')
})

test('suggest 项仍标注「suggest」而非「hard gate」', async () => {
  const menu = buildRuncoreMenu()
  const text = await discloseNode(menu.main, emptyCtx())
  // collect 标 suggest → 显示 [suggest]
  const flowSection = text.split('Flow route:')[1]?.split('Currently executable:')[0] ?? ''
  assert.ok(flowSection.includes('[suggest]'), 'collect 应标注为 suggest')
  // refine 标 hard → 显示 [hard gate]
  assert.ok(flowSection.includes('[hard gate]'), 'refine 应标注为 hard gate')
})

test('披露：含溶剂遮蔽分析（squeeze）操作', () => {
  const menu = buildRuncoreMenu()
  const squeeze = menu.main.options.find((o) => o.id === 'squeeze')
  assert.ok(squeeze, '应含 squeeze 菜单项')
  assert.ok(squeeze!.label.includes('Solvent masking'), '标签含溶剂遮蔽')
})

test('披露：选项带 run 可执行包装', () => {
  const menu = buildRuncoreMenu()
  const prep = menu.main.options.find((o) => o.id === 'prep')!
  assert.equal(typeof prep.run, 'function')
})

test('披露：solve/refine 仅导航（next 子菜单），不叠加执行（docs/43 D2）', () => {
  const menu = buildRuncoreMenu()
  const solve = menu.main.options.find((o) => o.id === 'solve')!
  assert.equal(solve.next, 'solve', 'main.solve 应导航到 solve 子菜单')
  // main.solve 是导航项，run 不应真的调 solve() —— 由 solve 子菜单的 solve_xt/solve_xs 执行
  assert.equal(solve.flow?.lock, 'hard', 'main.solve 应保持 hard 门禁')
  const refine = menu.main.options.find((o) => o.id === 'refine')!
  assert.equal(refine.next, 'refine', 'main.refine 应导航到 refine 子菜单')
})

test('披露：solve 子菜单含 SHELXT 与 SHELXS 两种求解（docs/43 D3 名实相符）', () => {
  const menu = buildRuncoreMenu()
  const ids = menu.solve.options.map((o) => o.id)
  assert.ok(ids.includes('solve_xt'), '应含 SHELXT 求解项')
  assert.ok(ids.includes('solve_xs'), '应含 SHELXS 求解项')
})

test('披露：refine_n 导航可达 report，report 含摘要（docs/43 D4/D5）', () => {
  const menu = buildRuncoreMenu()
  const refine_n = menu.refine.options.find((o) => o.id === 'refine_n')!
  assert.equal(refine_n.next, 'report', 'refine_n 应能导航到 report（消除死导航）')
  assert.ok(menu.report.options.some((o) => o.id === 'report_summary'), 'report 应含摘要项（消除死胡同）')
})
