/**
 * 调用治理层·SHELX 命令行适配器（headless 路径核心）。
 *
 * 方向（与 docs/05 一致）：不驱动 OLEX2 GUI，而是调用命令行 shelxl/shelxt。
 * 核心：把「看 returncode / 听 LLM 说」升级为「多重证据谱系验证」——
 * success 必须由 returncode + .lst（Solution found/R1）+ .res（原子数/空间群）
 * 三者齐全决定，绝不单看 returncode，也绝不由 LLM 口头判断。
 *
 * 精修/求解均走命令行（shelxl.exe / shelxt.exe），不重写。本模块实现
 * 「如何调用 + 如何判定成功 + 失败时给可操作的修复提示 + 80 列格式化兜底」。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const execFileAsync = promisify(execFile)

/** 统一的程序调用返回结构（调用治理层 §4） */
export interface VerifiedResult {
  program: string
  success: boolean
  verifiedBy: {
    returncode?: number
    lst?: string       // 证据片段
    res?: string
    atomCount?: number
    spaceGroup?: string
  }
  metrics?: {
    r1?: number
    wR2?: number
    goof?: number
    shiftSigma?: number
  }
  cost?: { elapsedMs?: number }
  fallbackUsed?: boolean
  repairHints?: string[]
}

/** 从 .lst 提取精修指标（R1 / wR2 / GooF / shift·esd） */
export function parseLstMetrics(lst: string): {
  r1?: number
  wR2?: number
  goof?: number
  shiftSigma?: number
} {
  const r1 = num(lst, /R1\s*[:=]\s*([0-9.]+)/i)
  const wR2 = num(lst, /wR2\s*[:=]\s*([0-9.]+)/i)
  const goof = num(lst, /GooF?\s*[:=]\s*([0-9.]+)/i)
  // SHELLX .lst 常见 "Shift/EsD" 或 "Shift / Su"；两种都覆盖
  const shift = num(lst, /Shift\s*[/\\]\s*(?:EsD|Su|Esd)\s*[:=]?\s*([0-9.]+)/i)
  return { r1, wR2, goof, shiftSigma: shift }
}

// ---------- SHELXL 致命输入错误检测（真实事故 TPB_1048 p-shelxl-abort-reported-success） ----------
//
// SHELXL 遇到致命输入错误（>80 列指令、DELU 误用 ">" 范围等）直接中止，.lst 里只有
// `** ... **` 错误横幅、无任何精修圈。旧 collectResults 只看 .res 是否存在 → 把中止包装成
// success:true 的 "Refinement converged: R1=n/a …"，且 LATT 回退把空间群误报成 P-1。
// 判据：SHELXL 每跑一圈都写一行 "Least-squares cycle"；0 圈 = 没精修过 = 中止。

export interface LstHealth {
  /** true = SHELXL 一个精修圈都没跑（致命中止） */
  aborted: boolean
  /** `** ... **` 横幅原文（去重；aborted 时为致命错误，否则为非致命警告） */
  banners: string[]
  /** 检测到的最小二乘圈数（0 = 无精修发生） */
  cycles: number
}

/** 解析 SHELXL .lst 的健康信号：`** ... **` 错误/警告横幅 + "Least-squares cycle" 圈数。 */
export function parseLstHealth(lst: string): LstHealth {
  const lines = lst.split(/\r?\n/)
  const banners: string[] = []
  const seen = new Set<string>()
  let cycles = 0
  for (const raw of lines) {
    const t = raw.trim()
    const banner = /^\*\*(.+)\*\*\s*$/.exec(t)
    if (banner) {
      const msg = banner[1].trim()
      const key = msg.replace(/\s+/g, ' ').toUpperCase()
      if (!seen.has(key)) { seen.add(key); banners.push(msg) }
      continue
    }
    if (/least.squares cycle/i.test(t)) cycles++
  }
  return { aborted: cycles === 0, banners, cycles }
}

/** SHELXL `.lst` BOND 段解析：键长/键角（含 esd）。
 * SHELXL 精修每轮用 `BOND` 指令输出权威几何（带标准偏差、含对称等价），
 * 插件应复用而非从坐标重算（避免重复造轮子）。 */
export interface LstBond {
  center: string            // 中心原子（如 Cu1A^a）
  neighbor: string          // 配位原子（如 O003_$2）
  distance: number
  distEsd: number
  angles: { angle: number; esd: number }[]
}

export function parseLstGeometry(lst: string): LstBond[] {
  const bonds: LstBond[] = []
  const lines = lst.split(/\r?\n/)
  let center: string | null = null
  let inBond = false
  for (const raw of lines) {
    const line = raw.trimEnd()
    const t = line.trim()
    // BOND 段起始
    if (/^Bond lengths and angles/.test(t)) { inBond = true; continue }
    if (!inBond) continue
    // 段结束（下一个主段落：空行后出现非键长/键角的内容）
    if (/^$/.test(t)) continue
    if (/^(Structure factor|Bond angles|Atomic coordinates|Anisotropic)/.test(t)) { inBond = false; continue }
    // 中心原子行：`  Cu1A^a -        Distance        Angles`
    const centerM = t.match(/^([A-Z][A-Za-z0-9^_-]*)\s+-\s+Distance\s+Angles/)
    if (centerM) { center = centerM[1]; continue }
    // 新中心行（下一原子）：`  Cu1B^b -        Distance` 或键行
    const nextCenter = t.match(/^([A-Z][A-Za-z0-9^_-]*)\s+-\s+Distance/)
    if (nextCenter) { center = nextCenter[1]; continue }
    if (center === null) continue
    // 配位原子行：`  O003_$2   1.9701 (0.0025)   92.51 (0.16) ...`
    const row = t.match(/^([A-Z][A-Za-z0-9^_$]*)\s+([0-9.]+)\s+\(([0-9.]+)\)\s*(.*)$/)
    if (row) {
      const angles: { angle: number; esd: number }[] = []
      const rest = row[4]
      const am = rest.matchAll(/([0-9.]+)\s+\(([0-9.]+)\)/g)
      for (const a of am) angles.push({ angle: Number(a[1]), esd: Number(a[2]) })
      bonds.push({
        center,
        neighbor: row[1],
        distance: Number(row[2]),
        distEsd: Number(row[3]),
        angles,
      })
      continue
    }
  }
  return bonds
}

/** 从 .lst 判断 SHELXT/SHELXD 是否「找到解」 */
export function lstSaysSolution(lst: string): boolean {
  return /Solution\s+found/i.test(lst) || /\bR1\b\s*[:,=]/i.test(lst)
}

/** 从 .res 提取原子数与空间群（原子行 = 元素符号开头，排除指令） */
export function parseRes(res: string): { atomCount: number; spaceGroup?: string } {
  const atoms = res.split('\n').filter((line) => {
    const t = line.trim()
    // 原子行：元素符号开始（非指令关键词），坐标列存在
    return /^[A-Z][a-z]?\d*[A-Z]?\d*\s+\d+\s+-?\d/.test(t) &&
      !/^(CELL|LATT|SFAC|SYMM|UNIT|FVAR|END|REM|TITL|ZERR|SHEL|CFL|PATT|FMAP|SIZE|MERG)\b/i.test(t)
  })
  const cell = res.match(/CELL\s+[0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)/)
  const latt = res.match(/LATT\s+(-?\d+)/)
  return {
    atomCount: atoms.length,
    spaceGroup: latt ? `LATT ${latt[1]}` : cell ? 'P-1(supplied)' : undefined,
  }
}

/**
 * 单点判定：给定 returncode + 文件内容，给出 verified 判定。
 * 多重证据：returncode + lst(找到解/指标) + res(有原子>0 且空间群)，三者齐全才 success。
 */
export function verifyShelx(
  program: string,
  evidence: { returncode: number; lst?: string; res?: string },
): VerifiedResult {
  const { returncode, lst, res } = evidence
  const lstMetrics = lst ? parseLstMetrics(lst) : {}
  const resInfo = res ? parseRes(res) : { atomCount: 0 }

  const rcOk = returncode === 0
  const lstOk = lst ? lstSaysSolution(lst) || lstMetrics.r1 !== undefined : false
  const resOk = resInfo.atomCount > 0 && !!resInfo.spaceGroup
  const success = rcOk && lstOk && resOk

  return {
    program,
    success,
    verifiedBy: {
      returncode,
      lst: lst ? lst.trim().split('\n').slice(0, 5).join('\n') : undefined,
      res: res ? res.trim().split('\n').slice(0, 5).join('\n') : undefined,
      atomCount: resInfo.atomCount,
      spaceGroup: resInfo.spaceGroup,
    },
    metrics: lstMetrics,
    repairHints: success ? [] : collectRepairHints({ returncode, lst, res: resInfo }),
  }
}

/** 可操作的修复提示（该修什么输入，而非笼统报错） */
function collectRepairHints(evidence: {
  returncode: number
  lst?: string
  res?: { atomCount: number; spaceGroup?: string }
}): string[] {
  const hints: string[] = []
  if (evidence.returncode !== 0) hints.push('Non-zero exit: check .ins syntax (rows ≤80 cols, valid AFIX/SFAC, matching restraint atom counts).')
  if (evidence.lst && !lstSaysSolution(evidence.lst)) hints.push('No "Solution found": need longer solve strategy or data resolution too low.')
  if (evidence.res && evidence.res.atomCount === 0) hints.push('.res has no atoms: check .hkl match, starting model empty.')
  if (evidence.res && !evidence.res.spaceGroup) hints.push('Cannot determine space group: check LATT/SFAC rows and cell params.')
  return hints
}

/**
 * 真正调用 SHELX 命令（shelxl/shelxt）。
 * @returns 统一 verified 结构（多重证据判定，非单看 returncode）
 */
export async function runShelx(
  exe: 'shelxl' | 'shelxt' | 'shelxs',
  basename: string,          // 不带扩展名的 .ins 基名
  cwd: string,
  opts: { exePath?: string; timeoutMs?: number } = {},
): Promise<VerifiedResult> {
  // SHELX 用 basename 而非 .ins 全名（shelxl <basename>）
  const t0 = Date.now()
  try {
    const { stdout, stderr } = await execFileAsync(
      opts.exePath ?? exe,
      [basename],
      { cwd, timeout: opts.timeoutMs ?? 120000, maxBuffer: 10 * 1024 * 1024 },
    )
    // SHELX 输出主要在 stdout（有时在 .lst/.res 文件而非 stdout）
    const output = `${stdout ?? ''}\n${stderr ?? ''}`
    // 读 .lst / .res 文件做多重证据（更可靠）
    let lstText = output
    let resText = ''
    try { lstText = await readFile(join(cwd, basename + '.lst'), 'utf-8') } catch { /* use stdout */ }
    try { resText = await readFile(join(cwd, basename + '.res'), 'utf-8') } catch { /* no res yet */ }

    const verified = verifyShelx(exe, {
      returncode: 0,
      lst: lstText,
      res: resText || output,
    })
    verified.cost = { elapsedMs: Date.now() - t0 }
    return verified
  } catch (e) {
    // 非零退出 / 超时——仍尽力读文件做判定，避免只看 returncode
    const err = e as NodeJS.ErrnoException & { code?: string }
    let lstText = ''
    let resText = ''
    try { lstText = await readFile(join(cwd, basename + '.lst'), 'utf-8') } catch { /* ignore */ }
    try { resText = await readFile(join(cwd, basename + '.res'), 'utf-8') } catch { /* ignore */ }
    const verified = verifyShelx(exe, {
      returncode: err.code === 'ETIMEDOUT' ? -1 : (typeof err.code === 'number' ? err.code : 1),
      lst: lstText || undefined,
      res: resText || undefined,
    })
    verified.cost = { elapsedMs: Date.now() - t0 }
    verified.repairHints.unshift(`Program execution error: ${err.message}`)
    return verified
  }
}

/** 把压缩的 INS 行写成 ≤80 列（自动 '=' 续行，对应 OLEX2 HyphenateIns sz=79） */
export function ensure80Col(lines: string[]): string[] {
  const out: string[] = []
  for (const line of lines) {
    if (line.length <= 79) { out.push(line) }
    else {
      let rest = line
      while (rest.length > 79) {
        let cut = rest.lastIndexOf(' ', 79)
        if (cut < 60) cut = 79
        out.push(rest.slice(0, cut).trimEnd() + '=')
        rest = rest.slice(cut).trimStart()
      }
      out.push(rest)
    }
  }
  return out
}

function num(text: string, re: RegExp): number | undefined {
  const m = text.match(re)
  if (!m) return undefined
  const v = parseFloat(m[1])
  return Number.isFinite(v) ? v : undefined
}
