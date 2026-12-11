/**
 * runcore.ts —— OLEX2 RunPrg.py 精修/求解流程机制的 TS 重写（headless，纯文件逻辑）。
 *
 * 迁移源：D:/OLEX2/olex2/util/pyUtil/PyToolLib/RunPrg.py（925 行）—— 这才是
 *   OLEX2 真正的成熟机制（macro.xld 只是 GUI 宏脚本，不是机制）。
 *   源码确认：do_refine() → RunRefinementPrg.run() 全流程为「文件级 CLI 逻辑」
 *   （which_shelx 找可执行 / setupFiles 拷.ins/.hkl→temp / RunPrg.run 执行 /
 *    doFileResInsMagic 拷回.res/.lst/.cif），GUI 仅是 HasGUI 条件分支。
 *
 * 设计：把 RunPrg 的机制重写为纯 TS「流程引擎」，通过统一的内核上下文 ctx
 *   （封装路径/HKL源/找shelx/文件读写，对应 OV/olx 接口的 TS 等价物）驱动，
 *   供披露式菜单调用。这是 TS 重写全流程机制的落点（非保留 Python 后端）。
 */

import { execFile, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile, readdir, mkdir, stat, copyFile } from 'node:fs/promises'
import { join, dirname, basename, extname, resolve } from 'node:path'
import { parseLstMetrics, parseLstHealth, type LstHealth } from '../adapter/shelx.ts'
import { parseIns } from './ins.ts'
import { lintIns } from './ins-builder.ts'
import { identifySpaceGroup, isCentrosymmetricSpaceGroupName } from './periodicity.ts'

/** 当前运行中的 SHELX 子进程表：SIGINT/SIGTERM 时统一杀掉（此前无实现，孤儿进程继续写 temp）。 */
const runningChildren = new Set<ChildProcess>()

/** 杀掉全部运行中的 SHELX 子进程，返回被杀数量。 */
export function killRunningShelx(): number {
  const n = runningChildren.size
  for (const c of runningChildren) {
    try { c.kill() } catch { /* 已退出 */ }
  }
  runningChildren.clear()
  return n
}

/** SHELX 可执行类型 */
export type ShelxProgram = 'xl' | 'xs' | 'shelxt' | 'shelxs'

/** 内核上下文（对应 OV/olx 接口的 TS 等价物，纯 headless） */
export interface Kctx {
  /** 当前工作目录（temp 区），RunPrg 把 .ins/.hkl 拷到这里跑 */
  tempDir: string
  /** 原始数据目录（.ins/.hkl 所在） */
  dataDir: string
  /** 基础名（无扩展） */
  name: string
  /** SHELX 可执行文件目录（默认 D:/OLEX2/olex2 或系统 PATH） */
  shelxDir?: string
  /** 输出收集目录（精修结果拷回处，= dataDir 通常） */
  outDir?: string
  /** docs/47 项目/任务维度（可选，任务级隔离用）：当前项目/任务 id + 项目工作区根目录。
   *  由 `projectStore.ctxFor`（任务 ctx）填充；非任务作用域（默认 cwd）时缺省。 */
  projectId?: string
  taskId?: string
  rootDataDir?: string
}

/** 精修/求解结果（收 .res/.lst/.cif 后的指标） */
export interface RunResult {
  success: boolean
  metrics: { r1?: number; wR2?: number; goof?: number; shiftSigma?: number }
  /** 模型原子数（parseIns 口径：非 Q 峰原子）。 */
  atomCount?: number
  /** Q 峰数（与 atomCount 同口径）。 */
  qpeakCount?: number
  /** 空间群文件编码原文（如 "LATT -2"，SHELX 内部码，非 HM 名）。 */
  spaceGroup?: string
  /** 识别出的 HM 空间群展示名（如 "I23 (#197)"）；识别失败时缺省。 */
  spaceGroupHM?: string
  /** 产物文件（.res/.lst/.cif 已在 outDir） */
  products: string[]
  messages: string[]
  /** SHELXT 双手对照表（solve_xt 后存在；数据通道，LLM 可据此复核程序择手）。 */
  hands?: (ShelxtHand & { notes?: string[] })[]
  /** 择手记录（数据通道之外的程序默认值披露）。 */
  handSelection?: { requested: 'a' | 'b' | 'auto'; picked?: 'a' | 'b'; rule: string; comparisonNotes?: string[] }
  /** 本次运行实际使用的模型输入回显（真实事故 TPB_1048 p-refinen-input-clobbering：
   *  A/B 变体实验里调用方改了任务目录 .ins 却被 dataDir 副本静默覆盖，两轮指标一字不差。
   *  回显 TITL/SFAC/内容 hash，让调用方可核对「跑的确实是我给的那份模型」）。 */
  modelInput?: ModelInputEcho
  /** SHELXL 致命中止原因（.lst 有 `** ... **` 错误横幅且 0 个精修圈）；正常完成时缺省。 */
  abortReason?: string
}

/** 模型输入回显（来源 + 指纹）。 */
export interface ModelInputEcho {
  /** 来源：`dataDir` 副本 / `inputs.insText` / `inputs.insPath:<绝对路径>` */
  source: string
  /** .ins 的 TITL 行内容（无则缺省） */
  titl?: string
  /** 第一条 SFAC 行内容（无则缺省） */
  sfac?: string
  /** 文本 sha1 前 12 位 hex */
  hash: string
  /** parseIns 口径的非 Q 原子数 */
  atomCount: number
}

// ---------- which_shelx（对应 RunPrg.which_shelx / olexex.which_program） ----------

/** SHELX 可执行文件基名（无扩展名）。'xs'/'shelxs' 均解析到 shelxs.exe。 */
function shelxExeName(kind: ShelxProgram): string {
  return kind === 'xl' ? 'shelxl' : kind === 'shelxt' ? 'shelxt' : 'shelxs'
}

/** PATH 目录切分（纯函数，便于单测）：Windows 用 ';'，POSIX 用 ':'（'C:\x' 含冒号，不能混用）。
 *  与 doctor.ts 的 pathDirs() 保持同一规则——自检结论必须等于运行期行为。
 *  事故（WSL2 测试平台实测，2026-12-11）：此前恒按 ';' 切分，Linux/WSL 下整条 PATH 被当成一个
 *  不存在的目录，doctor 报 READY（它自己正确切分）而 solve/refine 报 "not found"。 */
export function splitPathList(pathValue: string | undefined, platform: NodeJS.Platform = process.platform): string[] {
  return (pathValue ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .map((d) => d.trim())
    .filter(Boolean)
}

/** 同一目录下的候选文件名，顺序与 doctor.findExeInDir 一致：Windows 先 .exe，其余平台先原名。
 *  非 Windows 平台保留 `.exe` 候选：WSL2 经 interop 可直接运行 Windows 版 SHELX
 *  （实测 shelxt.exe 在 WSL 原生文件系统与 /mnt/<盘> 两种 cwd 下均正常求解）。 */
function exeCandidates(dir: string, exe: string, platform: NodeJS.Platform = process.platform): string[] {
  const names = platform === 'win32' ? [`${exe}.exe`, exe] : [exe, `${exe}.exe`]
  return names.map((n) => join(dir, n))
}

/** 查找 shelx 可执行文件：优先 shelxDir，否则环境变量 SHLEXE，否则 PATH。
 * PATH 回退不能只 stat 相对名（那只查 cwd）：显式遍历 PATH 各目录。
 * 只判"存在且是普通文件"，不预判可执行性——无执行位/坏文件留给 spawn 报错（既有路径：
 * runShelx 捕获后仍收集产物并给出可操作提示）。 */
export async function resolveShelx(ctx: Kctx, kind: ShelxProgram): Promise<string> {
  const exe = shelxExeName(kind)
  const candidates: string[] = []
  if (ctx.shelxDir) candidates.push(...exeCandidates(ctx.shelxDir, exe))
  const env = process.env.SHLEXE
  if (env) candidates.push(...exeCandidates(dirname(env), exe))
  for (const dir of splitPathList(process.env.PATH)) candidates.push(...exeCandidates(dir, exe))
  candidates.push(exe) // 最后兜底：交给 CreateProcess / execvp 自己解析（cwd/系统目录）
  for (const c of candidates) {
    try { if ((await stat(c)).isFile()) return resolve(c) } catch { /* next */ }
  }
  throw new Error(`[runcore] ${exe} not found (set SHLEXE env, ctx.shelxDir, or add it to PATH)`)
}

// ---------- setupFiles（对应 RunPrg.setupFiles：拷 .ins/.hkl → temp） ----------

/** 准备 temp 工作区：把 .ins/.hkl 拷到 tempDir，建立可跑 SHELX 的环境。
 * .ins 缺失时显式抛错（此前静默吞掉 → temp 残留旧 .res 时会误报 success 的假成功路径）。
 * @param opts.insText 显式模型文本：直接写入 temp/<name>.ins，**跳过 dataDir 副本**
 *   （真实事故 TPB_1048 p-refinen-input-clobbering：A/B 变体（换 SFAC 元素）只改任务目录
 *   .ins 再 refine，每次都被 origindata 副本覆盖 → 两轮指标 4 位小数一致，对照实验静默失效）。
 * @param opts.insPath 显式模型文件：拷贝到 temp/<name>.ins（.hkl 仍取 dataDir）。
 * @returns 拷贝清单 + 警告（含任务目录 .ins 比 dataDir 新、将被覆盖的止损提示）。 */
export interface PrepareResult {
  copied: string[]
  warnings: string[]
  /** 实际写进 temp 的 .ins 来源描述（modelInput.source 用） */
  insSource: string
}

export async function prepareWorkspaceEx(ctx: Kctx, opts: { insText?: string; insPath?: string } = {}): Promise<PrepareResult> {
  await mkdir(ctx.tempDir, { recursive: true })
  const copied: string[] = []
  const warnings: string[] = []
  const insSrc = join(ctx.dataDir, ctx.name + '.ins')
  const insDst = join(ctx.tempDir, ctx.name + '.ins')
  let insSource: string
  if (opts.insText != null && opts.insText.trim() !== '') {
    await writeFile(insDst, opts.insText, 'utf-8')
    insSource = 'inputs.insText'
  } else if (opts.insPath != null && opts.insPath.trim() !== '') {
    const src = resolve(opts.insPath)
    await copyFile(src, insDst) // 不存在 → 直接抛错（显式路径给错必须响亮）
    insSource = `inputs.insPath:${src}`
  } else {
    // 止损警告（建议 #3）：任务模式下 tempDir=任务目录——LLM 常在那里直接改模型；
    // 若那份 .ins 比数据目录的新（且内容不同），默认拷贝会把它静默覆盖掉。
    if (ctx.tempDir === ctx.outDir) {
      const [tIns, dIns] = await Promise.all([
        stat(insDst).catch(() => null),
        stat(insSrc).catch(() => null),
      ])
      if (tIns && dIns && tIns.mtimeMs > dIns.mtimeMs) {
        const [tTxt, dTxt] = await Promise.all([
          readFile(insDst, 'utf-8').catch(() => ''),
          readFile(insSrc, 'utf-8').catch(() => ''),
        ])
        if (tTxt !== dTxt) {
          warnings.push(
            `[prepare] WARNING: workspace ${insDst} is NEWER than ${insSrc} and has different content — ` +
            `the default copy is about to OVERWRITE your edited model. If the edit is intentional ` +
            `(element relabeling, restraint blocks, A/B variant), pass it back via inputs.insText / inputs.insPath; ` +
            `otherwise ignore this warning.`,
          )
        }
      }
    }
    try {
      await copyFile(insSrc, insDst)
      copied.push('.ins')
      insSource = `dataDir:${insSrc}`
    } catch {
      throw new Error(`[runcore] ${insSrc} not found — need a .ins input to run SHELX (data dir: ${ctx.dataDir})`)
    }
  }
  const hklSrc = await findHkl(ctx.dataDir, ctx.name)
  if (hklSrc) {
    try {
      await copyFile(hklSrc, join(ctx.tempDir, ctx.name + '.hkl'))
      copied.push('.hkl')
    } catch { /* ignore */ }
  }
  return { copied, warnings, insSource }
}

/** 兼容入口（无显式模型）：返回拷贝清单（抛错语义同 prepareWorkspaceEx）。 */
export async function prepareWorkspace(ctx: Kctx): Promise<string[]> {
  return (await prepareWorkspaceEx(ctx)).copied
}

/** 模型输入回显：读 temp .ins，提取 TITL/SFAC 行 + 内容 sha1 指纹 + 非 Q 原子数。
 * 读不到 .ins 时返回 null（不拖垮主流程）。 */
export async function echoModelInput(ctx: Kctx, source: string): Promise<ModelInputEcho | null> {
  let text: string
  try { text = await readFile(join(ctx.tempDir, ctx.name + '.ins'), 'utf-8') } catch { return null }
  let titl: string | undefined
  let sfac: string | undefined
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (titl == null && /^TITL/i.test(line)) titl = line.replace(/^TITL\s*/i, '').trim() || undefined
    if (sfac == null && /^SFAC/i.test(line)) sfac = line.replace(/^SFAC\s*/i, '').trim() || undefined
    if (titl != null && sfac != null) break
  }
  let atomCount = 0
  try { atomCount = parseIns(text).model.atoms.filter((a) => !a.isQpeak).length } catch { /* 容错：解析失败保持 0 */ }
  const hash = createHash('sha1').update(text, 'utf-8').digest('hex').slice(0, 12)
  const out: ModelInputEcho = { source, hash, atomCount }
  if (titl != null) out.titl = titl
  if (sfac != null) out.sfac = sfac
  return out
}

/** 找 HKL 源（.hkl / .hkl? 变体），返回源路径或 null（对应 OV.HKLSrc 逻辑） */
export async function findHkl(dataDir: string, name: string): Promise<string | null> {
  const exts = ['.hkl', '.hklf', '.shex', '.hkl4']
  for (const e of exts) {
    const p = join(dataDir, name + e)
    try { await stat(p); return p } catch { /* next */ }
  }
  // 模糊匹配：任何 .hkl 开头
  try {
    const files = await readdir(dataDir)
    const m = files.find((f) => f.startsWith(name) && (f.endsWith('.hkl') || f.includes('.hkl')))
    if (m) return join(dataDir, m)
  } catch { /* ignore */ }
  return null
}

// ---------- runShelx（RunPrg.run：实际执行 SHELX，读 .lst 指标） ----------

/**
 * 预处理 .ins（对应 OLEX2 method_imp/shelx.py do_run 的清洗/完善逻辑）。
 * OLEX2 输出的 .ins 常缺 HKLF/ACTA/END/MOLE（OLEX2 运行时补齐），独立跑
 * SHELXL 会失败（docs/16 发现2：chem47 .res 0字节、lst 停在反射统计）。
 * 本函数补齐这些关键指令，确保 .ins 能被 SHELXL 独立接受。
 * 返回补了哪些指令。
 */
/** SHELX 指令插入位置：END 行之前（若无 END 则追加到末尾）。
 * SHELX 指令文件以 END 终止指令读取——此前 ACTA/HKLF 被 push 到 END 之后，
 * SHELX 永远读不到（.cif 从未生成的根因之一，审核报告 §3.4a）。 */
function insertBeforeEnd(lines: string[], directive: string): void {
  const endIdx = lines.findIndex((l) => l.toUpperCase() === 'END')
  if (endIdx >= 0) lines.splice(endIdx, 0, directive)
  else lines.push(directive)
}

export async function preprocessIns(ctx: Kctx, kind: ShelxProgram): Promise<string[]> {
  const insPath = join(ctx.tempDir, ctx.name + '.ins')
  const added: string[] = []
  let content: string
  try {
    content = await readFile(insPath, 'utf-8')
  } catch {
    return added  // 无 .ins（如求解前）则跳过
  }
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0)
  const has = (up: string) => lines.some((l) => l.toUpperCase().startsWith(up))

  // 1) 补 HKLF 4（缺反射文件声明则 SHELXL 无法精修）
  if (!has('HKLF')) {
    // 求解(shelxt/shelxs)不需要 HKLF，精修才需要
    if (kind === 'xl') { insertBeforeEnd(lines, 'HKLF 4'); added.push('HKLF 4') }
  }
  // 注意：不在每轮补 ACTA。CIF 是最终 CHECK 产品（用户明确：解单晶循环中间轮次不产 CIF），
  // 只在最终收结果时经 ensureActa 补一次，避免每轮精修生成多余 .cif。
  // 2) 补 MOLE 1（分子数，通常精修需要）
  if (!has('MOLE') && !has('UNIT') /* UNIT 已含原子数则 MOLE 可省 */) { insertBeforeEnd(lines, 'MOLE 1'); added.push('MOLE 1') }
  // 3) 补 END（文件结束标记，缺则 SHELXL 可能读不完全）
  if (!has('END')) { lines.push('END'); added.push('END') }

  if (added.length > 0) {
    // 避免重复已有的指令（HKLF/ACTA/MOLE 有则 already skip），只写回当改动
    await writeFile(insPath, lines.join('\n') + '\n', 'utf-8')
  }
  return added
}

/** 跑 SHELX 前的**输入体检**（Olex2 等价物：它靠"结构上造不出坏文件"而非事后检查；
 *  我们允许外部/手写 .ins 进来，所以这里补一道）。
 *
 * 只看 `lintIns().fatal`：那些是实测会让 SHELX **拒收整份文件（0 字节 .res）** 或
 * **静默丢数据**的构造。化学性问题（UNIT 是占位值、Z 可能不对）不在其中——那该由
 * 精修结果与 CheckCIF 说话，不该在这儿拦下来。
 *
 * 按程序过滤（实测）：SHELXT 从 HKLF + CELL + SFAC/UNIT 起步，**不需要 ZERR，也不需要
 * 文件里已有 HKLF/原子**；这些只对 SHELXL 是硬要求。用同一个 lint 一刀切会把合法的
 * 求解输入（`ins_build` 生成的就是这种）全部拦下。
 */
const REFINE_ONLY_CODES = new Set(['zerr-missing', 'hklf-missing', 'titl-missing'])

export async function preflightIns(ctx: Kctx, kind: ShelxProgram = 'xl'): Promise<{ ok: boolean; message: string | null; reason?: string }> {
  const insPath = join(ctx.tempDir, ctx.name + '.ins')
  let content: string
  try { content = await readFile(insPath, 'utf-8') } catch { return { ok: true, message: null } }
  const lint = lintIns(content)
  const blocking = kind === 'xl' ? lint.fatal : lint.fatal.filter((f) => !REFINE_ONLY_CODES.has(f.code))
  if (!blocking.length) return { ok: true, message: null }
  const shown = blocking.slice(0, 6).map((f) => `  · ${f.message}`).join('\n')
  const more = blocking.length > 6 ? `\n  … 另有 ${blocking.length - 6} 条` : ''
  return {
    ok: false,
    reason: blocking[0].message,
    message: [
      `[preflight] refused to run ${kind === 'xl' ? 'SHELXL' : 'SHELXT/SHELXS'}: ${blocking.length} fatal INS construct(s) that SHELX would reject outright (0-byte .res).`,
      shown + more,
      'Fix with ins_build (regenerates from chemistry + cell + space group) or ins_edit, then re-run.',
    ].join('\n'),
  }
}

/** 求解程序（SHELXT/SHELXS）需要 UNIT（全胞元素组成行）；缺失时 SHELXT 2018+ 直接
 * "Bad or missing UNIT" 中止且无 .res（真实事故 TPB_1048 llm-note (a)）。程序无法从
 * 不对称单元安全推安全胞组成（需对称倍数），故不伪造——返回可操作警告给 LLM。 */
export async function warnMissingUnit(ctx: Kctx, kind: ShelxProgram): Promise<string | null> {
  if (kind === 'xl') return null
  const insPath = join(ctx.tempDir, ctx.name + '.ins')
  let content: string
  try { content = await readFile(insPath, 'utf-8') } catch { return null }
  const hasUnit = content.split(/\r?\n/).some((l) => l.trim().toUpperCase().startsWith('UNIT'))
  if (hasUnit) return null
  return `[preprocess] WARNING: no UNIT instruction in ${ctx.name}.ins — SHELXT 2018+ aborts with "Bad or missing UNIT" (no .res will be produced). Fix: add the unit-cell composition (counts per element of the FULL cell, order matching SFAC if present) via crystal_menu analysis → ins_edit {op:"add", name:"UNIT", args:"<counts>"}, or supply a .ins that contains UNIT, then re-run solve.`
}

/** 电子衍射区制提示（真实事故 TPB_1048 p-misc-ed-factors-unit-nav #1）：CELL 行首数是波长，
 *  <0.1 Å 即电子衍射（MicroED 常见 ~0.02 Å）。符号形 SFAC 让 SHELXL 静默使用 X 射线中性
 *  原子散射因子——对电子衍射是错误物理且无任何警告。只提示事实 + 修复路径，不拦运行。 */
export async function warnEdRegime(ctx: Kctx): Promise<string | null> {
  const insPath = join(ctx.tempDir, ctx.name + '.ins')
  let content: string
  try { content = await readFile(insPath, 'utf-8') } catch { return null }
  const m = /^\s*CELL\s+(\S+)/m.exec(content)
  const wavelength = m ? parseFloat(m[1]) : NaN
  if (!Number.isFinite(wavelength) || wavelength <= 0 || wavelength >= 0.1) return null
  return `[ed] CELL wavelength ${wavelength} Å < 0.1 Å — electron-diffraction regime (MicroED). With symbolic SFAC entries SHELXL silently uses X-ray neutral-atom form factors, which is the wrong physics for electrons and yields biased models/R1. Fix: replace SFAC with ED scattering-factor coefficient rows (e.g. Peng 1999 or Doyle-Turner 4-Gaussian, 9 coefficients per element), or confirm the X-ray-factor choice deliberately.`
}

/** 在 tempDir 运行 SHELX（SHELX 用基名而非全名），读回 .lst/.res 指标。
 * @param maxCycles SHELXL 精修轮数（此前收下后从不使用——菜单 "Refine n cycles" 完全无效）。
 *   非 null 时改写 .ins 的 L.S. n（移除旧 L.S. 行，插入 END 前）。
 * @param collectOpts 透传给 collectResults（如 SHELXT 择手 hand）。
 * @param insSource prepareWorkspaceEx 报告的模型来源（modelInput 回显用）。 */
export async function runShelx(ctx: Kctx, kind: ShelxProgram, maxCycles?: number, collectOpts: { hand?: 'a' | 'b' | 'auto' } = {}, insSource = 'dataDir'): Promise<RunResult> {
  const exe = await resolveShelx(ctx, kind)
  const base = ctx.name
  // 运行前预处理 .ins（补 HKLF/ACTA/END/MOLE，OLEX2 do_run 依赖补齐）
  const added = await preprocessIns(ctx, kind)
  const msgs: string[] = []
  if (added.length) msgs.push(`[preprocess] added instructions: ${added.join(', ')}`)
  const unitWarn = await warnMissingUnit(ctx, kind)
  if (unitWarn) msgs.push(unitWarn)
  const edWarn = await warnEdRegime(ctx)
  if (edWarn) msgs.push(edWarn)
  // 模型输入回显（p-refinen-input-clobbering 建议 #2）：让调用方能核对跑的是哪份模型
  const modelInput = await echoModelInput(ctx, insSource)
  if (modelInput) {
    msgs.push(`[model] source=${modelInput.source}; sha1=${modelInput.hash}; ${modelInput.atomCount} model atoms${modelInput.titl ? `; TITL="${modelInput.titl}"` : ''}`)
  }
  if (kind === 'xl' && maxCycles != null && Number.isFinite(maxCycles) && maxCycles > 0) {
    const cyclesMsg = await setLeastSquaresCycles(ctx, Math.floor(maxCycles))
    if (cyclesMsg) msgs.push(cyclesMsg)
  }
  // 输入体检：致命构造直接拒绝运行（不浪费一次 SHELX 调用，也不让"0 字节 .res"的假失败
  // 混进结果）。放在 preprocess 之后——补出来的 HKLF/END/MOLE 本身也可能引入问题。
  const pre = await preflightIns(ctx, kind)
  if (!pre.ok) {
    // abortReason 带上第一条致命构造（含 SHELXL 会打的原始错误串），调用方的
    // "Refinement aborted: …" 消息因此仍能一眼看出是哪类错误。
    return {
      success: false,
      metrics: {},
      products: [],
      messages: [...msgs, pre.message!],
      abortReason: pre.reason,
    } as RunResult
  }
  const args: string[] = [base]
  try {
    // SHELX 在 cwd=tempDir 执行，读 base.ins + base.hkl，写 base.lst/res。
    // 手工包一层以登记子进程（SIGINT 时可统一杀掉）。
    await new Promise<void>((resolveP, rejectP) => {
      const child = execFile(exe, args, { cwd: ctx.tempDir, maxBuffer: 10 * 1024 * 1024, timeout: 120000 }, (err) => {
        if (err) rejectP(err)
        else resolveP()
      })
      runningChildren.add(child)
      child.once('exit', () => runningChildren.delete(child))
    })
  } catch (e) {
    msgs.push(`shelx process error: ${(e as Error).message}`)
  }
  const res = await collectResults(ctx, { ...collectOpts, program: kind })
  res.messages = [...msgs, ...res.messages]
  if (modelInput) res.modelInput = modelInput
  return res
}

/** 改写 temp .ins 的最小二乘轮数。
 *
 * 位置纪律（真实事故 TPB_1048 llm-note (b)）：必须位于 HKLF（数据声明行）之前才被
 * SHELXL 读取——旧实现把 `L.S. n` 插在 END 前（即 HKLF 之后），首轮精修实际 0 圈。
 * 无 HKLF 行时退回 END 前。
 *
 * **ACTA 互斥**（实测 2026-12-11，真实收敛模型 cu-btb-chem47.res）：
 *   - `ACTA` + `CGLS n`  → `** CGLS incompatible with ACTA **`，0 字节 .res
 *   - `ACTA` + 无 L.S.   → `** L.S. 0 incompatible with ACTA **`，0 字节 .res
 *   - `ACTA` + `L.S. n`  → 正常，12 圈、.res + .cif 都产出
 * 所以文件里一旦有 ACTA（Olex2 导出的 .res 常带，`ensureActa` 也会补），必须用全矩阵
 * `L.S.`。Olex2 自己从不改写这两条指令（只是原样保留），因此永远不会踩到这个冲突。
 * 返回描述性消息（无 .ins 时返回 null）。导出仅供单测。 */
export async function setLeastSquaresCycles(ctx: Kctx, n: number): Promise<string | null> {
  const insPath = join(ctx.tempDir, ctx.name + '.ins')
  let content: string
  try { content = await readFile(insPath, 'utf-8') } catch { return null }
  const all = content.split(/\r?\n/)
  const hasActa = all.some((l) => /^\s*ACTA\b/i.test(l))
  const lines = all.filter((l) => l.trim() && !/^\s*(L\.S\.|CGLS)/i.test(l))
  const directive = hasActa ? `L.S. ${n}` : `CGLS ${n}`
  const hklfIdx = lines.findIndex((l) => /^\s*HKLF/i.test(l))
  if (hklfIdx >= 0) lines.splice(hklfIdx, 0, directive)
  else insertBeforeEnd(lines, directive)
  await writeFile(insPath, lines.join('\n') + '\n', 'utf-8')
  return hasActa
    ? `[preprocess] L.S. ${n} (ACTA present → full-matrix L.S. required: SHELXL aborts "CGLS incompatible with ACTA"; placed before HKLF)`
    : `[preprocess] CGLS ${n} (requested cycles; placed before HKLF — deprecated "L.S. before END" placement was after the data declaration and ignored by SHELXL)`
}

/**
 * solve→refine 模型交接（审核报告 §4.1）：solve 后 temp 的 .res 才是解出的模型，
 * .ins 仍是原始求解输入（TREF、无原子）。此时直接 refine 会精修原始输入，
 * 且 collect 会用产出覆盖 temp 的 .res（解出的模型被静默销毁的假成功路径）。
 * 本函数在 .ins 无非 Q 原子而 .res 有时，把 .res 提升为 .ins（剥 TREF 求解指令）。
 * @returns 提升描述消息；无需提升时返回 null。
 */
export async function promoteResToIns(ctx: Kctx): Promise<string | null> {
  const insPath = join(ctx.tempDir, ctx.name + '.ins')
  const resPath = join(ctx.tempDir, ctx.name + '.res')
  let insText: string
  let resText: string
  try {
    insText = await readFile(insPath, 'utf-8')
    resText = await readFile(resPath, 'utf-8')
  } catch { return null }
  const countNonQ = (text: string) => {
    try {
      const { model } = parseIns(text)
      return model.atoms.filter((a) => !a.isQpeak).length
    } catch { return -1 }
  }
  const insAtoms = countNonQ(insText)
  const resAtoms = countNonQ(resText)
  if (insAtoms > 0 || resAtoms <= 0) return null
  // 标准 .res→.ins promote：剥 TREF（求解指令，SHELXL 不识别为有效精修指令），
  // 其余（原子/批次/约束/HKLF/UNIT）原样保留；ACTA/END 由 preprocessIns 补齐。
  const promoted = resText.split(/\r?\n/)
    .filter((l) => !l.trim().toUpperCase().startsWith('TREF'))
    .join('\n')
  await writeFile(insPath, promoted, 'utf-8')
  return `[refine] promoted solved model ${ctx.name}.res → ${ctx.name}.ins (${resAtoms} atoms; input .ins had ${insAtoms === 0 ? 'no' : insAtoms} atoms, it was the pre-solution input) — refining the solved model, not the original input`
}

/**
 * 确保 .ins 含 ACTA 并重跑 SHELXL 生成最终 CIF（CIF 是待 CHECK 的最终产品，
 * 只在需要时生成一次，不在解单晶循环每轮生成）。返回是否补写了 ACTA。
 * ACTA 插入在 END 行之前（SHELX 以 END 终止指令读取，追加到 END 后无效）。
 */
export async function ensureActa(ctx: Kctx): Promise<string[]> {
  const insPath = join(ctx.tempDir, ctx.name + '.ins')
  const added: string[] = []
  let content: string
  try { content = await readFile(insPath, 'utf-8') } catch { return added }
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0)
  if (!lines.some((l) => l.toUpperCase().startsWith('ACTA'))) {
    insertBeforeEnd(lines, 'ACTA')
    await writeFile(insPath, lines.join('\n') + '\n', 'utf-8')
    added.push('ACTA')
  }
  return added
}

/** 本机 shelxl 不写 .cif 时给 LLM 的指引（审核报告 §3.4b：实测本机 shelxl 2019/3
 * multi-CPU（crystal-mcp/bin 与 OLEX2 自带两个构建）ACTA 位置正确也只产 .fcf 不产 .cif；
 * OLEX2 GUI 的 CIF 由其内部生成器产出，不经 ACTA。）。 */
const CIF_NOT_GENERATED_GUIDANCE =
  'shelxl finished but no .cif was written. Verified on this machine: the bundled shelxl 2019/3 multi-CPU builds (crystal-mcp/bin and OLEX2) process ACTA (writes .fcf, lst shows "CIF, tables") yet never emit the .cif file. Options: (1) refine with a shelxl build that writes ACTA CIFs (official single-thread Linux/Windows build), or (2) generate the CIF with an external tool (e.g. OLEX2 GUI CIF editor or PLATON "CALC CIF") and place it next to the .res as <name>.cif, then retry checkcif.'

// ---------- SHELXT 双手解（docs/48 HIGH-1 修复） ----------

/** SHELXT 双手解摘要（来自 .lxt 末尾对照表：R1 Rweak Alpha SysAbs Orientation SG [Flack_x] File Formula） */
export interface ShelxtHand {
  hand: 'a' | 'b'
  /** 文件基名（<base>_a / <base>_b） */
  file: string
  r1?: number
  spaceGroup?: string
  flackX?: number
  formula?: string
}

/**
 * 解析 .lxt 末尾的双手解对照表。SHELXT 对每个候选解输出一行：
 * `R1 Rweak Alpha SysAbs <orientation...> <SG> [Flack_x] <base>_a <formula...>`
 * Flack_x 列可为空（中心对称空间群无绝对构型）。容错：orientation 含空格、
 * formula 含空格（按 File 令牌切分左右两侧解析）。
 */
export function parseShelxtHands(lxt: string, base: string): ShelxtHand[] {
  const hands: ShelxtHand[] = []
  const lines = lxt.split(/\r?\n/)
  const headerIdx = lines.findIndex((l) => /R1\s+Rweak\s+Alpha\s+SysAbs/.test(l) && /File/.test(l) && /Formula/.test(l))
  if (headerIdx < 0) return hands
  for (const line of lines.slice(headerIdx + 1)) {
    const t = line.trim()
    if (!t) { if (hands.length > 0) break; continue }
    // 行形如 "R1 Rweak Alpha SysAbs <orientation…> <SG> [Flack] <base>_a <formula…>"：
    // 文件令牌（<base>_a/_b）在行中而非行首，用 includes 检测
    const tokenA = `${base}_a`
    const tokenB = `${base}_b`
    const hand = t.includes(tokenA) ? 'a' : t.includes(tokenB) ? 'b' : null
    if (!hand) { if (hands.length > 0) break; continue }
    const fileToken = `${base}_${hand}`
    const fileIdx = line.indexOf(fileToken)
    const left = line.slice(0, fileIdx).trim().split(/\s+/)
    const r1 = parseFloat(left[0])
    // 左侧尾部：… <SG> [Flack]；Flack 为纯数字，缺省时最后令牌即 SG
    let flackX: number | undefined
    let sg = left[left.length - 1]
    if (/^-?[\d.]+$/.test(sg) && left.length >= 2) { flackX = parseFloat(sg); sg = left[left.length - 2] }
    const formula = line.slice(fileIdx + fileToken.length).trim() || undefined
    hands.push({
      hand,
      file: fileToken,
      r1: Number.isFinite(r1) ? r1 : undefined,
      spaceGroup: sg,
      flackX,
      formula,
    })
    if (hands.length >= 2) break
  }
  return hands
}

/**
 * 择手规则（docs/49 §6.2：程序给数据 + 默认值，LLM 可用 inputs.hand 覆盖拍板）：
 * ① 双手都给出 Flack_x（非中心对称，绝对构型可判）→ 取 |Flack| 最小（≈0 为正确手）；
 * ② 否则（如中心对称的双手空间群候选）→ 取低 R1（SHELXT 自身的主质量指标）；
 * ③ 无任何指标 → 回退 A。择手仅是程序默认值，LLM 可依化学式/空间群复核并用 inputs.hand 否决。
 */
export function selectShelxtHand(hands: ShelxtHand[]): { pick: ShelxtHand | null; reason: string } {
  if (hands.length === 0) return { pick: null, reason: 'no hand table parsed; defaulting to A' }
  const withFlack = hands.filter((h) => h.flackX != null)
  if (withFlack.length >= 2) {
    const pick = withFlack.reduce((m, h) => (Math.abs(h.flackX!) < Math.abs(m.flackX!) ? h : m))
    return { pick, reason: `|Flack_x| closest to 0 (${pick.flackX}) — absolute structure` }
  }
  const withR1 = hands.filter((h) => h.r1 != null)
  if (withR1.length) {
    const pick = withR1.reduce((m, h) => (h.r1! < m.r1! ? h : m))
    return { pick, reason: `lower R1 (${pick.r1})` }
  }
  return { pick: hands[0], reason: 'no usable metrics; defaulting to first hand' }
}

/** 单手的解读标注（数据侧 provenance，docs/49 §3.3）：Flack≈0.5 无绝对结构信息；
 * 中心对称空间群的 Flack 无意义。返回空数组 = 无需标注。 */
export function handNotes(h: ShelxtHand): string[] {
  const notes: string[] = []
  if (h.flackX != null && Math.abs(h.flackX - 0.5) <= 0.15) {
    notes.push(`Flack_x=${h.flackX} is near 0.5 — this dataset carries no absolute-structure information (random value), so this column does not favor either hand`)
  }
  if (h.spaceGroup && isCentrosymmetricSpaceGroupName(h.spaceGroup) === true) {
    notes.push(`space group ${h.spaceGroup} is centrosymmetric — absolute structure is undefined, Flack_x does not apply`)
  }
  return notes
}

/** 双手对照的观察（中性比较，非择手判断）：两手化学式/空间群不同时如实指出——
 * 这类差异是化学层面的信号，指标（R1/Flack）层面的程序择手不评判化学。 */
export function handComparisonNotes(hands: ShelxtHand[]): string[] {
  if (hands.length < 2) return []
  const notes: string[] = []
  const [a, b] = hands
  if (a.formula != null && b.formula != null && a.formula !== b.formula) {
    notes.push(`hands differ in formula (A: ${a.formula} vs B: ${b.formula}) — chemically different models`)
  }
  if (a.spaceGroup != null && b.spaceGroup != null && a.spaceGroup !== b.spaceGroup) {
    notes.push(`hands differ in space group (A: ${a.spaceGroup} vs B: ${b.spaceGroup})`)
  }
  return notes
}

// ---------- collectResults（RunPrg.doFileResInsMagic：拷回产物 + 读指标） ----------

/** 从 temp 拷回 .res/.lst/.cif 到 outDir，并解析 .lst 指标、.res 原子数/空间群。
 * 若需要 CIF（最终产品）但 temp 无 .cif（因每轮不补 ACTA），则此处补 ACTA 并重跑一次 SHELXL 生成。
 * @param opts.hand SHELXT 双手择手（docs/49 §6.2）：'a'|'b' 由调用方拍板；'auto'（默认）由
 *   程序按可解释规则给默认值——两手数据全部回传，LLM 随时可用 inputs.hand 重新择手。
 * @param opts.program 实际运行的程序（'xl' 时启用 .lst 致命中止检测，见 parseLstHealth）。
 */
export async function collectResults(ctx: Kctx, opts: { wantCif?: boolean; hand?: 'a' | 'b' | 'auto'; program?: ShelxProgram } = {}): Promise<RunResult> {
  const outDir = ctx.outDir ?? ctx.dataDir
  const products: string[] = []
  const msgs: string[] = []
  // 需要 CIF 但缺失 → 补 ACTA 重跑生成（避免每轮产 CIF，仅在最终收结果时）。
  // 重跑后必须校验 .cif 真实落盘；本机 shelxl 构建不写 ACTA CIF（实测），缺失时给带指引的
  // 明确错误而不是静默吞掉——否则 checkcif 端到端永远断在第一步还查不到原因。
  const hasCif = () => stat(join(ctx.tempDir, ctx.name + '.cif')).then(() => true).catch(() => false)
  if (opts.wantCif && !(await hasCif())) {
    const added = await ensureActa(ctx)
    if (added.length) {
      await runShelx(ctx, 'xl')
      msgs.push(`[collect] added ACTA (before END) to generate final CIF`)
    }
    if (!(await hasCif())) {
      msgs.push(`[collect] CIF NOT generated — ${CIF_NOT_GENERATED_GUIDANCE}`)
    }
  }
  const exts = ['res', 'lst', 'cif', 'fcf', 'mat', 'pdb']
  for (const e of exts) {
    const src = join(ctx.tempDir, baseWrapped() + '.' + e)
    const dst = join(outDir, ctx.name + '.' + e)
    try {
      await copyFile(src, dst)
      products.push(dst)
    } catch { /* 产物可能未生成 */ }
  }
  // SHELXT 双手解恢复（docs/48 HIGH-1 修复）：SHELXT 产出 <name>_a/_b.res + <name>.lxt
  // 而非 <name>.res —— 旧收集器不识别该命名，导致 solve_xt 跑完必报 success=false 且静默。
  // 触发条件 = SHELXT 痕迹（.lxt / 任一手 .res）存在且比 <name>.res 新（幂等；
  // 同一 temp 后续跑 SHELXS 会重写 .res，旧痕迹不会误触发覆盖）。
  let handsOut: RunResult['hands'] | undefined
  let handSelection: RunResult['handSelection'] | undefined
  {
    const mtimeOf = async (p: string): Promise<number> => { try { return (await stat(p)).mtimeMs } catch { return NaN } }
    const resTime = await mtimeOf(join(ctx.tempDir, baseWrapped() + '.res'))
    const lxtTime = await mtimeOf(join(ctx.tempDir, baseWrapped() + '.lxt'))
    const handTime = Math.max(await mtimeOf(join(ctx.tempDir, baseWrapped() + '_a.res')), await mtimeOf(join(ctx.tempDir, baseWrapped() + '_b.res')))
    const shelxtTrace = isFinite(lxtTime) || isFinite(handTime)
    const fresherThanRes = !isFinite(resTime) || lxtTime > resTime || handTime > resTime
    if (shelxtTrace && fresherThanRes) {
      const lxt = await readFile(join(ctx.tempDir, baseWrapped() + '.lxt'), 'utf-8').catch(() => null)
      const handRes = {
        a: await readFile(join(ctx.tempDir, baseWrapped() + '_a.res'), 'utf-8').catch(() => null),
        b: await readFile(join(ctx.tempDir, baseWrapped() + '_b.res'), 'utf-8').catch(() => null),
      }
      // 1) .lxt 日志与双手 .res 都拷回 outDir（保留双手供化学复核）
      if (lxt != null) {
        const lxtDst = join(outDir, ctx.name + '.lxt')
        await writeFile(lxtDst, lxt, 'utf-8').catch(() => {})
        products.push(lxtDst)
      }
      for (const [h, content] of [['a', handRes.a], ['b', handRes.b]] as const) {
        if (content == null) continue
        const dst = join(outDir, `${ctx.name}_${h}.res`)
        await writeFile(dst, content, 'utf-8').catch(() => {})
        products.push(dst)
      }
      // 2) 解析对照表 + 择手，把选定手规整为 <name>.res（temp 与 outDir 各一份，
      //    使后续结构分析/refine/collect 的既有 <name>.res 读取路径全部生效）。
      //    docs/49 §6.2：择手参数化——requested='a'|'b' 时按调用方拍板；'auto' 时程序按
      //    可解释规则给默认值，且两手数据（含 Flack 标注）全部披露。
      //    只把「.res 文件在手」的手纳入可选（表里解析到但文件缺失的手不可选）。
      const hands = lxt != null ? parseShelxtHands(lxt, baseWrapped()) : []
      const available = hands.filter((h) => handRes[h.hand] != null)
      const requested = opts.hand ?? 'auto'
      let pick: ShelxtHand | null = null
      let reason = ''
      const comparisonNotes = handComparisonNotes(available)
      if (requested !== 'auto') {
        pick = available.find((h) => h.hand === requested) ?? null
        if (pick) {
          reason = `requested via inputs.hand='${requested}' (caller decision)`
        } else {
          // 请求的手不在场（表里没有 / 该手 .res 缺失）→ 回退 auto 并如实披露两段原因
          const auto = selectShelxtHand(available)
          pick = auto.pick
          reason = `requested hand '${requested}' not present in hand table; fell back to auto rule: ${auto.reason}`
        }
      }
      if (!pick) {
        const auto = selectShelxtHand(available)
        pick = auto.pick
        reason = `auto rule: ${auto.reason}`
      }
      const chosenContent = pick ? handRes[pick.hand] : handRes.a ?? handRes.b
      if (chosenContent != null) {
        const chosenHand = pick?.hand ?? (handRes.a != null ? 'a' : 'b')
        await writeFile(join(ctx.tempDir, baseWrapped() + '.res'), chosenContent, 'utf-8')
        const dst = join(outDir, ctx.name + '.res')
        await writeFile(dst, chosenContent, 'utf-8')
        products.push(dst)
        // 数据通道：双手对照表（含单手解读标注），不加结论词
        const table = hands.map((h) => {
          const notes = handNotes(h)
          const line = `${h.hand.toUpperCase()} R1=${h.r1 ?? '?'} ${h.spaceGroup ?? '?'}${h.flackX != null ? ` Flack=${h.flackX}` : ''}${h.formula ? ` (${h.formula})` : ''}`
          return notes.length ? `${line} [${notes.join('; ')}]` : line
        }).join(' | ')
        msgs.push(`[shelxt] hand table: ${table || '(hand table not parsed)'}`)
        if (comparisonNotes.length) msgs.push(`[shelxt] hand comparison: ${comparisonNotes.join('; ')}`)
        // 择手记录：requested 来源 + 规则原文（verdict 通道；LLM 可用 inputs.hand 覆盖）
        msgs.push(`[shelxt] selected hand ${chosenHand.toUpperCase()} as ${ctx.name}.res (hand=${requested}, ${reason}); both hands kept as ${ctx.name}_a.res / ${ctx.name}_b.res; override with inputs.hand='a'|'b' if chemistry review prefers the other`)
        handSelection = { requested, picked: pick?.hand ?? chosenHand, rule: reason, comparisonNotes }
        handsOut = hands.map((h) => ({ ...h, notes: handNotes(h) }))
      }
    }
  }
  // 读指标。atomCount 用 parseIns 口径（非 Q 峰原子；docs/49 §3.4：旧正则会把 CELL/UNIT
  // 等指令行一起计入，且与 analyzeStructure 计数不一致——两套口径并存零解释）。空间群除
  // LATT 编码原文外，尽量给识别出的 HM 名（docs/49 §4.2："LATT -2" 不是空间群名）。
  let metrics: RunResult['metrics'] = {}
  let atomCount: number | undefined
  let qpeakCount: number | undefined
  let spaceGroup: string | undefined
  let spaceGroupHM: string | undefined
  let lstHealth: LstHealth | undefined
  try {
    const lst = await readFile(join(outDir, ctx.name + '.lst'), 'utf-8')
    metrics = parseLstMetrics(lst)
    const r1 = /R1\s*[:=]\s*([0-9.]+)/i.exec(lst)?.[1]
    if (r1) metrics = { ...metrics, r1: parseFloat(r1) }
    // 致命中止检测（仅 SHELXL；真实事故 p-shelxl-abort-reported-success）：SHELXL 遇致命
    // 输入错误（>80 列、DELU 误用 ">" 等）直接中止——.lst 只有 `** ... **` 横幅、0 个精修圈，
    // 旧逻辑却因 .res 存在而报 success:true "Refinement converged: R1=n/a"，还把 LATT 回退
    // 误报成 sg=P-1。这里先做健康解析，下方据此改判 + 抑制空间群名。
    if (opts.program === 'xl') lstHealth = parseLstHealth(lst)
  } catch { /* no lst */ }
  try {
    const res = await readFile(join(outDir, ctx.name + '.res'), 'utf-8')
    const { model } = parseIns(res)
    atomCount = model.atoms.filter((a) => !a.isQpeak).length
    qpeakCount = model.atoms.filter((a) => a.isQpeak).length
    spaceGroup = /LATT\s+(-?\d+)/.exec(res)?.[1] ? `LATT ${/LATT\s+(-?\d+)/.exec(res)![1]}` : undefined
    // HM 名识别是 best-effort 润饰：表加载失败绝不拖垮结果收集（e2e 实测教训）
    try {
      const sg = identifySpaceGroup(res)
      if (sg) spaceGroupHM = `${sg.name} (#${sg.number})`
    } catch { /* 表不可用时保持 LATT 编码原文 */ }
  } catch { /* no res */ }
  const aborted = lstHealth?.aborted === true
  const out: RunResult = { success: products.some((p) => p.endsWith('.res')) && !aborted, metrics, atomCount, qpeakCount, spaceGroup, products, messages: msgs }
  if (spaceGroupHM && !aborted) out.spaceGroupHM = spaceGroupHM
  if (lstHealth && lstHealth.banners.length) {
    if (aborted) {
      // 中止：失败必须响亮——message/abortReason 用 SHELXL 原始错误行，不产空间群名
      const reason = lstHealth.banners.join(' | ')
      out.abortReason = reason
      out.messages.push(`[shelxl] ABORTED — no least-squares cycle ran. SHELXL errors: ${reason}`)
      out.messages.push('[shelxl] The .res is the input echo, NOT a refined model; fix the .ins (keep instruction lines ≤80 chars, no ">" atom ranges in DELU/SIMU) and re-run refine.')
    } else {
      // 非致命警告横幅：继续披露，不改变 success
      out.messages.push(`[shelxl] warnings: ${lstHealth.banners.join(' | ')}`)
    }
  }
  // 指标解读提示（p-misc-ed-factors-unit-nav #4）：GooF≪1 且 R1 高的组合在 ED 数据
  // （σ 偏大）常见，易被误读为"欠拟合"。只陈述统计事实，不替 LLM 下结论。
  const { r1, goof } = out.metrics
  if (r1 != null && goof != null && goof < 0.6 && r1 > 0.15) {
    out.messages.push(`[metrics] GooF=${goof} ≪ 1 together with a high R1=${r1} usually means the σ(I) estimates are inflated (typical for ED data reduced by CrysAlisPro), not that the model is under-refined — R1/wR2 are the more stable quality indicators here`)
  }
  if (handsOut) out.hands = handsOut
  if (handSelection) out.handSelection = handSelection
  return out

  function baseWrapped() { return ctx.name }
}

// ---------- refine（RunRefinementPrg.run 全流程） ----------

export interface RefineOptions {
  maxCycles?: number
  maxPeaks?: number
  preMacro?: string   // run_pre_run_macro（可选，执行前串命令）
  /** 显式模型文本：直接作为本次精修的 .ins（跳过 dataDir 副本）——A/B 变体、批量变体、
   *  迭代化学重建的输入通道（真实事故 p-refinen-input-clobbering：改任务目录 .ins 再 refine
   *  会被 dataDir 副本静默覆盖）。 */
  insText?: string
  /** 显式模型文件路径：拷入 temp 作为本次精修的 .ins（.hkl 仍取 dataDir）。 */
  insPath?: string
}

/** 精修全流程：prepareWorkspace（可携显式模型）→ 模型交接（.res→.ins promote）→ runShelx（含 cycles）
 * → collectResults（对应 RunPrg.do_refine）。 */
export async function refine(ctx: Kctx, opts: RefineOptions = {}): Promise<RunResult> {
  const msgs: string[] = []
  const prep = await prepareWorkspaceEx(ctx, { insText: opts.insText, insPath: opts.insPath })
  msgs.push(...prep.warnings)
  // pre-run macro（对应 run_pre_run_macro，可为空）。headless 语义：仅记录，不解释执行。
  if (opts.preMacro) msgs.push(`[pre_macro] ${opts.preMacro} (logged only — headless refine does not interpret macros)`)
  const promoted = await promoteResToIns(ctx)
  if (promoted) msgs.push(promoted)
  const res = await runShelx(ctx, 'xl', opts.maxCycles, {}, prep.insSource)
  res.messages = [...msgs, ...res.messages]
  return res
}

// ---------- solve（RunSolutionPrg.run 全流程） ----------

/**
 * 求解流程：prepareWorkspace → runShelx(kind) → collectResults（对应 RunSolutionPrg）。
 * @param opts.program 求解程序：'shelxt'（dual-space）/ 'shelxs'（direct methods）/
 *   'xs'（等价 shelxs）。默认 SHELXT。程序选择与好坏评价无关（docs/49 §6.4：标签只写机制事实）。
 * @param opts.hand SHELXT 双手择手：'a'|'b'（调用方拍板）| 'auto'（程序规则默认值）。
 */
export async function solve(ctx: Kctx, opts: { program?: 'shelxt' | 'shelxs' | 'xs'; hand?: 'a' | 'b' | 'auto'; insText?: string; insPath?: string } = {}): Promise<RunResult> {
  const msgs: string[] = []
  // insText/insPath 允许显式指定输入（接续项目时 ins_build 会把重建结果写成 `<name>_rebuilt.ins`，
  // 原件保持不动；不传的话 prep 只会拷贝 dataDir 里那份旧的 `.ins`，于是又用错输入求解）。
  const prep = await prepareWorkspaceEx(ctx, { insText: opts.insText, insPath: opts.insPath })
  msgs.push(...prep.warnings)
  // 归一化：'xs'/'shelxs' 都走 shelxs.exe；'shelxt' 走 shelxt.exe。
  const kind: ShelxProgram = opts.program === 'shelxt' ? 'shelxt' : 'xs'
  const res = await runShelx(ctx, kind, undefined, { hand: opts.hand }, prep.insSource)
  res.messages = [...msgs, ...res.messages]
  return res
}
