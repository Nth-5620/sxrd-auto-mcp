/**
 * menu-tool.ts —— crystal_menu 工具的纯逻辑核心（可单测，不依赖 harness）。
 *
 * 方案 C 流程约束（docs/09/10）：硬门禁 + 路线引导。
 * MultiWFN 整数序号菜单范式（docs/23 引入，用户设计）：
 *   - 常规选项 = 正整数序号（按当前层可见项顺序 1..N）
 *   - 0         = 返回上级菜单（由导航栈实现，MultiWFN 真髓）
 *   - 负整数    = 重要但不常用的元操作（-1 保存产物快照, -2 结束会话）
 *
 * docs/43 重构（2026-08-28）：
 *   - **稳定字符串 id（option）成为主路径**，integer 序号降为「位置参考」——彻底消除序号
 *     随前置条件漂移（D1）：同一序号可能在不同前置下指向不同功能，导致误操作。
 *   - `show` 的「Currently executable」区同时给出 `N. option`（id + 序号），LLM 优先用 option。
 *   - `select` 优先按 option（稳定）解析，其次按 index（作兼容/参考）。
 *   - 领域分析项带 params：select 时校验必填参数（格子约束）。
 *
 * 动作：
 *   - show    展示当前层（整数序号菜单：常规项+元操作+流程路线），不泄露子层
 *   - select  按字符串 id（option，推荐）或整数序号（index，参考）选一项执行
 *   - perceive 披露结构摘要
 *   - log     查看操作历史（审计）
 */
import { buildRuncoreMenu, getVisibleOptions, checkPrereq, discloseNode, type RuncoreMenuNode, type RuncoreMenuOption } from './runcore-menu.ts'
import { collectResults } from './runcore.ts'
import type { Kctx } from './runcore.ts'

/** 一条操作日志（整数序号审计用，紧凑省存储） */
export interface MenuLogEntry {
  ts: number
  menu: string
  action: 'show' | 'select' | 'perceive' | 'log'
  index?: number
  option?: string
  result?: string
  error?: string
}

/** 菜单工具的状态（当前节点 + 导航栈 + 上次结果 + 操作日志，跨调用保持） */
export interface MenuToolState {
  currentNodeId: string
  lastResult: Record<string, unknown>
  /** 导航栈：进入子菜单时 push 父节点，0 返回时 pop */
  navStack: string[]
  /** 操作历史（新增，用户要求） */
  history: MenuLogEntry[]
  /** docs/47 项目/任务维度：当前任务（隔离作用域）。由 `executeMenuAction` 经 `run` 返回的 `__setTask` 更新。 */
  currentProjectId?: string
  currentTaskId?: string
  /** 项目工作区根目录（= 主 dataDir，默认 cwd） */
  rootDataDir?: string
}

/** 工具输入 */
export interface MenuToolArgs {
  action: 'show' | 'select' | 'perceive' | 'log'
  /** 兼容：字符串选项 id（docs/43 主路径，稳定不漂移），与 index 二选一 */
  option?: string
  /** MultiWFN 整数序号（参考）：正整数=常规项，0=返回上级，负整数=元操作 */
  index?: number
  inputs?: Record<string, string | number | boolean>
}

/** 元操作 id（负整数） */
export type MetaId = 'save' | 'exit'

const META_OPTIONS: { index: number; id: MetaId; label: string }[] = [
  { index: -1, id: 'save', label: 'Save product snapshot (copy .res/.lst/.cif to output)' },
  { index: -2, id: 'exit', label: 'End session (stop driving) ' },
]

export function createMenuToolState(): MenuToolState {
  return { currentNodeId: 'main', lastResult: {}, navStack: [], history: [] }
}

/** 把当前层可见项编号为整数序号（1..N，按可见顺序）。序号仅作位置参考，id 才是稳定标识。 */
function numberVisible(visible: RuncoreMenuOption[]): { opt: RuncoreMenuOption; index: number }[] {
  return visible.map((opt, i) => ({ opt, index: i + 1 }))
}

/** 渲染整数序号菜单文本（常规项 + 元操作 + 流程路线，MultiWFN 风格）。
 * docs/43：每项同时给出「option（稳定 id）」与序号，LLM 优先用 option。 */
async function renderIndexedMenu(node: RuncoreMenuNode, ctx: Kctx, navStack: string[], withRoute: boolean): Promise<string> {
  const visible = await getVisibleOptions(node, ctx)
  const numbered = numberVisible(visible)
  const lines: string[] = [node.title, node.disclose]
  if (withRoute) {
    lines.push('Flow route (by process step, use the "option" id below to select):')
    for (const o of node.options) {
      const step = o.flow?.step ?? '?'
      const lock = o.flow?.lock === 'hard' ? ' [hard gate]' : o.flow?.lock === 'suggest' ? ' [suggest]' : ''
      lines.push(`  ${step}. ${o.id} — ${o.label}${lock}`)
    }
  }
  lines.push('Currently executable (index is a position hint; prefer option id):')
  for (const { opt, index } of numbered) {
    lines.push(`  ${index.toString().padStart(2)}: ${opt.id}` + (opt.params ? ` [${Object.keys(opt.params).join(',')}]` : '') + ` — ${opt.label}`)
  }
  lines.push('Meta actions:')
  for (const m of META_OPTIONS) lines.push(`  ${m.index}: ${m.id} — ${m.label}`)
  if (navStack.length > 0) lines.push('  0: Back to parent menu')
  else lines.push('  0: Already at root menu (no parent)')
  return lines.join('\n')
}

/**
 * 解析 select 的选择（字符串 id 优先/主路径，整数序号兼容/参考）。
 *
 * `menu` 可选：给了就能做**跨层自动导航**——平台实测（2026-12-11）LLM 常在子菜单里直接点名父菜单项
 * （求解后调 `refine`/`analysis`、或在 solve 子菜单里点 `solve_xt` 前忘了先 `solve`），
 * 每次都要人为回退一次。既然 id 在整棵树里唯一，就自动切过去（并在消息里说明），而不是报错重试。
 */
async function resolveSelect(
  node: RuncoreMenuNode,
  ctx: Kctx,
  args: MenuToolArgs,
  menu?: Record<string, RuncoreMenuNode>,
): Promise<
  | { ok: true; kind: 'option'; opt: RuncoreMenuOption; index: number; fromNode?: string }
  | { ok: true; kind: 'return' }
  | { ok: true; kind: 'meta'; meta: { index: number; id: MetaId; label: string } }
  | { ok: false; error: string }
> {
  // 1) 字符串 id（docs/43 主路径：稳定，不随前置条件漂移）
  if (args.option) {
    const opt = node.options.find((o) => o.id === args.option)
    if (!opt) {
      // 跨层自动导航：id 在整棵树里唯一即可
      const hits = Object.values(menu ?? {}).filter((n) => n.id !== node.id).map((n) => ({ node: n, opt: n.options.find((o) => o.id === args.option) })).filter((h) => !!h.opt)
      if (hits.length === 1) {
        const target = hits[0]
        const visible = await getVisibleOptions(target.node, ctx)
        const numbered = numberVisible(visible)
        const idx = numbered.find((n) => n.opt.id === target.opt!.id)?.index ?? 0
        return { ok: true, kind: 'option', opt: target.opt!, index: idx, fromNode: target.node.id }
      }
      const all = Object.values(menu ?? {}).flatMap((n) => n.options.map((o) => o.id))
      return { ok: false, error: `No option '${args.option}' at this level; available here: ${node.options.map((o) => o.id).join(', ')}${all.length ? `; option ids exist in the whole menu: ${[...new Set(all)].join(', ')}` : ''}` }
    }
    const visible = await getVisibleOptions(node, ctx)
    const numbered = numberVisible(visible)
    const idx = numbered.find((n) => n.opt.id === opt.id)?.index ?? 0
    return { ok: true, kind: 'option', opt, index: idx }
  }
  // 2) 整数序号（兼容/参考：MultiWFN 传统路径）
  if (args.index != null) {
    const idx = args.index
    if (idx === 0) return { ok: true, kind: 'return' }
    const meta = META_OPTIONS.find((m) => m.index === idx)
    if (meta) return { ok: true, kind: 'meta', meta }
    const visible = await getVisibleOptions(node, ctx)
    const numbered = numberVisible(visible)
    const hit = numbered.find(({ index }) => index === idx)
    if (!hit) {
      return { ok: false, error: `No integer index '${idx}' at this level; available: ${numbered.map((n) => n.index).join(', ')}` }
    }
    return { ok: true, kind: 'option', opt: hit.opt, index: idx }
  }
  return { ok: false, error: `select needs option (string id, recommended) or index (integer, reference)` }
}

/** 校验领域分析/参数项：只拦截 `required` 列表里缺省的参数（格子约束，省 token 与误执行）。
 * 其余参数可选；真正语义必填仍由 run 内检（双保险）。
 * @returns null=通过；否则返回错误信息。 */
function validateRequiredParams(opt: RuncoreMenuOption, input: Record<string, string | number | boolean>): string | null {
  if (!opt.required || opt.required.length === 0) return null
  const provided = new Set(Object.keys(input))
  const missing = opt.required.filter((k) => !provided.has(k) || input[k] == null || String(input[k]).trim() === '')
  if (missing.length > 0) return `Missing required parameter(s): ${missing.join(', ')}`
  return null
}

/** 任务 ctx 解析器（注入，由 index.ts 提供；缺省/未注入时无任务隔离，行为同前）。
 *  返回 null 表示无法解析（回退到 makeKctx 的默认 ctx）。 */
export type TaskCtxResolver = (rootDataDir: string, taskId: string) => Promise<Kctx | null>

/** 合并任务 ctx 与会话基础 ctx：任务路径（temp/out/data/name）以任务为准，
 *  但 shelxDir 若任务 ctx 未携带（存储层不知道会话配置）则从基础 ctx 继承——
 *  缺了它切任务后 solve/refine 必报 "shelx not found"（真实事故 TPB_1048）。 */
export function mergeTaskCtx(base: Kctx, taskCtx: Kctx): Kctx {
  return { ...taskCtx, shelxDir: taskCtx.shelxDir ?? base.shelxDir }
}

/**
 * 执行一次菜单动作（show / select / perceive / log）。纯逻辑，无 harness 依赖。
 * @param opts.resolveTaskCtx (docs/47，可选)：项目/任务隔离的 ctx 解析器。
 *   当 state 标记了 currentTaskId/rootDataDir 时，用它把 ctx 覆盖为指向该任务目录的 Kctx
 *   （name=taskId, tempDir/outDir=taskDir），让菜单后续操作都在该任务作用域内。
 * @param opts.onTaskChanged (docs/47，可选)：任务切换回调（index.ts 用于更新它自己持有的"当前任务"）。
 * @param opts.loadLedger / saveLedger (docs/47，可选)：账本读写注入；用于 `mark_fragment`/`structure_panel`/
 *   `view_ledger` 等菜单项把标注持久化到任务目录的 annotation-ledger.json。
 */
export async function executeMenuAction(
  state: MenuToolState,
  args: MenuToolArgs,
  makeKctx: () => Kctx,
  opts: {
    resolveTaskCtx?: TaskCtxResolver
    onTaskChanged?: (projectId: string, taskId: string, rootDataDir: string) => Promise<void>
    loadLedger?: (rootDataDir: string, projectId: string, taskId: string) => Promise<unknown>
    saveLedger?: (rootDataDir: string, projectId: string, taskId: string, ledger: unknown) => Promise<void>
  } = {},
): Promise<Record<string, unknown>> {
  const menu = buildRuncoreMenu()
  const node: RuncoreMenuNode = menu[state.currentNodeId] ?? menu.main
  let ctx = makeKctx()
  // docs/47：若明确了当前任务，把 ctx 解析为指向该任务目录（name=taskId, tempDir/outDir=taskDir）。
  if (state.currentTaskId && state.rootDataDir && opts.resolveTaskCtx) {
    const taskCtx = await opts.resolveTaskCtx(state.rootDataDir, state.currentTaskId)
    if (taskCtx) ctx = mergeTaskCtx(ctx, taskCtx)
  }

  // 记录日志（ts/menu/index/action，紧凑）
  const log = (e: Partial<MenuLogEntry>) => {
    state.history.push({ ts: Date.now(), menu: state.currentNodeId, action: args.action, ...e })
  }

  if (args.action === 'show') {
    // docs/49 §5.2：show 不再携带粘性 lastResult——旧状态污染新视角（solve 子菜单的 show
    // 曾混着上一动作的 success:false）。历史可经 action=log 查看。
    const text = await renderIndexedMenu(node, ctx, state.navStack, true)
    const numbered = numberVisible(await getVisibleOptions(node, ctx))
    log({ index: undefined })
    return { node: state.currentNodeId, menu: text, visibleOptions: numbered.map((n) => ({ option: n.opt.id, index: n.index })) }
  }

  if (args.action === 'perceive') {
    log({})
    return { node: state.currentNodeId, perceive: node.disclose }
  }

  if (args.action === 'log') {
    log({})
    return { node: state.currentNodeId, history: state.history, count: state.history.length }
  }

  if (args.action === 'select') {
    const sel = await resolveSelect(node, ctx, args, menu)
    // resolveSelect 失败（越界序号/无效 id/缺参）→ 提前返回，避免误走 opt 分支
    if (!sel.ok) {
      log({ error: sel.error })
      return { error: sel.error }
    }
    // 跨层自动导航：目标项不在当前节点，但 id 在树里唯一 → 切到那个节点（导航栈记下回去的路）
    let autoNavNote = ''
    let activeNode = node
    if (sel.kind === 'option' && sel.fromNode && sel.fromNode !== state.currentNodeId && menu[sel.fromNode]) {
      state.navStack.push(state.currentNodeId)
      state.currentNodeId = sel.fromNode
      activeNode = menu[sel.fromNode]
      autoNavNote = `(auto-navigated to '${sel.fromNode}' because '${sel.opt.id}' lives there) `
    }
    // 0 返回上级（导航栈 pop）
    if (sel.kind === 'return') {
      const parent = state.navStack.pop()
      if (parent && menu[parent]) state.currentNodeId = parent
      log({ index: 0, result: `Back to parent: ${state.currentNodeId}` })
      return { node: state.currentNodeId, menu: await renderIndexedMenu(menu[state.currentNodeId] ?? node, ctx, state.navStack, true), message: `Returned to parent: ${state.currentNodeId}` }
    }
    // 负整数元操作
    if (sel.kind === 'meta') {
      if (sel.meta.id === 'save') {
        const r = await collectResults(ctx)
        const msg = r.products.length ? `Products saved: ${r.products.map((p) => p.split(/[\\/]/).pop()).join(', ')}` : 'No products to save (not solved/refined yet)'
        state.lastResult = { message: msg, products: r.products }
        log({ index: sel.meta.index, option: sel.meta.id, result: msg })
        return { node: state.currentNodeId, result: { products: r.products }, message: msg }
      }
      if (sel.meta.id === 'exit') {
        log({ index: sel.meta.index, option: sel.meta.id, result: 'Session ended' })
        return { node: state.currentNodeId, result: { exit: true }, message: 'Session ended (no further actions).' }
      }
    }
    // 常规选项（硬门禁）
    const { opt } = sel
    const pre = await checkPrereq(opt, ctx)
    if (pre.blocked) {
      log({ index: sel.index, option: opt.id, error: pre.warning })
      return { error: pre.warning ?? 'Prerequisite unmet' }
    }
    const input = args.inputs ?? {}
    // 参数校验（格子约束：必填参数缺失拦截）
    const vErr = validateRequiredParams(opt, input)
    if (vErr) {
      log({ index: sel.index, option: opt.id, error: vErr })
      return { error: vErr }
    }
    let runRes: Awaited<ReturnType<typeof opt.run>>
    try {
      runRes = await opt.run(ctx, input)
    } catch (e) {
      const msg = `Execution failed: ${(e as Error).message}`
      state.lastResult = { message: msg, success: false }
      log({ index: sel.index, option: opt.id, error: msg })
      return { node: state.currentNodeId, error: msg }
    }
    const { message, verdict, ...rest } = runRes as RunResult & { message: string; verdict?: Record<string, unknown>; [k: string]: unknown }
    // 领域分析项可能显式返回 `error` 字段（domainError）表示「该操作失败但未抛出」，
    // 提升为顶层 error，让 LLM 识别为失败而非成功结果（docs/43 可操作错误）。其余字段进 lastResult。
    const runErr = (rest as Record<string, unknown>).error as unknown
    if (typeof runErr === 'string' && runErr.length > 0) {
      state.lastResult = { message, success: false, ...rest }
      log({ index: sel.index, option: opt.id, error: runErr })
      return { node: state.currentNodeId, result: { ...rest }, error: runErr, message }
    }
    // docs/47：某些项目/任务管理项在 run 里返回 `__setTask` 指示切换当前任务作用域。
    // 更新 state 的任务维度，回调 onTaskChanged（index.ts 据此刷新它持有的"当前任务 Kctx"），
    // 并把 `__setTask` 从结果里剔除，不污染给 LLM 的结果。
    const setTask = (rest as Record<string, unknown>).__setTask as { projectId: string; taskId: string; rootDataDir: string } | undefined
    let data = rest
    if (setTask) {
      state.currentProjectId = setTask.projectId
      state.currentTaskId = setTask.taskId
      state.rootDataDir = setTask.rootDataDir
      if (opts.onTaskChanged) await opts.onTaskChanged(setTask.projectId, setTask.taskId, setTask.rootDataDir)
      const { __setTask: _drop, ...restNoTask } = rest as Record<string, unknown> & { __setTask?: unknown }
      data = restNoTask
    }
    // lastResult 仅作内部粘性记录（log/审计）；show/perceive 不再回传它（docs/49 §5.2）。
    state.lastResult = { message, ...data }
    // 导航：带 next 则 push 当前节点进栈并深入子层。
    // `__stay`（如 refine_n 的 inputs.stay=true）：迭代型操作留在当前节点——A/B 对照/迭代
    // 重建免掉「0 回上级 → 重进子菜单」的多余跳转（真实事故 TPB_1048 导航摩擦 #3）。
    const stay = (rest as Record<string, unknown>).__stay === true
    if (stay) {
      const { __stay: _drop, ...restNoStay } = rest as Record<string, unknown> & { __stay?: unknown }
      data = restNoStay
    }
    if (opt.next && menu[opt.next] && !stay) {
      // 若已处于目标子层则压当前节点（避免 0 返回时越界）
      if (state.currentNodeId !== opt.next) state.navStack.push(state.currentNodeId)
      state.currentNodeId = opt.next
    }
    log({ index: sel.index, option: opt.id, result: message })
    // docs/49 §6.1/§6.5 输出分层：
    //   message  = 单通道短摘要（一次，不再在 result.message/messages 里复制多份）；
    //   result   = data 通道（测量值/坐标/表格/结构化对象）；
    //   verdict  = 程序观点独立通道（规则分类/启发式标注，各项带 rule+threshold provenance），
    //              LLM 可整体忽略；不与 data 混排。
    const out: Record<string, unknown> = { node: state.currentNodeId, option: opt.id, index: sel.index, message: (autoNavNote ? autoNavNote + message : message), result: data }
    if (verdict != null) out.verdict = verdict
    if (pre.warning) out.warning = (autoNavNote ? autoNavNote + pre.warning : pre.warning)
    return out
  }

  return { error: `Unknown action '${String(args.action)}'` }
}

/** 兼容导出：旧的 discloseNode（机制层）仍可使用 */
export { discloseNode }
