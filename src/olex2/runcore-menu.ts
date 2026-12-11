/**
 * runcore-menu.ts —— OLEX2 成熟机制（runcore）包装成「披露式层级菜单」。
 *
 * 你要的形态：把 OLEX2 精修/求解机制迁移到插件，并改造成「可命令行驱动、
 * 适合 AI 操作的披露式层级菜单」。每个菜单项 = 一个可执行的机制操作（对应
 * RunPrg 的某一步），LLM 逐层「读当前可用项 → 选 → 执行」，而非自由拼命令。
 *
 * 披露式 = 每层只暴露当前阶段可用的子项 + 当前结构摘要（R1/wR2/GooF 等），
 * 不一次性展示全部状态空间，token 线性可控、文件可读、决策有边界。
 *
 * docs/43 重构（2026-08-28）：
 *   - **稳定字符串 id（option）作为主路径**，integer 序号降为参考——消除序号漂移。
 *   - `main.solve`/`refine` 改为「仅导航」；执行动作只放在子菜单项——消除重复求解（D2）。
 *   - `solve_xt` 真正跑 SHELXT（`solve({program:'shelxt'})`），新增 `solve_xs` ——修正名实不符（D3）。
 *   - `refine_n.next→report` 可达，`report` 填充结构摘要——消除死导航/死胡同（D4/D5）。
 *   - 新增 `analysis` 领域能力子菜单，把插件全部领域能力（解析/几何/无序/模板/取代基/
 *     指令决策/数据校验/对称展开）暴露给 LLM ——消除功能覆盖缺口。
 */

import type { Kctx, RunResult, RefineOptions } from './runcore.ts'
import { refine, solve, prepareWorkspace, collectResults } from './runcore.ts'
import { squeezeBasic } from './squeeze-pipeline.ts'
import { checkCifStructure } from './checkcif.ts'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { analyzeStructure, structureFocus, structureExtend, structureQuery } from './structure.ts'
import { parseIns, type InsModel } from './ins.ts'
import { applyDecisions, validateDecisions, type Decision, type RestraintType } from './insgen.ts'
import { addIns, delIns, listIns } from './insEditor.ts'
import { parseHkl, hklHealthCheck } from '../adapter/hkl.ts'
import { deriveSpaceGroupFromRes, expandSymmetry, loadSpaceGroups, findSpaceGroup } from './symm.ts'
import { buildIns, lintIns, parseFormula } from './ins-builder.ts'
import { writeFile } from 'node:fs/promises'
import { classifyCoordination } from './shape-classify.ts'
import { identifySubstituents } from './substituent.ts'
import { mergeDisorderSites } from './sym-environment.ts'
import { matchChemicalTemplate } from './template-library.ts'
import { structurePanel } from './structure.ts'
import { structureOverview, renderOverview, identifySpaceGroup } from './periodicity.ts'
import { generateRestraints } from './restraints.ts'
import { METAL_CLUSTER_TEMPLATES } from './template-library.ts'
import { isElement } from './elements.ts'
import { renderPanel, createEmptyLedger, finalizeCoverage, upsertEntry, type AnnotationEntry, type Status } from './annotation.ts'
import { loadIndex, saveIndex, loadLedger, saveLedger, writeNotes, loadNotes, appendOpLog, ctxFor, indexFile } from './projectStore.ts'
import { findOrCreateProject, findOrCreateTask, listProjects, listTasks, getPastNotes, taskDir } from './project.ts'

export interface RuncoreMenuNode {
  id: string
  title: string
  /** 披露给 LLM 的当前结构摘要（层可见上下文） */
  disclose: string
  /** 当前层可选项（每项 = 一个机制操作） */
  options: RuncoreMenuOption[]
}

/** 前置谓词结果 */
export interface PrereqResult {
  ok: boolean
  /** 不满足时的原因（给 LLM 看的可操作提示，如「精修前需先 solve（.res 未就位）」） */
  reason?: string
}

export interface RuncoreMenuOption {
  id: string
  label: string
  /** 参数 schema（LLM 填参受约束）。值为类型标记（'string'|'number'|'boolean'）。 */
  params?: Record<string, 'string' | 'number' | 'boolean'>
  /** 必填参数名列表（格子约束：select 时若缺则拦截，省 token 与误执行）。其余参数可选。 */
  required?: string[]
  /** 执行后的操作 + 返回信息。返回可为任意富结构化结果（领域分析常带上整份语义对象）。 */
  run: (ctx: Kctx, input: Record<string, string | number | boolean>) => Promise<RunResult & { message: string; [k: string]: unknown }>
  /** 执行后到达的子菜单 id（披露更深一层）；无则返回 parent */
  next?: string
  /** 前置条件（方案C：关键前置用文件证据判断，未满足则不可见/不可选） */
  requires?: (ctx: Kctx) => Promise<PrereqResult>
  /** 流程路线标注（用于披露「下一步/锁定」，软引导：lock=关键前置硬锁，suggest=建议顺序） */
  flow?: { step: number; lock: 'hard' | 'suggest' }
}

/** 披露当前结构指标。空间群给 HM 名（识别失败回退 LATT 编码原文）；原子数为 parseIns
 * 口径的非 Q 原子数（docs/49 §3.4：单一口径，不再与 analyzeStructure 打架）。 */
function discloseMetrics(res?: RunResult): string {
  if (!res) return 'Not executed yet. Load structure (.ins/.hkl).'
  const m = res.metrics
  const sg = res.spaceGroupHM ?? res.spaceGroup ?? '?'
  const atoms = res.atomCount != null ? `${res.atomCount} atoms` : '? atoms'
  const q = res.qpeakCount != null ? ` + ${res.qpeakCount} Q peaks` : ''
  return `R1=${m.r1 ?? 'n/a'}  wR2=${m.wR2 ?? 'n/a'}  GooF=${m.goof ?? 'n/a'}  (${atoms}${q}, sg=${sg})`
}

/** 溶剂遮蔽分析（完整 SQUEEZE）：读 .res 模型 + 空间群 → mask → electron count（权威Fc） → 报告 */
async function squeezeAnalysis(ctx: Kctx): Promise<{ message: string; metrics: Record<string, unknown> }> {
  const r = await squeezeBasic(ctx, { gridding: 48 })
  if (!r.ok) return { message: r.message, metrics: {} }
  return { message: r.message, metrics: r.metrics }
}

/** 在线 CheckCIF 分析（IUCr，无 platon/cctbx 依赖）：生成/找 .cif → 上传 → 告警摘要 */
async function checkcifAnalysis(ctx: Kctx): Promise<{ message: string; metrics: Record<string, unknown> }> {
  const r = await checkCifStructure(ctx)
  if (!r.ok) return { message: `CheckCIF failed: ${r.error ?? 'unknown'}`, metrics: {} }
  const s = r.summary
  const msg = `CheckCIF: A=${s.A} B=${s.B} C=${s.C} G=${s.G} (${s.total} alerts)`
  const top = r.alerts.filter((a) => a.level === 'A' || a.level === 'B').map((a) => `${a.code}:${a.level}`).join(', ')
  return { message: top ? msg + `; must-fix: ${top}` : msg, metrics: { checkcif: s } }
}

/** 检查某文件是否存在于 dataDir（前置文件证据） */
async function fileExists(dir: string | undefined, name: string, ext: string): Promise<boolean> {
  if (!dir) return false
  try { await readFile(join(dir, name + ext)); return true } catch { return false }
}

/**
 * 扫描"已有的化学信息来源"——用于**接续中断的项目**时不必再问用户一遍。
 *
 * 判定分级（可靠性从高到低）：
 *   strong  CIF 的 `_chemical_formula_sum`，或已收敛的 .res（有 WGHT/R1 痕迹）里的 SFAC
 *   medium  带模型原子的 .ins 里的 SFAC（仪器模板可能带错元素：真实事故里自动 .ins 写了 Cd/Cl）
 *
 * 只返回"存在某个可信来源"，不判断它一定对。formula 由调用方给出，两者不一致时给 warning
 * 而不是拒绝——接续项目时用户可能就是想改元素归属。
 */
async function detectExistingChemistry(ctx: Kctx): Promise<{
  file: string; source: string; elements: string[]; strength: 'strong' | 'medium'; note?: string
} | null> {
  const dirs = [...new Set([ctx.dataDir, ctx.tempDir, ctx.outDir].filter(Boolean) as string[])]
  const tryRead = async (p: string) => { try { return await readFile(p, 'utf-8') } catch { return null } }

  for (const dir of dirs) {
    // 1) CIF：_chemical_formula_sum 最权威（checkCIF 用过的化学式）
    let entries: string[] = []
    try { entries = await readdir(dir) } catch { /* 目录不可读 */ }
    for (const f of entries.filter((x) => /\.cif$/i.test(x))) {
      const txt = await tryRead(join(dir, f))
      if (!txt) continue
      const m = /_chemical_formula_sum\s+['"]?([A-Za-z0-9 .]+)['"]?/i.exec(txt)
      if (!m) continue
      let els: string[] = []
      try { els = parseFormula(m[1].replace(/\s+/g, '')).map(([el]) => el) } catch { continue }
      if (els.length) return { file: join(dir, f), source: 'CIF _chemical_formula_sum', elements: els, strength: 'strong' }
    }
  }
  // 2) .res（精修结果）；3) .ins（输入）。两者都从 SFAC 取元素表。
  for (const [ext, strength, source] of [['.res', 'strong', 'existing refined model (SFAC)'], ['.ins', 'medium', 'existing .ins input (SFAC)']] as const) {
    for (const dir of dirs) {
      const p = join(dir, ctx.name + ext)
      const txt = await tryRead(p)
      if (!txt) continue
      const sfac = /^SFAC\s+(.+)$/im.exec(txt)?.[1]?.trim().split(/\s+/).filter((e) => /^[A-Z][a-z]?$/i.test(e)) ?? []
      if (!sfac.length) continue
      const hasAtoms = txt.split(/\r?\n/).some((l) => /^[A-Z]{1,2}[A-Za-z0-9]*\s+\d+\s+-?\d+\.\d+/.test(l.trim()))
      if (!hasAtoms) continue
      return {
        file: p, source, elements: sfac, strength,
        note: strength === 'medium' ? '仪器自动生成的 .ins 可能带错元素（见过 Cd/Cl 混进 Mn/Co 氰化物）——若与预期不符请显式给 formula' : undefined,
      }
    }
  }
  return null
}

/** UNIT 一致性检查（真实事故 p-misc-ed-factors-unit-nav #2）：UNIT 是"每全胞"计数且
 *  SHELXL 不校验它与模型一致——错 UNIT 会被 structure_overview 的每胞成分原样继承。
 *  返回事实性警告列表（空数组 = 无可陈述的不一致）。 */
function unitConsistencyWarnings(txt: string): string[] {
  const out: string[] = []
  let model: InsModel
  try { model = parseIns(txt).model } catch { return out }
  const unit = (model.instructions['UNIT'] ?? []).map((v) => Math.round(parseFloat(v))).filter((v) => Number.isFinite(v))
  const sfac = model.instructions['SFAC'] ?? []
  // 仅符号形 SFAC（元素序列）能把 UNIT 计数映射到元素；系数形（每元素 9 个数字）跳过
  const els: string[] = []
  const canonical = (t: string) => (t[0].toUpperCase() + t.slice(1).toLowerCase())
  for (let i = 0; i < sfac.length; i++) {
    if (isElement(canonical(sfac[i]))) {
      els.push(canonical(sfac[i]))
      while (i + 1 < sfac.length && /^[-+0-9.eE]+$/.test(sfac[i + 1])) i++
    }
  }
  if (!els.length || els.length !== unit.length) return out
  const asu: Record<string, number> = {}
  for (const a of model.atoms) if (!a.isQpeak) asu[a.element] = (asu[a.element] ?? 0) + 1
  for (let i = 0; i < els.length; i++) {
    const el = els[i]
    if (unit[i] < (asu[el] ?? 0)) {
      out.push(`UNIT count for ${el} is ${unit[i]} but the model lists ${asu[el] ?? 0} ${el} atom(s) in the asymmetric unit — UNIT is the FULL-cell count (SHELXL does not validate it); fix via ins_edit {op:"add", name:"UNIT", args:"<counts>"}`)
    }
  }
  if (out.length === 0) {
    const sg = deriveSpaceGroupFromRes(txt)
    const order = sg ? sg.symops.length * sg.CENTERING.length : 1
    const unitTotal = unit.reduce((s, v) => s + v, 0)
    const asuTotal = Object.values(asu).reduce((s, v) => s + v, 0)
    if (order > 1 && unitTotal === asuTotal) {
      out.push(`UNIT total (${unitTotal}) equals the asymmetric-unit atom count while the space group has ${order} symmetry operations — UNIT is the per-FULL-CELL count: atoms on special positions are NOT multiplied by the symmetry order, general-position atoms ARE. Cross-check UNIT before quoting formulas`)
    }
  }
  return out
}

/** 文件证据前置谓词工厂：检查指定产物是否已存在 */
function requiresFile(kind: 'ins' | 'hkl' | 'res' | 'lst'): (ctx: Kctx) => Promise<PrereqResult> {
  return async (ctx: Kctx) => {
    const ext = kind === 'ins' ? '.ins' : kind === 'hkl' ? '.hkl' : kind === 'res' ? '.res' : '.lst'
    // 先查 temp（SHELX 工作区），再查 dataDir
    if (await fileExists(ctx.tempDir, ctx.name, ext) || await fileExists(ctx.dataDir, ctx.name, ext)) {
      return { ok: true }
    }
    const need: Record<string, string> = { ins: '.ins', hkl: '.hkl', res: '.res (needs solve first)', lst: '.lst (needs refine first)' }
    return { ok: false, reason: `Missing ${need[kind]}: ${ctx.name}${ext} not ready` }
  }
}

/** 精修输入前置（放宽版，真实事故 p-refinen-input-clobbering 顺带项）：.res 存在 **或**
 *  .ins 已含非 Q 模型原子均可——一份带原子的 .ins 本身就是合法 SHELXL 输入，从已有
 *  .ins 续跑不该被迫先手工 `cp .ins .res` 种子。 */
function requiresRefineInput(): (ctx: Kctx) => Promise<PrereqResult> {
  const hasRes = async (ctx: Kctx) =>
    (await fileExists(ctx.tempDir, ctx.name, '.res')) || (await fileExists(ctx.dataDir, ctx.name, '.res'))
  const insHasAtoms = async (dir: string | undefined, name: string): Promise<boolean> => {
    if (!dir) return false
    try {
      const txt = await readFile(join(dir, name + '.ins'), 'utf-8')
      return parseIns(txt).model.atoms.some((a) => !a.isQpeak)
    } catch { return false }
  }
  return async (ctx: Kctx) => {
    if (await hasRes(ctx)) return { ok: true }
    if ((await insHasAtoms(ctx.tempDir, ctx.name)) || (await insHasAtoms(ctx.dataDir, ctx.name))) {
      return { ok: true }
    }
    return { ok: false, reason: `Missing refinement input: neither ${ctx.name}.res (solve first) nor a ${ctx.name}.ins with model atoms (prepare/extend first)` }
  }
}

// ---------- 领域能力 helper（docs/43：把插件全部领域能力暴露给菜单） ----------

/** 读取模型文本（.res 优先 temp→dataDir，回退 .ins），供结构解析/焦点/延拓等。 */
async function readModelText(ctx: Kctx): Promise<string | null> {
  const dirs = [ctx.tempDir, ctx.outDir, ctx.dataDir]
  const tries: string[] = []
  for (const d of dirs) if (d) tries.push(join(d, ctx.name + '.res'))
  for (const d of dirs) if (d) tries.push(join(d, ctx.name + '.ins'))
  for (const p of tries) { try { return await readFile(p, 'utf-8') } catch { /* next */ } }
  return null
}

/** 读取 .hkl 文本 */
async function readHklText(ctx: Kctx): Promise<string | null> {
  const dirs = [ctx.tempDir, ctx.outDir, ctx.dataDir]
  for (const d of dirs) if (d) {
    for (const e of ['.hkl', '.hklf', '.shex']) {
      try { return await readFile(join(d, ctx.name + e), 'utf-8') } catch { /* next */ }
    }
  }
  return null
}

/** 领域分析失败时的统一错误形状（返回 success=false + error 可操作消息，不抛出）。
 * `error` 字段让 menu-tool 把它提升为顶层 error，LLM 识别为「该操作失败」而非成功结果。 */
function domainError(message: string): RunResult & { message: string; error: string; [k: string]: unknown } {
  return { success: false, metrics: {}, products: [], messages: [message], message, error: message }
}

/** 读取 InsModel（解析 .res/.ins），解析失败返回 null */
async function readModel(ctx: Kctx): Promise<InsModel | null> {
  const txt = await readModelText(ctx)
  if (!txt) return null
  try { return parseIns(txt).model } catch { return null }
}

/** docs/47：项目/任务管理菜单项（隔离 + 索引 + 经验笔记）。 */
function buildProjectOptions(): RuncoreMenuOption[] {
  const rootOf = (ctx: Kctx) => ctx.rootDataDir ?? ctx.dataDir
  return [
    // ① 新建项目 + 默认任务（任务级目录隔离开始）
    {
      id: 'project_new', label: 'New project/task (isolate logs, ledger, notes, products under .crystal/projects/<project>/<task>/)',
      params: { crystalName: 'string', baseName: 'string', dataDir: 'string' }, required: ['crystalName'], flow: { step: 0, lock: 'suggest' },
      run: async (ctx, i) => {
        const root = rootOf(ctx)
        const crystalName = String(i.crystalName ?? '')
        if (!crystalName) return domainError("project_new requires 'crystalName' (e.g. crystalName=\"HNO3_auto\")")
        const baseName = String(i.baseName ?? crystalName)
        const dataDir = String(i.dataDir ?? ctx.dataDir)
        const index = await loadIndex(root)
        const { project } = findOrCreateProject(index, crystalName)
        const { task, created } = findOrCreateTask(index, project.id, baseName, { dataDir })
        await saveIndex(root, index)
        await appendOpLog(root, project.id, task.id, { type: 'project_new', crystalName, taskId: task.id, dataDir, createdAt: task.createdAt })
        const msg = `Project '${project.name}' (${project.id}) + task '${task.id}' ${created ? 'created' : 'reused'}; task dir: ${taskDir(root, project.id, task.id)}`
        return { success: true, metrics: { projectId: project.id, taskId: task.id, created }, products: [], messages: [msg], message: msg, project: project.name, task: task.id, __setTask: { projectId: project.id, taskId: task.id, rootDataDir: root } }
      },
    },
    // ② 列出项目 + 任务（回看索引 → status / lastResult / keyInfo）
    {
      id: 'project_list', label: 'List projects and tasks (index: status / lastResult / keyInfo)',
      params: { crystal: 'string' }, flow: { step: 1, lock: 'suggest' },
      run: async (ctx, i) => {
        const root = rootOf(ctx)
        const index = await loadIndex(root)
        const filterCrystal = i.crystal ? String(i.crystal) : undefined
        const projects = listProjects(index).filter((p) => !filterCrystal || p.name.toLowerCase().includes(filterCrystal.toLowerCase()))
        if (!projects.length) return { success: true, metrics: { projects: 0 }, products: [], messages: ['No projects yet — run project_new.'], message: 'No projects yet — run project_new.' }
        const lines: string[] = []
        for (const p of projects) {
          const tasks = listTasks(index, p.id)
          lines.push(`Project ${p.name} (${p.id})${p.crystal ? ` — ${p.crystal}` : ''}: ${tasks.length} task(s)`)
          for (const t of tasks) {
            const r = t.lastResult
            const rStr = r ? `R1=${r.r1 ?? 'n/a'}, wR2=${r.wR2 ?? 'n/a'}, GooF=${r.goof ?? 'n/a'}, ${r.atomCount ?? '?'} atoms, ${r.spaceGroup ?? '?'}sg` : 'no result yet'
            lines.push(`  · ${t.id} [${t.status}] ${t.notesFile ? '· notes' : ''} — ${rStr}`)
            const ki = Object.entries(t.keyInfo).map(([k, v]) => `${k}=${v}`).join(', ')
            if (ki) lines.push(`      keyInfo: ${ki}`)
          }
        }
        const msg = lines.join('\n')
        return { success: true, metrics: { projects: projects.length, tasks: projects.reduce((n, p) => n + listTasks(index, p.id).length, 0) }, products: [], messages: [msg], message: msg }
      },
    },
    // ③ 切换当前任务（隔离作用域）
    {
      id: 'task_switch', label: 'Switch current task (set ctx name/tempDir/outDir to that task dir)',
      params: { taskId: 'string' }, required: ['taskId'], flow: { step: 2, lock: 'suggest' },
      run: async (ctx, i) => {
        const root = rootOf(ctx)
        const taskId = String(i.taskId ?? '')
        if (!taskId) return domainError("task_switch requires 'taskId'")
        const index = await loadIndex(root)
        const task = index.tasks.find((t) => t.id === taskId)
        if (!task) return domainError(`task '${taskId}' not found — run project_list to see available tasks`)
        await appendOpLog(root, task.projectId, task.id, { type: 'task_switch', taskId })
        const msg = `Switched to task '${task.id}' (project '${task.projectId}'); dir ${taskDir(root, task.projectId, task.id)}`
        return { success: true, metrics: { projectId: task.projectId, taskId: task.id }, products: [], messages: [msg], message: msg, __setTask: { projectId: task.projectId, taskId: task.id, rootDataDir: root } }
      },
    },
    // ④ 经验笔记（读/写 notes.md）
    {
      id: 'task_notes', label: 'Experience notes (write/read notes.md; auto-render summary + result + pitfalls)',
      params: { taskId: 'string', body: 'string', crystal: 'string' }, flow: { step: 3, lock: 'suggest' },
      run: async (ctx, i) => {
        const root = rootOf(ctx)
        const index = await loadIndex(root)
        const taskId = String(i.taskId ?? ctx.taskId ?? '')
        if (!taskId) return domainError("task_notes requires 'taskId' (or switch to a task first)")
        const task = index.tasks.find((t) => t.id === taskId)
        if (!task) return domainError(`task '${taskId}' not found`)
        // 写：若提供了 body 则写笔记
        if (i.body) {
          const body = String(i.body)
          await writeNotes(root, task.projectId, task.id, body)
          task.notes = body
          await saveIndex(root, index)
          const msg = `Notes saved for task '${task.id}' (${taskDir(root, task.projectId, task.id)}/notes.md)`
          return { success: true, metrics: {}, products: [], messages: [msg], message: msg }
        }
        // 读：回看过去经验（按 crypto/status 无需）
        const notes = await loadNotes(root, task.projectId, task.id)
        const msg = notes ? notes : `(no notes for task '${task.id}' — write with body=...)`
        return { success: true, metrics: { taskId: task.id }, products: [], messages: [msg], message: msg }
      },
    },
    // ⑤ 检索过去经验笔记（跨任务：按晶体名/状态/关键信息过滤）
    {
      id: 'past_notes', label: 'Retrieve past experience notes (filter by crystal / status / keyInfo)',
      params: { crystal: 'string', status: 'string', keyInfo: 'string' }, flow: { step: 4, lock: 'suggest' },
      run: async (ctx, i) => {
        const root = rootOf(ctx)
        const index = await loadIndex(root)
        const filter = { crystal: i.crystal ? String(i.crystal) : undefined, status: i.status ? (String(i.status) as never) : undefined, keyInfo: undefined }
        const past = getPastNotes(index, filter)
        if (!past.length) return { success: true, metrics: { hits: 0 }, products: [], messages: ['No matching past notes.'], message: 'No matching past notes.' }
        const lines: string[] = []
        for (const t of past) {
          const projName = index.projects.find((p) => p.id === t.projectId)?.name ?? t.projectId
          lines.push(`## ${projName} / ${t.id} [${t.status}]`)
          if (t.lastResult) lines.push(`Result: R1=${t.lastResult.r1 ?? 'n/a'}, wR2=${t.lastResult.wR2 ?? 'n/a'}, GooF=${t.lastResult.goof ?? 'n/a'}, ${t.lastResult.atomCount ?? '?'} atoms, ${t.lastResult.spaceGroup ?? '?'}sg`)
          lines.push(t.notes ?? '(no note body)')
          lines.push('')
        }
        const msg = lines.join('\n')
        return { success: true, metrics: { hits: past.length }, products: [], messages: [msg], message: msg }
      },
    },
    // ⑥ 完工：写经验笔记 + 记录结果快照（自动生成摘要）
    {
      id: 'task_finish', label: 'Finish task: record result snapshot + auto-notes.md (summary + R1/wR2/GooF + pitfalls)',
      params: { notes: 'string', status: 'string' }, flow: { step: 5, lock: 'suggest' },
      run: async (ctx, i) => {
        const root = rootOf(ctx)
        const taskId = ctx.taskId
        if (!taskId) return domainError('No current task — run project_new or task_switch first')
        const index = await loadIndex(root)
        const task = index.tasks.find((t) => t.id === taskId)
        if (!task) return domainError(`task '${taskId}' not found`)
        // 结果快照（从任务产物读 .lst/.res；此处简化为读取 lastResult/collectResults 指标）
        const r = (i.notes ? String(i.notes) : null)
        task.status = (i.status === 'failed' || i.status === 'abandoned' || i.status === 'converged') ? (i.status as never) : 'converged'
        const autoNotes = [
          `# Task ${task.id} (project ${task.projectId})`,
          `- Status: ${task.status}`,
          `- Crystal: ${index.projects.find((p) => p.id === task.projectId)?.name ?? task.projectId}`,
          `- Result: ${task.lastResult ? `R1=${task.lastResult.r1 ?? 'n/a'}, wR2=${task.lastResult.wR2 ?? 'n/a'}, GooF=${task.lastResult.goof ?? 'n/a'}, ${task.lastResult.atomCount ?? '?'} atoms, ${task.lastResult.spaceGroup ?? '?'}sg` : 'n/a'}`,
          `- Key info: ${Object.entries(task.keyInfo).map(([k, v]) => `${k}=${v}`).join(', ') || 'n/a'}`,
          `\n${r ? r : ''}`,
        ].filter((l) => l !== null).join('\n')
        const finalNotes = autoNotes
        await writeNotes(root, task.projectId, task.id, finalNotes)
        task.notes = finalNotes
        await saveIndex(root, index)
        await appendOpLog(root, task.projectId, task.id, { type: 'task_finish', status: task.status })
        const msg = `Task '${task.id}' finished: status=${task.status}; notes.md created (${taskDir(root, task.projectId, task.id)}/notes.md)`
        return { success: true, metrics: { status: task.status }, products: [], messages: [msg], message: msg }
      },
    },
  ]
}

/** 构建领域分析菜单项（每个 = 一个高价值领域能力）。 */
function buildAnalysisOptions(): RuncoreMenuOption[] {
  return [
    // ── 周期性全局数据块（docs/49 §6.3，P0）：HM 空间群 + 对称操作 + 晶胞角度/晶系 +
    //    不对称单元显式标注 + 每胞成分 + 可选 Z/Z′。补"周期性概念系统性缺失"缺口。
    {
      id: 'structure_overview', label: 'Periodicity overview (HM space group, symmetry operations, unit-cell content, asymmetric unit)',
      params: { formula: 'string' }, flow: { step: 9, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const txt = await readModelText(ctx)
        if (!txt) return domainError('No .res/.ins found (need to prepare/solve first)')
        try {
          const o = structureOverview(txt, { formula: i.formula ? String(i.formula) : undefined })
          const text = renderOverview(o)
          // UNIT 一致性（SHELXL 不校验 UNIT；错值会被每胞成分原样继承）
          const unitWarns = unitConsistencyWarnings(txt)
          const message = unitWarns.length ? `${text}\nWARNING: ${unitWarns.join('\nWARNING: ')}` : text
          return { success: true, metrics: { atoms: o.asymmetricUnit.atomCount }, products: [], message, overview: o, ...(unitWarns.length ? { warnings: unitWarns } : {}) }
        } catch (e) { return domainError(`structure_overview failed: ${(e as Error).message}`) }
      },
    },
    // ── 分子四级语义化解析（analyzeStructure，docs/28）：Atom→Bond→Fragment→Complex，
    //    内含几何置信（CSoM/CShM/Cremer-Pople）+ 羧基 + 取代基 + 无序归并 + 簇模板匹配 + 键异常。
    //    docs/49 §6.5：message 为单通道短摘要，完整文本在 result.semantics.summary（不再复制 3 份）。
    {
      id: 'structure_summary', label: 'Analyze whole structure (Atom→Bond→Fragment→Complex + geometric confidence)',
      params: {}, flow: { step: 10, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx) => {
        const txt = await readModelText(ctx)
        if (!txt) return domainError('No .res/.ins found to analyze (need to prepare/solve first)')
        try {
          const sem = analyzeStructure(txt)
          const ov = sem.overview
          const sg = ov.spaceGroup ? `${ov.spaceGroup.name} (#${ov.spaceGroup.number})` : ov.spaceGroupFallback
          const msg = `Structure summary: sg=${sg}, cell a=${sem.cell.a.toFixed(2)} b=${sem.cell.b.toFixed(2)} c=${sem.cell.c.toFixed(2)} Å; asymmetric unit: ${sem.atoms.filter((a) => !a.isQpeak).length} atoms (${sem.atoms.filter((a) => a.isQpeak).length} Q peaks), ${sem.bonds.length} bonds; ${sem.fragments.length} fragment candidates, ${sem.complexes.length} metal group(s)`
          return { success: true, metrics: { atoms: sem.atoms.length, bonds: sem.bonds.length, fragments: sem.fragments.length, complexes: sem.complexes.length }, products: [], message: msg, overview: ov, semantics: sem }
        } catch (e) { return domainError(`analyzeStructure failed: ${(e as Error).message}`) }
      },
    },
    // ── 按需查询明细（structureQuery，docs/28 §4.2）：atoms/bonds/fragments/complexes/anomalies。
    {
      id: 'structure_query', label: 'Query structure detail (atoms | bonds | fragments | complexes | anomalies)',
      params: { field: 'string' }, required: ['field'], flow: { step: 11, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const txt = await readModelText(ctx)
        if (!txt) return domainError('No .res/.ins found to query (need to prepare/solve first)')
        const field = String(i.field ?? 'summary') as 'atoms' | 'bonds' | 'fragments' | 'complexes' | 'anomalies' | 'summary'
        if (!['atoms', 'bonds', 'fragments', 'complexes', 'anomalies', 'summary'].includes(field)) return domainError(`Unknown query field '${field}' (atoms|bonds|fragments|complexes|anomalies|summary)`)
        try {
          const sem = analyzeStructure(txt)
          const out = structureQuery(sem, field)
          return { success: true, metrics: {}, products: [], message: `structure_query ${field}: ${typeof out === 'string' ? `${out.length} chars` : `${out}`}`, field, detail: out }
        } catch (e) { return domainError(`structureQuery failed: ${(e as Error).message}`) }
      },
    },
    // ── 焦点原子解析（structureFocus，docs/32）：第一配位球 + 簇球 + Q峰解释 + 配位对称性 + 可靠性 + 初解容错。
    //    docs/49 §6.1 输出分层：env/coordination（测量值）进 data；reliability/qpeakHints/
    //    initial（程序规则结论，各带 rule+threshold provenance）进 verdict 通道。
    {
      id: 'structure_focus', label: 'Focus analysis on an atom (coordination sphere + cluster sphere + Q-peak interpretation)',
      params: { atom: 'string', clusterRadius: 'number', mode: 'string' }, required: ['atom'], flow: { step: 12, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const txt = await readModelText(ctx)
        const atom = i.atom ? String(i.atom) : ''
        if (!txt) return domainError('No .res/.ins found to focus (need to prepare/solve first)')
        if (!atom) return domainError("Focus requires 'atom' parameter (e.g. atom=\"CU1A\")")
        try {
          const opts: { clusterRadius?: number; mode?: 'initial' | 'refined' } = {}
          if (i.clusterRadius != null) opts.clusterRadius = Number(i.clusterRadius)
          if (i.mode === 'initial' || i.mode === 'refined') opts.mode = i.mode
          const a = structureFocus(txt, atom, opts)
          const msg = `Focus ${a.env.focus} (${a.env.element}): CN=${a.env.cn} coordinating neighbors${a.env.metalBonds.length ? ` + ${a.env.metalBonds.length} metal neighbor(s)` : ''}, cluster sphere r=${a.env.clusterRadius.toFixed(1)}Å (${a.env.clusterSphere.length} atoms), ${a.env.qpeaks.length} nearby Q peaks; sg=${a.env.spaceGroup}`
          const verdict: Record<string, unknown> = { reliability: a.reliability, qpeakHints: a.qpeakHints }
          if (a.initial) verdict.initial = a.initial
          return { success: true, metrics: { cn: a.env.cn, clusterRadius: a.env.clusterRadius }, products: [], message: msg, focus: { env: a.env, coordination: a.coordination, summary: a.summary }, verdict }
        } catch (e) { return domainError(`structureFocus failed: ${(e as Error).message}`) }
      },
    },
    // ── 焦点原子延拓（structureExtend，docs/33）：还原焦点所属完整化学片段（苯环/配体）+ 片段识别 + 取代基 + 可靠性。
    {
      id: 'structure_extend', label: 'Extend from an atom (bonded chemical fragment + ring/aromatic recognition + substituents)',
      params: { atom: 'string', maxDepth: 'number', bondKind: 'string', mode: 'string' }, required: ['atom'], flow: { step: 13, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const txt = await readModelText(ctx)
        const atom = i.atom ? String(i.atom) : ''
        if (!txt) return domainError('No .res/.ins found to extend (need to prepare/solve first)')
        if (!atom) return domainError("Extend requires 'atom' parameter (e.g. atom=\"C007\")")
        try {
          const opts: { maxDepth?: number; bondKind?: 'covalent' | 'all'; mode?: 'initial' | 'refined' } = {}
          if (i.maxDepth != null) opts.maxDepth = Number(i.maxDepth)
          if (i.bondKind === 'covalent' || i.bondKind === 'all') opts.bondKind = i.bondKind
          if (i.mode === 'initial' || i.mode === 'refined') opts.mode = i.mode
          const a = structureExtend(txt, atom, opts)
          const rec = a.recognition
          const msg = `Extend ${a.focus} (${a.element}): ${a.fragment.atoms.length} bonded atoms, depth ${a.fragment.maxDepth}${a.fragment.truncated ? ' (truncated)' : ''}, ${a.fragment.externalBonds} external bond(s)` +
            (rec.closed ? `; ring: ${rec.kind} (size=${rec.ringSize}, aromaticConfidence=${rec.aromaticConfidence})` : `; no closed ring (${rec.kind})`)
          const verdict: Record<string, unknown> = {
            reliability: a.reliability,
            // 取代基识别是几何规则分类（可能因模型不完整误标，如 incomplete 模型把羧基 O 认成羟基），
            // 属程序观点通道；每项带 confidence，原始坐标/键长在 fragment 里可复核。
            substituents: a.substituents,
            substituentCaveat: 'substituent kinds are geometric-rule classifications with confidence in [0,1]; an incomplete solution model can mislabel them — verify against fragment bonds/coordinates',
          }
          if (a.initial) verdict.initial = a.initial
          return { success: true, metrics: { atoms: a.fragment.atoms.length }, products: [], message: msg, extend: { fragment: a.fragment, recognition: a.recognition, bonds: a.bonds, summary: a.summary }, verdict }
        } catch (e) { return domainError(`structureExtend failed: ${(e as Error).message}`) }
      },
    },
    // ── 几何置信（classifyCoordination，docs/30 CSoM）：给焦点金属配位球算对称点群。
    //    docs/49 §3.5：bestPointGroup/confidence 是"规则=argmin CSoM 距离"的推选值，
    //    原始 csomByGroup 表一并给出供 LLM 复核，消息里写明规则。
    {
      id: 'geometry_coordination', label: 'Geometric confidence: coordination symmetry (CSoM point group) around a metal',
      params: { atom: 'string' }, required: ['atom'], flow: { step: 14, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const txt = await readModelText(ctx)
        const atom = i.atom ? String(i.atom) : ''
        if (!txt) return domainError('No .res/.ins found (need to prepare/solve first)')
        if (!atom) return domainError("geometry_coordination requires 'atom' parameter (a metal, e.g. atom=\"CU1A\")")
        try {
          const a = structureFocus(txt, atom)
          if (a.coordination) {
            const msg = `Coordination of ${a.env.focus}: CN=${a.coordination.cn}; best point group ${a.coordination.bestPointGroup} (rule: minimum CSoM distance, confidence=${a.coordination.confidence.toFixed(2)}); full per-group table in result.coordination`
            return { success: true, metrics: { pointGroup: a.coordination.bestPointGroup, confidence: a.coordination.confidence }, products: [], message: msg, coordination: a.coordination }
          }
          return domainError(`Atom '${atom}' is not a metal or has <2 ligands — no coordination symmetry (try structure_focus on a metal)`)
        } catch (e) { return domainError(`geometry_coordination failed: ${(e as Error).message}`) }
      },
    },
    // ── 无序归并（mergeDisorderSites，docs/32）：合并几乎重合的 PART 拆分位点，去幻键/假簇。
    {
      id: 'disorder_merge', label: 'Disorder: merge overlapping split sites (de-ghost bonds / false clusters)',
      params: { maxFrac: 'number' }, flow: { step: 15, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const model = await readModel(ctx)
        if (!model) return domainError('No parseable .res/.ins found (need to prepare/solve first)')
        const maxFrac = i.maxFrac != null ? Number(i.maxFrac) : 0.02
        const merged = mergeDisorderSites(model.atoms, { maxFrac })
        const mergedCount = model.atoms.length - merged.length
        return {
          success: true, metrics: { original: model.atoms.length, merged: merged.length, removed: mergedCount }, products: [],
          message: `Disorder merge: ${model.atoms.length} → ${merged.length} sites (${mergedCount} merged; rule: same element, max fractional-coordinate difference < ${maxFrac})`,
          result: { original: model.atoms.length, merged: merged.length, removed: mergedCount, rule: `same element and max frac diff < ${maxFrac}` },
        }
      },
    },
    // ── 约束 .ins 片段生成器（真实事故 TPB_1048：LLM 手写约束会犯错——环 SADI 全对距
    //    拉变形、DELU ">" 范围中止、>80 列中止。生成器从根上防：SADI 只相邻 1-2 键、
    //    DELU/SIMU 显式原子列表按连通片段分块、每行 ≤80 列）。
    {
      id: 'constraints_gen', label: 'Generate restraint INS block (ring SADI adjacent-bonds only / DELU / SIMU explicit chunked lists, ≤80 cols)',
      params: { sadi: 'boolean', delu: 'boolean', simu: 'boolean', maxRingSize: 'number' }, flow: { step: 20, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const txt = await readModelText(ctx)
        if (!txt) return domainError('No .res/.ins found to generate restraints from (need to prepare/solve first)')
        try {
          const sem = analyzeStructure(txt)
          const r = generateRestraints(sem.bonds, sem.atoms.map((a) => ({ id: a.id, element: a.element, adp: a.adp, isQpeak: a.isQpeak })), {
            sadi: i.sadi !== false,
            delu: i.delu !== false,
            simu: i.simu !== false,
            maxRingSize: i.maxRingSize != null ? Number(i.maxRingSize) : 7,
          })
          if (!r.lines.length) return domainError('No restraints generated: no 5-7 membered organic ring(s) and no eligible atoms for DELU/SIMU')
          const msg = `Restraint block: ${r.sadiPairs} SADI pair(s) over ${r.rings.length} ring(s) (${r.rings.map((g) => `${g.size}-membered`).join(', ') || 'none'}), DELU on ${r.deluAtoms} aniso atom(s), SIMU on ${r.simuAtoms} atom(s) — ${r.lines.length} instruction line(s), all ≤80 cols. Apply: feed them plus the model to refine_n via inputs.insText, or ins_edit add line by line`
          return { success: true, metrics: { rings: r.rings.length, sadiPairs: r.sadiPairs, deluAtoms: r.deluAtoms, simuAtoms: r.simuAtoms }, products: [], message: msg, ins: r.lines.join('\n'), rings: r.rings }
        } catch (e) { return domainError(`constraints_gen failed: ${(e as Error).message}`) }
      },
    },
    // ── INS 指令决策（insgen.applyDecisions，docs/24）：LLM 下发结构化决策 → 合法 INS 片段。
    {
      id: 'ins_decision', label: 'INS instruction decision (compile a structured decision into INS; validate + apply to model)',
      params: { kind: 'string', atoms: 'string', value: 'number', def: 'string', index: 'number', size_c: 'number' }, required: ['kind'], flow: { step: 20, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const model = await readModel(ctx)
        if (!model) return domainError('No parseable .res/.ins found (need to prepare/solve first)')
        const kind = String(i.kind ?? '')
        const d = buildDecision(kind, i)
        if (!d) return domainError(`Unknown/unbuildable decision kind '${kind}' (supported: addRestraint, setWeight, plan, hfix, setPart, aniso, omit, size, temp, list, more, bloc, ride)`)
        const verr = validateDecisions([d])
        if (verr) return domainError(`Invalid decision: ${verr}`)
        try {
          const { ins } = applyDecisions(model, [d])
          return { success: true, metrics: {}, products: [], message: `INS decision applied (kind='${kind}'): ${ins.split('\n').slice(0, 3).join(' | ')}`, ins }
        } catch (e) { return domainError(`applyDecisions failed: ${(e as Error).message}`) }
      },
    },
    // ── INS 指令编辑（insEditor，docs/15/14）：增/删/列 SHELX 指令（AddIns/DelIns/ListIns）。
    {
      id: 'ins_edit', label: 'INS instruction edit (add | del | list SHELX instructions)',
      params: { op: 'string', name: 'string', args: 'string' }, required: ['op'], flow: { step: 21, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const model = await readModel(ctx)
        if (!model) return domainError('No parseable .res/.ins found (need to prepare/solve first)')
        const op = String(i.op ?? 'list')
        const name = String(i.name ?? '')
        const args = i.args ? String(i.args).split(/\s+/) : []
        try {
          if (op === 'add') {
            if (!name) return domainError("ins_edit add requires 'name' (e.g. name='SIMU')")
            const r = addIns(model, name, args)
            return { success: true, metrics: {}, products: [], message: `INS instruction '${name}' added (category=${r.category ?? 'raw'})` }
          }
          if (op === 'del') {
            if (!name) return domainError("ins_edit del requires 'name'")
            const ok = delIns(model, name)
            return { success: ok, metrics: {}, products: [], message: ok ? `INS instruction '${name}' deleted` : `No INS instruction '${name}' found to delete` }
          }
          const listed = listIns(model)
          const brief = listed.map((l) => `${l.name}[${l.params.join(' ')}]`).join(', ')
          return { success: true, metrics: { count: listed.length }, products: [], message: `INS instructions (${listed.length}): ${brief || '(none)'}`, insList: listed }
        } catch (e) { return domainError(`ins_edit failed: ${(e as Error).message}`) }
      },
    },
    // ── 数据健康检查（parseHkl/hklHealthCheck，docs/40 §7.2）：判定原始 .hkl 是否可靠。
    //    docs/49 §5.4：maxIndex 字段语义（|F| 最大的反射）写进消息，不再"看似数据、无法解读"。
    {
      id: 'hkl_health', label: 'Reflection data health check (completeness / F statistics of .hkl)',
      params: {}, flow: { step: 16, lock: 'suggest' },
      requires: requiresFile('hkl'),
      run: async (ctx) => {
        const hkl = await readHklText(ctx)
        if (!hkl) return domainError('No .hkl found to check (need data_import/prepare first)')
        const refs = parseHkl(hkl)
        const h = hklHealthCheck(refs)
        if (h.error) return domainError(`hklHealthCheck: ${h.error}`)
        // 导出截断检测（真实数据实测 2026-12-11）：SAINT/SADABS 的 F² 字段常有 4 位整数上限，
        // 强反射被硬截在 9999.99 / 99999.9 / 999999 这类"恰好顶满"的值上。被截断的点不再是真实测量值，
        // 会让 GooF/R 虚高，而且从 .lst 里完全看不出来——必须在数据层报警。
        const plateaus: Array<{ value: number; hits: number; example: string }> = []
        for (const cand of [999.99, 9999.99, 99999.9, 999999, 9999999]) {
          const hit = refs.filter((r) => Math.abs(r.F - cand) < 0.02)
          if (hit.length) plateaus.push({ value: cand, hits: hit.length, example: `(${hit[0].h},${hit[0].k},${hit[0].l})` })
        }
        const truncWarn = plateaus.length
          ? `WARNING: ${plateaus.map((p) => `F² = ${p.value} exactly on ${p.hits} reflection(s) e.g. ${p.example}`).join('; ')} — this is an export field-width cap, not a measurement. Those reflections are wrong; ask the operator to re-export without truncation before trusting GooF/R.`
          : null
        const msg = `Reflections: ${h.n}; observed=${(h.observedRatio * 100).toFixed(0)}%; meanF=${h.meanF.toFixed(1)}; F range ${h.minF.toFixed(1)}–${h.maxF.toFixed(1)}; strongest reflection (max |F|): hkl=(${h.maxIndex?.h},${h.maxIndex?.k},${h.maxIndex?.l}) F=${h.maxIndex?.F.toFixed(1)}${truncWarn ? `\n${truncWarn}` : ''}`
        return {
          success: true,
          metrics: { n: h.n, meanF: h.meanF, observedRatio: h.observedRatio, ...(plateaus.length ? { truncatedAt: plateaus.map((p) => p.value) } : {}) },
          products: [], message: msg, health: h, ...(truncWarn ? { warnings: [truncWarn] } : {}),
        }
      },
    },
    // ── 空间群对称展开（expandSymmetry，docs/32）：读 .res 推导空间群并对称展开全原子。
    {
      id: 'symmetry_expand', label: 'Symmetry: expand asymmetric unit to full cell (derive space group from .res)',
      params: {}, flow: { step: 17, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx) => {
        const txt = await readModelText(ctx)
        if (!txt) return domainError('No .res/.ins found to expand (need to prepare/solve first)')
        const { model } = parseIns(txt)
        const sg = deriveSpaceGroupFromRes(txt)
        if (!sg) return domainError("No space group derivable from LATT/SYMM in .res")
        const nonQ = model.atoms.filter((a) => !a.isQpeak)
        const expanded = expandSymmetry(sg, nonQ.map((a) => ({ element: a.element, x: a.x, y: a.y, z: a.z })))
        const hm = identifySpaceGroup(txt)
        const sgName = hm ? `${hm.name} (#${hm.number})` : sg.name
        const msg = `Space group ${sgName}: ${nonQ.length} asymmetric-unit atoms → ${expanded.length} positions in full cell (${sg.symops.length} ops × ${sg.CENTERING.length} centering)`
        return { success: true, metrics: { sg: sg.name, asym: nonQ.length, expanded: expanded.length }, products: [], message: msg, spaceGroup: hm?.name ?? sg.name, expanded }
      },
    },
    // ── 化学模板匹配（matchChemicalTemplate，docs/37）+ 取代基识别（docs/39）。
    //    docs/49 §3.1：否定性断言必须带库内容（"matched 0 of 4"≠"结构里没有 SBU"）；
    //    取代基 kind 是几何规则分类，放 verdict 通道并披露误标风险。
    {
      id: 'template_match', label: 'Chemical template match (metal-cluster SBU / heterocycle / fused-ring recognition)',
      params: { category: 'string' }, flow: { step: 18, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const txt = await readModelText(ctx)
        if (!txt) return domainError('No .res/.ins found to match (need to prepare/solve first)')
        try {
          const sem = analyzeStructure(txt)
          const library = METAL_CLUSTER_TEMPLATES.map((t) => ({ id: t.id, name: t.name }))
          const scanned = sem.complexes.map((c) => ({ center: c.center, kind: c.kind, metals: c.center.split('+').length, clusterTemplate: c.clusterTemplate }))
          const matched = sem.complexes.filter((c) => c.clusterTemplate).map((c) => ({ center: c.center, template: c.clusterTemplate }))
          const subs = sem.fragments.filter((f) => f.kind === 'fragment').map((f) => ({ kind: f.type, confidence: f.confidence, atoms: f.atoms }))
          const msg = `Template match: ${scanned.length} metal group(s) scanned against metal-cluster library (${library.length} templates: ${library.map((t) => t.id.split('/')[1]).join(', ')}) → ${matched.length} matched; ${subs.length} substituent candidate(s) (rule-based classification, verdict channel)`
          return {
            success: true, metrics: { clusters: matched.length, fragments: subs.length }, products: [], message: msg,
            data: {
              library: { category: 'metal-cluster', templates: library, note: 'matched 0 means "no template in this small library fits", not "no SBU exists in the structure"' },
              scanned,
              matched,
            },
            verdict: {
              substituents: subs,
              substituentCaveat: 'kinds classified by bond-deviation/H-count heuristics; an incomplete solution model can mislabel (e.g. carboxylate O read as hydroxyl) — verify against fragment coordinates',
            },
          }
        } catch (e) { return domainError(`template_match failed: ${(e as Error).message}`) }
      },
    },
    // ── 统计面板（docs/47）：全局不再识别片段，只报告 AI 标注后的采信/疑似/链接/覆盖/无序。
    {
      id: 'structure_panel', label: 'Structure statistics panel (accepted / suspected / linkers / coverage / disorder)',
      params: {}, flow: { step: 19, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx) => {
        const txt = await readModelText(ctx)
        if (!txt) return domainError('No .res/.ins found to panel (need to prepare/solve first)')
        const root = ctx.rootDataDir ?? ctx.dataDir
        const projectId = ctx.projectId, taskId = ctx.taskId
        if (!projectId || !taskId) return domainError('No current task — run project_new or task_switch first (ledger is per-task)')
        try {
          const ledger = await loadLedger(root, projectId, taskId)
          const { summary, totals } = structurePanel(txt, ledger)
          return { success: true, metrics: { atoms: totals.atomCount, qpeaks: totals.qpeakCount, entries: ledger.entries.length }, products: [], messages: [summary], message: summary, panel: summary, ledger }
        } catch (e) { return domainError(`structure_panel failed: ${(e as Error).message}`) }
      },
    },
    // ── AI 标注某片段/焦点（采信/疑似/不采信）— 持久化到任务账本（annotation-ledger.json）。
    {
      id: 'mark_fragment', label: "Mark a fragment/focus as accepted | probable | suspected | rejected (persist to task ledger)",
      params: { id: 'string', status: 'string', label: 'string', atoms: 'string', evidence: 'string' }, required: ['id', 'status'], flow: { step: 20, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx, i) => {
        const root = ctx.rootDataDir ?? ctx.dataDir
        const projectId = ctx.projectId, taskId = ctx.taskId
        if (!projectId || !taskId) return domainError('No current task — run project_new or task_switch first (ledger is per-task)')
        const id = String(i.id ?? '')
        const status = String(i.status ?? '') as Status
        const VALID_STATUS: Status[] = ['accepted', 'probable', 'suspected', 'rejected', 'pending', 'unknown']
        if (!VALID_STATUS.includes(status)) return domainError(`Invalid status '${status}' (accepted|probable|suspected|rejected|pending|unknown)`)
        try {
          const txt = await readModelText(ctx)
          if (!txt) return domainError('No .res/.ins found (need to prepare/solve first)')
          const ledger = await loadLedger(root, projectId, taskId)
          const sem = analyzeStructure(txt)
          const totalAtoms = sem.atoms.filter((a) => !a.isQpeak).length
          const atoms = String(i.atoms ?? '').split(/\s+/).filter(Boolean)
          // 若有现成条目则改其 decision；否则新建（suggested 从建议推导）
          const existing = ledger.entries.find((e) => e.id === id)
          const entry: AnnotationEntry = existing
            ? { ...existing, decision: status, decisionEvidence: i.evidence ? String(i.evidence) : existing.decisionEvidence, ts: Date.now(), ...(i.label ? { label: String(i.label) } : {}) }
            : { id, kind: 'fragment', label: String(i.label ?? id), atoms, suggested: status, suggestedEvidence: [], decision: status, decisionEvidence: i.evidence ? String(i.evidence) : undefined, confidence: 0, ts: Date.now() }
          upsertEntry(ledger, entry)
          finalizeCoverage(ledger, totalAtoms)
          await saveLedger(root, projectId, taskId, ledger)
          await appendOpLog(root, projectId, taskId, { type: 'mark_fragment', id, status })
          const msg = `Marked ${id} as ${status} (task ${taskId}); ledger has ${ledger.entries.length} entries`
          return { success: true, metrics: { entries: ledger.entries.length, status, coverage: ledger.coverage.ratio }, products: [], messages: [msg], message: msg, ledger }
        } catch (e) { return domainError(`mark_fragment failed: ${(e as Error).message}`) }
      },
    },
    // ── 查看当前任务标注账本。
    {
      id: 'view_ledger', label: 'View current task annotation ledger (accepted/suspected/rejected entries)',
      params: {}, flow: { step: 21, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx) => {
        const root = ctx.rootDataDir ?? ctx.dataDir
        const projectId = ctx.projectId, taskId = ctx.taskId
        if (!projectId || !taskId) return domainError('No current task — run project_new or task_switch first')
        const ledger = await loadLedger(root, projectId, taskId)
        const msg = ledger.entries.length ? ledger.entries.map((e) => `${e.id} [${e.decision}] ${e.label}`).join('\n') : '(empty ledger)'
        return { success: true, metrics: { entries: ledger.entries.length }, products: [], messages: [msg], message: msg, ledger }
      },
    },
    // ── 清空当前任务标注账本。
    {
      id: 'reset_ledger', label: 'Reset current task annotation ledger (clear all entries)',
      params: {}, flow: { step: 22, lock: 'suggest' },
      requires: requiresFile('res'),
      run: async (ctx) => {
        const root = ctx.rootDataDir ?? ctx.dataDir
        const projectId = ctx.projectId, taskId = ctx.taskId
        if (!projectId || !taskId) return domainError('No current task — run project_new or task_switch first')
        const empty = createEmptyLedger()
        await saveLedger(root, projectId, taskId, empty)
        const msg = `Ledger reset for task '${taskId}' (0 entries)`
        return { success: true, metrics: { entries: 0 }, products: [], messages: [msg], message: msg, ledger: empty }
      },
    },
  ]
}

/** 从菜单输入构造一个 Decision（白名单子集，格子约束——LLM 不能越界）。 */
function buildDecision(kind: string, i: Record<string, string | number | boolean>): Decision | null {
  const atoms = i.atoms ? String(i.atoms).split(/\s+/).filter(Boolean) : []
  switch (kind) {
    case 'addRestraint': {
      const type = String(i.def ?? 'DFIX').toUpperCase() as RestraintType
      const VALID: RestraintType[] = ['DFIX', 'SADI', 'SIMU', 'ISOR', 'DELU', 'RIGU', 'FLAT', 'DANG', 'EADP', 'EXYZ', 'SAME', 'CHIV', 'NCSY']
      if (!VALID.includes(type)) return null
      if (atoms.length < 2) return null
      return { kind: 'addRestraint', type, atoms, value: i.value != null ? Number(i.value) : undefined }
    }
    case 'setWeight': return { kind: 'setWeight', a: i.value != null ? Number(i.value) : undefined, b: i.def != null ? Number(i.def) : undefined }
    case 'plan': return { kind: 'plan', n: i.value != null ? Math.round(Number(i.value)) : 0 }
    case 'hfix': return { kind: 'hfix', kind2: (i.value != null ? Number(i.value) : 43) as 1 | 2 | 3 | 4 | 5 | 6 | 8 | 43 | 137, atoms }
    case 'setPart': return { kind: 'setPart', part: i.value != null ? Math.round(Number(i.value)) : 0, sof: i.def != null ? Number(i.def) : undefined }
    case 'aniso': return { kind: 'aniso', atom: i.atoms ? String(i.atoms) : 'all' }
    // OMIT h k l：三个独立槽位此前 k/l 都取 def（k=l 同源恒等——审核 §4.6#6）
    case 'omit': return { kind: 'omit', h: Math.round(Number(i.value ?? 0)), k: Math.round(Number(i.def ?? 0)), l: Math.round(Number(i.index ?? i.def ?? 0)) }
    // SIZE a b c：晶粒尺寸三槽位；此前 c 取 atoms 字符串 → NaN
    case 'size': return { kind: 'size', a: Number(i.value ?? 0), b: Number(i.def ?? 0), c: Number(i.size_c ?? 0) }
    case 'temp': return { kind: 'temp', value: Number(i.value ?? 0) }
    case 'list': return { kind: 'list', n: Math.round(Number(i.value ?? 0)) }
    case 'more': return { kind: 'more', n: Math.round(Number(i.value ?? 0)) }
    case 'bloc': return { kind: 'bloc', atoms }
    case 'ride': return { kind: 'ride', atom: i.atoms ? String(i.atoms) : '', on: i.def ? String(i.def) : '' }
    default: return null
  }
}

// ---------- 披露式菜单树（每个 stage 一个节点） ----------

export function buildRuncoreMenu(): Record<string, RuncoreMenuNode> {
  return {
    // 主菜单。docs/49 §5.3：标签不再手写序号（曾与 flow.step 打架出 "3. squeeze — 5. …"），
    // 序号唯一来源是 flow.step（menu-tool 的 Flow route 段渲染）。
    main: {
      id: 'main',
      title: 'Crystal solve disclosure main menu — select a mechanism action',
      disclose: 'Flow: 1 prepare data → 2 solve → 3 refine → 4 collect. Key steps must be in order (hard gate). Minor steps can be reordered (suggest). Use the stable options "id" for selection (index is only a position hint). BEFORE building anything, confirm with the user what compound is expected (elements/formula) and what they want — never guess chemistry; the report only supplies wavelength/cell/space group/temperature. No .ins yet? ins_build (spaceGroup, cell="a b c alpha beta gamma", formula="C7 H5 Br O2", Z) renders and lints one deterministically — do not hand-write .ins files.',
      options: [
        { id: 'prep', label: 'Prepare data (copy .ins/.hkl to workspace)', flow: { step: 1, lock: 'suggest' }, params: { insText: 'string', insPath: 'string' }, run: async (ctx, i) => { const c = await prepareWorkspace(ctx, { insText: i.insText as string | undefined, insPath: i.insPath as string | undefined }); return { success: true, metrics: {}, products: [], message: `Inputs prepared: ${c.join(', ') || '(no .ins/.hkl found)'}${typeof i.insText === 'string' && i.insText.trim() ? ' (model written from inputs.insText)' : ''}`, copied: c } } },
        // 由「化学信息 + 晶胞 + 空间群」确定性生成 .ins（平台实测：只有 .hkl 的用户在这里曾彻底卡死——
        // 菜单没有生成入口，LLM 只能自己手写 .ins，而手写的结果几乎必然踩 CELL/UNIT/SFAC 的坑）。
        {
          id: 'ins_build', label: 'Build a .ins from chemistry + cell + space group — inputs: spaceGroup (e.g. "P-1"), cell ("a b c alpha beta gamma"), formula ("C7 H5 Br O2"), Z, optional wavelength/temperature/title/extra — writes <name>.ins, then prep and solve. Chemistry may come from the user OR from an existing model/CIF in the folder (resuming a project); if neither exists the call is refused, so ask the user first.',
          params: { spaceGroup: 'string', cell: 'string', formula: 'string', Z: 'number', wavelength: 'number', temperature: 'number', title: 'string', extra: 'string', userConfirmed: 'boolean', chemistrySource: 'string' },
          required: ['spaceGroup', 'cell', 'formula', 'Z'],
          flow: { step: 1, lock: 'suggest' },
          run: async (ctx, i) => {
            // 化学信息的来源门禁（平台实测 2026-12-11：LLM 拿到只有 .hkl 的数据后会用一个自己猜的元素
            // ——真实事故是给 Mn/Co 氰化物框架填了 Fe——直接开跑，最后才问用户）。
            // 但接续中断的项目不该被卡住：已有 .cif/.res/.ins 时化学信息本来就在文件夹里，
            // 所以门禁是"必须有一个来源"，而不是"必须问过用户"。
            const existing = await detectExistingChemistry(ctx)
            const confirmed = i.userConfirmed === true
            if (!confirmed && !existing) {
              return domainError([
                'ins_build needs a chemistry basis: either userConfirmed:true (you asked the user) or an existing',
                'model/CIF in the folder (resuming a project — none was found here). Ask the user what the sample is',
                '(expected compound / elements / formula / metal), then call again with userConfirmed:true and',
                'chemistrySource:"<their answer>". Chemistry cannot be inferred from file names, cell volume, or',
                '⟨|E²−1|⟩; guessing an element and solving anyway produces a structurally meaningless model.',
              ].join(' '))
            }
            const basis = confirmed
              ? (i.chemistrySource ? String(i.chemistrySource) : 'userConfirmed:true (no quote given)')
              : `existing chemistry in folder: ${existing!.source} — ${existing!.file}`
            const warningsPre: string[] = []
            if (existing?.note) warningsPre.push(existing.note)
            const cell = String(i.cell ?? '').trim().split(/[\s,]+/).map(Number).filter((v) => Number.isFinite(v))
            if (cell.length !== 6) return domainError("ins_build: 'cell' needs 6 numbers: a b c alpha beta gamma (e.g. \"8.05 6.93 6.46 88 97 101\")")
            const groups = loadSpaceGroups()
            const want = String(i.spaceGroup ?? '').trim()
            const sg = findSpaceGroup(groups, want) ?? groups.find((g) => g.name.toLowerCase() === want.toLowerCase().replace(/\s+/g, ''))
            if (!sg) return domainError(`ins_build: unknown space group "${want}". Use the short HM symbol as written in symmlib (e.g. "P-1", "P21/c", "Pm-3m", "Fm-3m", "Im-3m", "C2/c").`)
            let formula: Array<[string, number]>
            try { formula = parseFormula(String(i.formula ?? '')) } catch (e) { return domainError(`ins_build: ${(e as Error).message}`) }
            const bad = formula.filter(([el]) => !isElement(el))
            if (bad.length) return domainError(`ins_build: not element symbols: ${bad.map(([el]) => el).join(', ')}`)
            const built = buildIns({
              title: String(i.title ?? ctx.name).replace(/\s+/g, '_'),
              wavelength: Number(i.wavelength ?? 0.71073),
              cell: cell as [number, number, number, number, number, number],
              spaceGroup: sg,
              formula,
              Z: Number(i.Z),
              temperature: i.temperature == null ? null : Number(i.temperature),
              extra: i.extra ? String(i.extra).split(/[\n;]+/).map((s) => s.trim()).filter(Boolean) : undefined,
            })
            const lint = lintIns(built.text)
            if (lint.errors.length) return domainError(`ins_build produced an invalid .ins (internal bug): ${lint.errors.join('; ')}`)
            // formula 与"文件夹里已有模型"的元素表不一致时给 warning（不拒绝：接续项目时改元素归属是合法的，
            // 但必须让 LLM/用户看见差异，否则会以为是同一个模型）。
            if (existing && existing.elements.length) {
              const mine = [...new Set(built.derived.sfac.map((e) => e.toUpperCase()))].sort()
              const theirs = [...new Set(existing.elements.map((e) => e.toUpperCase()))].sort()
              const onlyMine = mine.filter((e) => !theirs.includes(e))
              const onlyTheirs = theirs.filter((e) => !mine.includes(e))
              if (onlyMine.length || onlyTheirs.length) {
                warningsPre.push(`formula differs from ${existing.source}: only in formula [${onlyMine.join(' ') || '—'}], only in existing [${onlyTheirs.join(' ') || '—'}] — confirm this element change is intended`)
              }
            }
            // **绝不覆盖用户的原始 .ins**（平台实测 2026-12-11：接续场景里 ins_build 直接盖掉了
            // 仪器导出/师姐留下的 .ins，"原始数据不被就地改写"当场失败）。
            // 同名文件已存在时写到副本 `<name>_rebuilt.ins`，原件一个字节都不动；prep 时显式指回副本。
            const original = join(ctx.dataDir, ctx.name + '.ins')
            let target = original
            let shadowed: string | null = null
            const prior = await readFile(original, 'utf-8').catch(() => null)
            if (prior != null) {
              target = join(ctx.dataDir, `${ctx.name}_rebuilt.ins`)
              shadowed = original
              warningsPre.push(
                `${ctx.name}.ins already exists (left untouched as the user's original). ` +
                `The rebuilt input was written to ${target} — use inputs.insPath on prep/solve/refine to select it, ` +
                `or rename it over the original yourself once you are sure.`,
              )
            }
            await writeFile(target, built.text, 'utf-8')
            const allWarnings = [...warningsPre, ...built.warnings, ...lint.warnings]
            const msg = [
              `Wrote ${ctx.name}.ins -> ${target}`,
              `chemistry basis: ${basis}`,
              `derived: LATT ${built.derived.latt}, ${built.derived.symmCount} SYMM line(s) + ${built.derived.centering} centering translation(s), SFAC ${built.derived.sfac.join(' ')}, UNIT ${built.derived.unit.join(' ')}`,
              allWarnings.length ? `warnings: ${allWarnings.join('; ')}` : 'static lint: clean',
              'Next: crystal_menu select prep (add inputs.insPath if the rebuilt file is a _rebuilt copy), then solve -> solve_xt. Report the chemistry basis to the user.',
            ].join('\n')
            return { success: true, metrics: { symm: built.derived.symmCount, latt: built.derived.latt }, products: [target], message: msg, ins: built.text, insPath: target, originalUntouched: shadowed, chemistrySource: basis, chemistryFromExisting: existing ? { file: existing.file, source: existing.source, strength: existing.strength } : null, warnings: allWarnings }
          },
        },
        // main.solve 仅导航：执行（真正求解）只放在 solve 子菜单的 solve_xt/solve_xs（docs/43 D2 消除重复求解）。
        // success:true：导航本身是成功动作——success:false 会被 debug 问题捕获误判为执行失败。
        { id: 'solve', label: 'Structure solution (SHELXT/SHELXS) — enter submenu', requires: requiresFile('ins'), flow: { step: 2, lock: 'hard' }, run: async (ctx) => { return { success: true, metrics: {}, products: [], message: 'Navigation only: enter "solve" submenu to run SHELXT (solve_xt) or SHELXS (solve_xs).' } }, next: 'solve' },
        { id: 'refine', label: 'Structure refinement (SHELXL) — enter submenu', requires: requiresRefineInput(), flow: { step: 3, lock: 'hard' }, run: async (ctx) => { return { success: true, metrics: {}, products: [], message: 'Navigation only: enter "refine" submenu to run refinement (refine_n).' } }, next: 'refine' },
        { id: 'collect', label: 'Collect results (copy back .res/.lst/.cif)', requires: requiresFile('res'), flow: { step: 4, lock: 'suggest' }, run: async (ctx) => { const r = await collectResults(ctx); return { ...r, message: `Products: ${r.products.join(', ') || 'not generated'}` } } },
        { id: 'squeeze', label: 'Solvent masking analysis (SQUEEZE: volume/electrons)', requires: requiresFile('res'), flow: { step: 5, lock: 'suggest' }, run: async (ctx) => { const r = await squeezeAnalysis(ctx); return { success: true, metrics: {}, products: [], ...r } } },
        { id: 'checkcif', label: 'CheckCIF validation (online IUCr)', requires: requiresFile('res'), flow: { step: 6, lock: 'suggest' }, run: async (ctx) => { const r = await checkcifAnalysis(ctx); return { success: true, metrics: {}, products: [], ...r } } },
        { id: 'analysis', label: 'Domain analysis (structure / focus / extend / geometry / disorder / INS / data / symmetry / template)', requires: requiresFile('res'), flow: { step: 7, lock: 'suggest' }, run: async (ctx) => { return { success: true, metrics: {}, products: [], message: 'Navigation only: enter "analysis" submenu to use the full domain toolbox (analyze/focus/extend/ins/template/symmetry).' } }, next: 'analysis' },
        { id: 'report', label: 'Report — structure summary page', requires: requiresFile('res'), flow: { step: 8, lock: 'suggest' }, run: async (ctx) => { return { success: true, metrics: {}, products: [], message: 'Navigation only: enter "report" submenu.' } }, next: 'report' },
        // 领域分析入口（docs/43 覆盖缺口）：把插件全部领域能力暴露给 LLM。
        { id: 'project', label: 'Project/task management (isolate logs, ledger, notes, products per task)', flow: { step: 9, lock: 'suggest' }, run: async (ctx) => { return { success: true, metrics: {}, products: [], message: 'Navigation only: enter "project" submenu to manage tasks (new, list, switch, notes, past-notes, finish).' } }, next: 'project' },
      ],
    },
    // 精修子菜单（披露式：显示当前指标，只暴露精修相关机制）
    refine: {
      id: 'refine',
      title: 'Refine submenu — current metrics shown, choose refinement strategy',
      disclose: 'Refinement takes a solved model (.res) or any .ins that already contains model atoms. To refine an EDITED model (element relabeling, restraint blocks, A/B variants like Zn-vs-Cu), pass it via inputs.insText / inputs.insPath — the default run re-copies the dataDir .ins and would silently overwrite task-dir edits.',
      options: [
        {
          id: 'refine_n', label: 'Refine n cycles (default full convergence; inputs.insText/insPath = refine an explicit model variant; inputs.stay=true = keep current menu level)', requires: requiresRefineInput(), flow: { step: 3, lock: 'hard' },
          params: { cycles: 'number', insText: 'string', insPath: 'string', stay: 'boolean' },
          run: async (ctx, i) => {
            const o: RefineOptions = { maxCycles: i.cycles as number | undefined }
            if (typeof i.insText === 'string' && i.insText.trim() !== '') o.insText = i.insText
            if (typeof i.insPath === 'string' && i.insPath.trim() !== '') o.insPath = i.insPath
            const r = await refine(ctx, o)
            const abortReason = (r as { abortReason?: string }).abortReason
            const head = r.success ? 'Refinement converged' : abortReason ? `Refinement aborted: ${abortReason}` : 'Refinement not converged'
            return { ...r, __stay: i.stay === true, message: `${head}: ${discloseMetrics(r)}` }
          }, next: 'report',
        },
        { id: 'collect', label: 'Collect results and return metrics', requires: requiresFile('res'), flow: { step: 4, lock: 'suggest' }, run: async (ctx) => { const r = await collectResults(ctx); return { ...r, message: discloseMetrics(r) } }, next: 'report' },
        // 加氢（平台实测：LLM 在精修收敛后会想加氢，而 ins_decision 的 hfix 只编译文本、不落地）
        {
          id: 'add_h', label: 'Add riding hydrogens (HFIX 43/137/147) to the current model and refine once',
          params: { afix: 'number', cycles: 'number' },
          requires: requiresFile('res'),
          flow: { step: 3, lock: 'suggest' },
          run: async (ctx, i) => {
            const model = await readModel(ctx)
            if (!model) return domainError('add_h: no parseable model (.res/.ins) to add hydrogens to')
            const af = Number(i.afix ?? 43)
            // HFIX 白名单（与 insgen 的 VALID_HFIX 一致；43=芳香 CH，137=甲基，147=O/N 上的 H）
            if (![1, 2, 3, 4, 5, 6, 8, 43, 137].includes(af)) return domainError('add_h: afix must be one of 1,2,3,4,5,6,8,43,137 (43=aromatic CH, 137=methyl, 147=hydroxyl/amino H)')
            // HFIX <n> $C $N $O：SHELX 的 $C 语法把该元素的所有原子一次带上（riding 模型，不加参数）
            const decided = applyDecisions(model, [{ kind: 'hfix', kind2: af as never, atoms: [], range: '$C $N $O' }])
            const rr = await refine(ctx, { insText: decided.ins, maxCycles: Number(i.cycles ?? 10) })
            return {
              ...rr,
              message: `HFIX ${af} added on $C $N $O and refined: ${discloseMetrics(rr)}`,
            }
          },
        },
      ],
    },
    // 求解子菜单：真正执行求解（docs/43 D3：solve_xt 用 SHELXT，新增 solve_xs 用 SHELXS）。
    // docs/49 §6.4：标签只写机制事实，删 "generally best"/"small molecule" 等可争议领域评价；
    // 方法选择权在 LLM（对照表/指标在结果里）。
    solve: {
      id: 'solve',
      title: 'Solve submenu — choose solution method',
      disclose: 'Solving requires .ins/.hkl to be prepared first.',
      options: [
        { id: 'solve_xt', label: 'SHELXT — dual-space method, determines space group automatically, writes hand solutions _a/_b — inputs: hand (a|b|auto), optional insPath (use a specific .ins, e.g. the <name>_rebuilt.ins written by ins_build)', requires: requiresFile('ins'), flow: { step: 2, lock: 'hard' }, params: { hand: 'string', insPath: 'string' }, run: async (ctx, i) => {
            const hand = i.hand === 'a' || i.hand === 'b' || i.hand === 'auto' ? (i.hand as 'a' | 'b' | 'auto') : 'auto'
            const insPath = typeof i.insPath === 'string' && i.insPath.trim() ? String(i.insPath) : undefined
            const r = await solve(ctx, { program: 'shelxt', hand, insPath })
            return { ...r, message: `SHELXT: ${discloseMetrics(r)}${insPath ? ` (input: ${insPath})` : ''}` }
          } },
        { id: 'solve_xs', label: 'SHELXS — direct methods — inputs: optional insPath (use a specific .ins)', requires: requiresFile('ins'), flow: { step: 2, lock: 'hard' }, params: { insPath: 'string' }, run: async (ctx, i) => {
            const insPath = typeof i.insPath === 'string' && i.insPath.trim() ? String(i.insPath) : undefined
            const r = await solve(ctx, { program: 'shelxs', insPath })
            return { ...r, message: `SHELXS: ${discloseMetrics(r)}${insPath ? ` (input: ${insPath})` : ''}` }
          } },
        { id: 'collect', label: 'Collect results and return metrics', requires: requiresFile('ins'), flow: { step: 4, lock: 'suggest' }, run: async (ctx) => { const r = await collectResults(ctx); return { ...r, message: discloseMetrics(r) } }, next: 'main' },
      ],
    },
    // 领域分析子菜单（docs/43 覆盖缺口：插件全部领域能力经菜单交互）
    analysis: {
      id: 'analysis',
      title: 'Domain analysis submenu — full OLEX2-domain toolbox',
      // 让 LLM 每次 show 都能看到"它能拿到什么语义"，而不是等它自己去翻 docs/wiki。
      // 这些能力来自上游 crystal-mcp v0.4.0 的结构语义层（17 个模块），模型不需要自己算三维化学。
      // 篇幅刻意压到 ~700 字符：show 是高频调用，这里只做"能力索引"，细节留给 structure_summary
      // 的 result 与 docs/wiki/04。
      disclose: [
        'Requires a solved/refined model (.res) where noted. You do NOT compute 3D chemistry yourself — the server derives it:',
        '  structure_summary  4-level tree Atom→Bond→Fragment→Complex + anomalies (bond vs ideal, >15%/25%) + focusHints',
        '  fragments          kind (ring|carboxyl|fragment), type (chair|boat|planar), confidence; rings carry Cremer-Pople pucker {q2,q3,phi2}, groups carry internal-coordinate deviation',
        '  complexes          coordination point-group fit via CSoM; metal clusters matched to templates (Zr6/Ce12/Zr8/CdZn) with CShM',
        '  structure_overview HM space group, symmetry ops, cell content, asymmetric unit, Z-prime',
        '  structure_focus    per-atom coordination sphere (symmetry-expanded across cell boundaries) + Q-peak interpretation',
        '  structure_extend   reconstruct the full chemical fragment from an atom (rings, substituents)',
        '  disorder_merge     merge overlapping split sites (de-ghost bonds); analysis only, never edits files',
        '  structure_panel    coverage panel + annotation ledger (program suggestion vs your accepted decision)',
        'Global ring enumeration is a geometric heuristic (low confidence is reported). Use the global layer as an index; ground conclusions in structure_focus/structure_extend plus the ledger.',
      ].join('\n'),
      options: buildAnalysisOptions(),
    },
    // 项目/任务管理子菜单（docs/47：任务级隔离 + 索引 + 经验笔记）
    project: {
      id: 'project',
      title: 'Project/task management submenu — isolate logs, ledger, notes, products per task',
      disclose: 'Each crystal solve is a task under a project. Files are isolated under .crystal/projects/<project>/<task>/. Use project_new then task_switch to set the active task (Kctx name/tempDir/outDir then point there).',
      options: [
        // 便捷导航（真实事故 TPB_1048 导航摩擦 #3：analysis 在 project 节点不可达，
        // 迭代重建时每次都要 0 回主菜单再进 analysis——多两跳）。
        { id: 'analysis', label: 'Domain analysis (structure / focus / extend / geometry / disorder / INS / constraints / data / symmetry / template) — enter submenu', run: async () => { return { success: true, metrics: {}, products: [], message: 'Navigation only: entered "analysis" submenu from the project node.' } }, next: 'analysis' },
        ...buildProjectOptions(),
      ],
    },
    // 报告：填充结构摘要（docs/43 D5 消除死胡同）。
    // docs/49 §6.3/§6.5：报告页头部即周期性数据块（HM 空间群/不对称单元标注/每胞成分），
    // message 单通道；面板全文在 result.panel（不再 message/summary/messages 三份复制）。
    report: {
      id: 'report',
      title: 'Report — current structure summary',
      disclose: 'Full structure summary of the current model (rendered from structure analysis).',
      options: [
        { id: 'report_summary', label: 'Show current structure summary (refinement metrics + periodicity + statistics panel)', requires: requiresFile('res'), flow: { step: 8, lock: 'suggest' }, run: async (ctx) => {
            const txt = await readModelText(ctx)
            if (!txt) return domainError('No .res/.ins found to summarize (need to prepare/solve first)')
            try {
              const sem = analyzeStructure(txt)
              const res = await collectResults(ctx)
              const ov = sem.overview
              const overviewText = renderOverview(ov)
              const ledger = createEmptyLedger()
              const panel = renderPanel(finalizeCoverage(ledger, sem.atoms.filter((a) => !a.isQpeak).length), {
                spaceGroup: ov.spaceGroup ? `${ov.spaceGroup.name} (#${ov.spaceGroup.number}, ${ov.spaceGroup.crystalSystem})` : ov.spaceGroupFallback,
                cell: { a: ov.cell.a, b: ov.cell.b, c: ov.cell.c, alpha: ov.cell.alpha, beta: ov.cell.beta, gamma: ov.cell.gamma, volume: ov.cell.volume },
                atomCount: sem.atoms.filter((a) => !a.isQpeak).length,
                qpeakCount: sem.atoms.filter((a) => a.isQpeak).length,
                bondCount: sem.bonds.length,
              })
              const msg = `Refinement: R1=${res.metrics.r1 ?? 'n/a'} wR2=${res.metrics.wR2 ?? 'n/a'} GooF=${res.metrics.goof ?? 'n/a'}\n${overviewText}\n${panel}`
              return { success: true, metrics: { r1: res.metrics.r1, wR2: res.metrics.wR2, goof: res.metrics.goof }, products: res.products, message: msg, refinement: res, overview: ov, panel }
            } catch (e) { return domainError(`report_summary failed: ${(e as Error).message}`) }
          } },
      ],
    },
  }
}

/**
 * 返回一个节点中「当前可见」的选项。
 * - hard 项：requires 未满足 → 隐藏（看得到才能做，MultiWFN 真髓）
 * - suggest 项：即使 requires 未满足也保留可见（允许跳过），但执行时加警告
 */
export async function getVisibleOptions(node: RuncoreMenuNode, ctx: Kctx): Promise<RuncoreMenuOption[]> {
  const visible: RuncoreMenuOption[] = []
  for (const opt of node.options) {
    if (!opt.requires) { visible.push(opt); continue }
    if (opt.flow?.lock === 'suggest') { visible.push(opt); continue }  // suggest 保留可见
    const pre = await opt.requires(ctx)
    if (pre.ok) visible.push(opt)
  }
  return visible
}

/**
 * 检查一个选项是否可执行及其「警告」（区分 hard/suggest）。
 * @returns { blocked } 为 true 表示 hard 前置未满足, 必须拦截;
 *          { warning } 非空表示 suggest 前置未满足, 允许执行但显式警告。
 */
export async function checkPrereq(
  opt: RuncoreMenuOption,
  ctx: Kctx,
): Promise<{ blocked: boolean; warning?: string }> {
  if (!opt.requires) return { blocked: false }
  const pre = await opt.requires(ctx)
  if (pre.ok) return { blocked: false }
  if (opt.flow?.lock === 'suggest') {
    // 次要步骤：允许跳过，但显式警告
    return { blocked: false, warning: `(suggested step, prerequisite unmet but skipped) ${pre.reason ?? ''}` }
  }
  // hard 步骤：硬门禁
  return { blocked: true, warning: `Prerequisite unmet: ${pre.reason ?? 'unknown'}` }
}

/**
 * 披露一个菜单节点（LLM 在该层看到的「当前可见项 + 流程路线」）。
 * 只显示可见项；标注流程步序（step）与锁定程度（hard=硬门禁，suggest=建议）。
 * 返回紧凑文本，token 线性、决策有边界。
 */
export async function discloseNode(node: RuncoreMenuNode, ctx: Kctx): Promise<string> {
  const visible = await getVisibleOptions(node, ctx)
  // 流程路线：step 升序标注
  const flow = [...node.options].sort((a, b) => (a.flow?.step ?? 99) - (b.flow?.step ?? 99))
    .map((o) => `  ${o.flow?.step ?? '?'}. ${o.label}${o.flow?.lock === 'hard' ? ' [hard gate]' : o.flow?.lock === 'suggest' ? ' [suggest]' : ''}`)
    .join('\n')
  const opts = visible.map((o) => `  - ${o.id}: ${o.label}` + (o.params ? ` [params: ${Object.keys(o.params).join(',')}]` : '')).join('\n')
  return `${node.title}\n${node.disclose}\nFlow route:\n${flow}\nCurrently executable:\n${opts}`
}
