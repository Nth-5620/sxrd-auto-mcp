import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createMenuToolState, executeMenuAction } from '../menu-tool.ts'
import type { Kctx } from '../runcore.ts'

/** 空目录 ctx（无任何文件 → 只有 suggest 项 + prep 可见） */
function emptyCtx(): Kctx {
  return { tempDir: '/nonexistent-temp', dataDir: '/nonexistent-data', name: 'x' }
}

test('crystal_menu: show 展示主菜单（含数据准备/求解/精修/收结果 + 领域分析入口）', async () => {
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'show' }, () => emptyCtx())
  assert.ok(r.node === 'main')
  const menu = String(r.menu)
  assert.ok(menu.includes('Prepare data'), '应含 Prepare data')
  assert.ok(menu.includes('Structure solution'), '应含 Structure solution')
  assert.ok(menu.includes('Structure refinement'), '应含 Structure refinement')
  assert.ok(menu.includes('analysis'), '应含领域分析入口 option id')
})

test('crystal_menu: 动态可见项返回稳定 option id（docs/43 消除序号漂移）', async () => {
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'show' }, () => emptyCtx())
  // 空目录：prep 无前置可见；solve/refine 是 hard 需 .ins/.res 不可见；suggest 项（collect/squeeze/checkcif/analysis/report）可见
  assert.ok(Array.isArray(r.visibleOptions), '应返回可见项数组')
  const vo = r.visibleOptions as { option: string; index: number }[]
  assert.ok(vo.some((v) => v.option === 'prep' && v.index === 1), 'prep 应稳定 id=prep index=1')
  assert.ok(!vo.some((v) => v.option === 'solve'), '空目录不加 .ins 时 solve 不可见')
  const menu = String(r.menu)
  assert.match(menu, /1: prep/, '整数序号 1 = prep')
})

test('crystal_menu: 提供文件后 solve/refine 出现（用稳定 id 判断，不再依赖漂移序号）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'x.ins'), 'TITL x')
  await writeFile(join(data, 'x.hkl'), 'hkl')
  await writeFile(join(data, 'x.res'), 'CELL 1 10 11 12 90 90 90\nLATT 1\nEND')
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  const r = await executeMenuAction(state, { action: 'show' }, () => ctx)
  const vo = r.visibleOptions as { option: string; index: number }[]
  assert.ok(vo.some((v) => v.option === 'solve'), '.ins 就位后 solve 应可见（稳定 id）')
  assert.ok(vo.some((v) => v.option === 'refine'), '.res 就位后 refine 应可见（稳定 id）')
  const menu = String(r.menu)
  assert.match(menu, /solve/, '菜单应含 solve')
  assert.match(menu, /refine/, '菜单应含 refine')
})

test('crystal_menu: 显示元操作（负整数）与返回 0', async () => {
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'show' }, () => emptyCtx())
  const menu = String(r.menu)
  assert.ok(menu.includes('-1: save'), '应显示 -1 save 保存产物')
  assert.ok(menu.includes('-2: exit'), '应显示 -2 exit 结束会话')
  assert.ok(menu.includes('root menu'), '根菜单应提示无上级')
})

test('crystal_menu: select 按稳定 option 执行（option=prep = 数据准备）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'x.ins'), 'TITL x')
  await writeFile(join(data, 'x.hkl'), 'hkl')
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  const r = await executeMenuAction(state, { action: 'select', option: 'prep' }, () => ctx)
  assert.ok(r.message, '应有消息')
  assert.ok(String(r.message).includes('Inputs prepared'), 'option=prep 应执行数据准备')
})

test('crystal_menu: select 0 返回上级（导航栈 pop）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'x.ins'), 'TITL x')
  const state = createMenuToolState()
  state.navStack = ['main']
  state.currentNodeId = 'solve'
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  const r = await executeMenuAction(state, { action: 'select', index: 0 }, () => ctx)
  assert.ok(r.node === 'main', '0 应返回 main')
  assert.ok(String(r.message).includes('Returned to parent'), '应提示返回上级')
})

test('crystal_menu: select 负整数 -2 结束会话', async () => {
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'select', index: -2 }, () => emptyCtx())
  assert.ok(r.result && (r.result as { exit?: boolean }).exit === true, '-2 应结束会话')
  assert.ok(String(r.message).includes('Session ended'), '应提示会话结束')
})

test('crystal_menu: select 负数 -1 保存产物快照（无产物时不报错）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  const r = await executeMenuAction(state, { action: 'select', index: -1 }, () => ctx)
  assert.ok(r.message, '应有消息')
  assert.ok(String(r.message).includes('product'), '-1 应触发保存（提示无产物）')
})

test('crystal_menu: select 越界整数序号被拦截', async () => {
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'select', index: 99 }, () => emptyCtx())
  assert.ok(r.error, '应返回错误')
  assert.ok(String(r.error).includes("No integer index '99'"), '应提示无该序号')
})

test('crystal_menu: 操作日志自动记录（show/select）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'x.ins'), 'TITL x')
  await writeFile(join(data, 'x.hkl'), 'hkl')
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  await executeMenuAction(state, { action: 'show' }, () => ctx)
  await executeMenuAction(state, { action: 'select', option: 'prep' }, () => ctx)
  assert.equal(state.history.length, 2, '应有 2 条日志')
  assert.equal(state.history[0].action, 'show')
  assert.equal(state.history[0].menu, 'main')
  assert.equal(state.history[1].action, 'select')
  assert.equal(state.history[1].option, 'prep', '日志应记录稳定 option id')
  assert.ok(state.history[1].result, 'select 日志应含结果')
  assert.ok(state.history[1].ts > 0, '日志应有时间戳')
})

test('crystal_menu: log 动作返回完整历史', async () => {
  const state = createMenuToolState()
  await executeMenuAction(state, { action: 'show' }, () => emptyCtx())
  await executeMenuAction(state, { action: 'select', index: -2 }, () => emptyCtx())
  const r = await executeMenuAction(state, { action: 'log' }, () => emptyCtx())
  assert.ok(Array.isArray(r.history), 'log 应返回数组')
  assert.ok((r.history as unknown[]).length >= 2, '历史应有 ≥2 条')
})

test('crystal_menu: select 无效字符串 id 被拦截', async () => {
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'select', option: 'nonexistent' }, () => emptyCtx())
  assert.ok(r.error, '应返回错误')
  assert.ok(String(r.error).includes("No option 'nonexistent'"), '应提示无该 id')
})

test('crystal_menu: perceive 披露结构摘要', async () => {
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'perceive' }, () => emptyCtx())
  assert.ok(r.perceive, '应披露摘要')
  assert.ok(String(r.perceive).length > 0)
})

test('crystal_menu: select 导航 next（solve 子菜单）', async () => {
  const state = createMenuToolState()
  state.currentNodeId = 'solve'
  const r = await executeMenuAction(state, { action: 'show' }, () => emptyCtx())
  assert.equal(r.node, 'solve')
  assert.ok(String(r.menu).includes('SHELXT'), '求解子菜单应含 SHELXT 选项')
  assert.ok(String(r.menu).includes('SHELXS'), '求解子菜单应含 SHELXS 选项')
})

test('crystal_menu: show 不泄露子层（main 无 refine_n）', async () => {
  const state = createMenuToolState()
  const r = await executeMenuAction(state, { action: 'show' }, () => emptyCtx())
  assert.ok(!String(r.menu).includes('refine_n'), 'main 层不应泄露 refine_n 子项')
})

test('crystal_menu: 字符串 id 直选不可见项仍被硬门禁拦截（双保险）', async () => {
  // 空目录下 solve 是 hard 但无 .ins → 在「当前可执行」不可见。
  // 即便 LLM 绕过动态编号用字符串 id 直选，checkPrereq 仍硬拦（双保险）。
  const state = createMenuToolState()
  const rId = await executeMenuAction(state, { action: 'select', option: 'solve' }, () => emptyCtx())
  assert.ok(rId.error, 'option=solve 前置未满足应返回错误')
  assert.ok(String(rId.error).includes('Prerequisite unmet'), '应提示前置未满足')
  assert.ok(String(rId.error).includes('.ins'), '应指出缺 .ins')
})

test('crystal_menu: 防死锁——prep 无前置始终可执行', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  await writeFile(join(data, 'x.ins'), 'TITL')
  await writeFile(join(data, 'x.hkl'), 'hkl')
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: data, dataDir: data, name: 'x' }
  const r = await executeMenuAction(state, { action: 'select', option: 'prep' }, () => ctx)
  assert.ok(!r.error, 'prep 不应被前置拦截')
  assert.ok(String(r.message).includes('Inputs prepared'), 'prep 应成功执行')
})

test('crystal_menu: suggest 项（collect）前置未满足时跳过+警告（suggest 可见）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: data, dataDir: data, name: 'x' }
  const r = await executeMenuAction(state, { action: 'select', option: 'collect' }, () => ctx)
  assert.ok(!r.error, 'suggest 项不应被硬拦截')
  assert.ok(r.warning, 'should 返回 skip+warning')
  assert.ok(String(r.warning).includes('suggested step'), 'warning 应表示 skip')
})

test('crystal_menu: hard 项（refine）字符串 id 直选被硬拦', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: data, dataDir: data, name: 'x' }
  const r = await executeMenuAction(state, { action: 'select', option: 'refine' }, () => ctx)
  assert.ok(r.error, 'hard 项应拦截')
  assert.ok(String(r.error).includes('Prerequisite unmet'), '应提示前置未满足')
})

test('crystal_menu: 领域分析入口（option=analysis）导航到 analysis 子菜单（docs/43）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'x.res'), 'CELL 1 10 11 12 90 90 90\nLATT 1\nEND')
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  const r = await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  assert.ok(r.node === 'analysis', 'analysis 应导航到 analysis 子菜单')
  assert.ok(!r.error, 'analysis（suggest）不应被拦截')
})

test('crystal_menu: 领域分析——structure_summary 执行了 analyzeStructure（docs/43 覆盖缺口）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  // 构造一个可解析的 .res（需含 CELL/LATT）
  await writeFile(join(data, 'x.res'), 'CELL 1 10 11 12 90 90 90\nLATT 1\nEND')
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  // 先导航到 analysis 子菜单，再选 structure_summary
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const r = await executeMenuAction(state, { action: 'select', option: 'structure_summary' }, () => ctx)
  assert.ok(!r.error, 'structure_summary 不应报错')
  assert.ok(String(r.message).includes('sg='), '应输出结构摘要（含空间群）')
})

test('crystal_menu: 领域分析——缺必填参数被拦截（格子约束）', async () => {
  const data = await mkdtemp(join(tmpdir(), 'data-'))
  const temp = await mkdtemp(join(tmpdir(), 'temp-'))
  await writeFile(join(data, 'x.res'), 'CELL 1 10 11 12 90 90 90\nLATT 1\nEND')
  const state = createMenuToolState()
  const ctx: Kctx = { tempDir: temp, dataDir: data, name: 'x' }
  // 先导航到 analysis 子菜单，再选 structure_focus（缺 atom 参数应被拦截）
  await executeMenuAction(state, { action: 'select', option: 'analysis' }, () => ctx)
  const r = await executeMenuAction(state, { action: 'select', option: 'structure_focus' }, () => ctx)
  assert.ok(r.error, '缺 atom 参数的 focus 应被拦截')
})
