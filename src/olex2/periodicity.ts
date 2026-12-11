/**
 * periodicity.ts —— 周期性全局数据块（docs/49 §6.3，P0）。
 *
 * docs/49 §4 的诊断：模型输出把 "LATT -2"（SHELX 内部编码）当空间群名、把不对称单元
 * 原子数当全胞原子数，LLM 全程无法建立「无限周期骨架」的心智模型。本模块补上缺失的
 * *正确* 全局中间层——只报数据，不做领域断言：
 *   1. **HM 空间群识别**：从 .res/.ins 的 LATT+SYMM 操作组，对照 symmlib.xld（461 群）
 *      做操作组集合匹配 → 权威 HM 名/编号/晶系/中心化/是否中心对称。
 *   2. **对称操作列表**：匹配到表时给表内原始表达式；匹配不到时回退文件 SYMM 行。
 *   3. **每胞成分**：UNIT 指令（SHELX 权威：每胞各元素原子数）优先；无 UNIT 时对称展开
 *      现模型（可能不完整，如实标注 source）。
 *   4. **不对称单元显式标注**：模型含的是 asym unit，不是全胞——文字里直接说。
 *   5. **Z/Z′ 估算**（可选）：给了化学式才计算（Z=每胞成分/化学式；Z′ 仅当 asym 成分
 *      与化学式成整数比时可判），否则不给——不猜。
 */

import { readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseIns, type InsModel } from './ins.ts'
import { parseSymop, deriveSpaceGroupFromRes, expandSymmetry, getCenteringFor, type SpaceGroup, type Symop } from './symm.ts'
import { cellVolume } from './geometry.ts'
import { isElement } from './elements.ts'

// ---------------------------------------------------------------------------
// symmlib 表加载（含 HS/FULL 属性与原始表达式，parseSpaceGroups 不保留）
// ---------------------------------------------------------------------------

interface TableEntry {
  name: string                  // HM 名，如 "Im-3"
  number: number                // 国际编号
  latt: number                  // SHELX LATT（含符号约定：正=中心对称）
  hs?: string                   // 紧凑 HM 符号（"-I 2 2 3"，前导 '-' 表示中心对称）
  full?: string                 // 完整 HM 符号（"I m -3"）
  /** 原始对称表达式（已含恒等；不含 LATT 中心平移） */
  exprs: string[]
  /** 含中心平移的规范化操作组签名（集合，排序后 join） */
  sig: string
}

let tableCache: TableEntry[] | null = null

/** symmlib.xld 定位（多候选）：src/olex2 运行（开发/测试，../..）与 dist 打包运行
 * （npm 包，..）两种布局都覆盖——打包后 import.meta.url 是 dist/server.js，../.. 会
 * 退到包外（docs/49 e2e 实测的 ENOENT 事故）。 */
function symmlibPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, '..', '..', 'samples', 'symmlib.xld'),  // src/olex2/*.ts → <repo>/samples
    join(here, '..', 'samples', 'symmlib.xld'),        // dist/server.js → <package>/samples
    join(process.cwd(), 'samples', 'symmlib.xld'),     // 兜底：cwd 布局
  ]
  for (const p of candidates) {
    try { if (statSync(p).isFile()) return p } catch { /* next */ }
  }
  return candidates[0]  // 都不在 → 让 readFileSync 报原始路径错误
}

/** 操作规范化签名：旋转矩阵整数 + 平移 mod 1（量化到 1/12，覆盖 0/±1/4/±1/2/±3/4/±1/3/±1/6）。 */
function canonOp(op: Symop): string {
  const R = op.matrix
  const t = op.translation
  if (!R || !t) return ''
  const q = (v: number) => {
    const r = Math.round(v * 12) / 12
    return ((r % 1) + 1) % 1
  }
  return JSON.stringify([R.map((row) => row.map((v) => Math.round(v))), t.map(q)])
}

interface OpData { R: number[][]; t: number[] }

function opData(op: Symop): OpData | null {
  if (!op.matrix || !op.translation) return null
  return { R: op.matrix.map((row) => row.map((v) => Math.round(v))), t: op.translation.map((v) => Math.round(v * 12) / 12) }
}

function dataOp(d: OpData): Symop {
  const { R, t } = d
  const op = ((x: number, y: number, z: number): [number, number, number] => {
    const v = [x, y, z]
    return R.map((row, i) => row.reduce((s, rv, k) => s + rv * v[k], t[i])) as [number, number, number]
  }) as Symop
  op.matrix = R
  op.translation = t
  return op
}

const quant1 = (v: number): number => (((Math.round(v * 12) / 12) % 1) + 1) % 1

/** 群闭包：(R1,t1)∘(R2,t2) = (R1·R2, R1·t2+t1)。SHELX 语义下 LATT>0 只自动补反演，
 * 文件列出的操作 + 反演未必直接闭合（如 P2/m 的镜面 = 2-fold×inversion），需要闭包
 * 迭代生成完整操作组——表侧与文件侧都做闭包后再比签名。 */
function closeGroup(ops: Symop[]): OpData[] {
  const gens = ops.map(opData).filter((d): d is OpData => d != null)
  const seen = new Set<string>()
  const out: OpData[] = []
  const queue: OpData[] = []
  const push = (d: OpData) => {
    const key = JSON.stringify([d.R, d.t.map(quant1)])
    if (seen.has(key)) return
    const norm: OpData = { R: d.R, t: d.t.map(quant1) }
    seen.add(key)
    out.push(norm)
    queue.push(norm)
  }
  const compose = (a: OpData, b: OpData): OpData => ({
    R: a.R.map((row, i) => b.R[0].map((_, j) => row.reduce((s, v, k) => s + v * b.R[k][j], 0))),
    t: a.t.map((v, i) => a.R[i].reduce((s, rv, k) => s + rv * b.t[k], v)),
  })
  push({ R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] })
  for (const g of gens) push(g)
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    for (const g of gens) {
      push(compose(g, cur))
      push(compose(cur, g))
    }
  }
  return out
}

/** 一组「基础操作（先闭包）× 中心平移」的含中心签名（与 expandSymmetry 的展开语义一致）。 */
function signatureWithCentering(ops: Symop[], latt: number): string {
  const closed = closeGroup(ops)
  const set = new Set<string>()
  for (const base of closed) {
    for (const [cx, cy, cz] of getCenteringFor(latt)) {
      const op = dataOp({ R: base.R, t: [base.t[0] + cx, base.t[1] + cy, base.t[2] + cz] })
      const s = canonOp(op)
      if (s) set.add(s)
    }
  }
  return [...set].sort().join('|')
}

function loadTable(): TableEntry[] {
  if (tableCache) return tableCache
  const text = readFileSync(symmlibPath(), 'utf-8')
  const entries: TableEntry[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim()
    // 名字可含 "/"（单斜/正交滑移群，如 P21/c）；后面必跟空白或 '>'
    if (!/^<[A-Za-z0-9_:/-]+(?=[\s>])/.test(l) || l.startsWith('</')) continue
    const nameM = l.match(/^<([A-Za-z0-9_:/-]+)(?=[\s>])/)
    const numM = l.match(/#="(\d+)"/)
    const lattM = l.match(/LATT="(-?\d+)"/)
    if (!nameM || !lattM) continue
    const lattRaw = parseInt(lattM[1], 10)
    // symmlib 的 LATT 属性遵循 SHELX 符号约定：正 = 中心对称 → SHELX 自动生成反演，
    // 表内只列正常操作（P-1 甚至一个子操作都没有）。匹配签名必须同样补反演，否则
    // LATT>0 的群（占 230 个中的 165 个）永远匹配不上。
    const latt = Math.abs(lattRaw) || 1
    const hs = l.match(/HS="([^"]*)"/)?.[1]
    const full = l.match(/FULL="([^"]*)"/)?.[1]
    const exprs: string[] = ['x,y,z']
    const ops: Symop[] = [identityOp()]
    let j = i + 1
    while (j < lines.length) {
      const sj = lines[j].trim()
      if (sj.startsWith('</') || sj === '>' || sj === '\\>') break
      if (/^<[A-Za-z0-9_:/-]+(?=[\s>])/.test(sj) && /#=/.test(sj)) break  // 新空间群（表为平铺）
      const sym = sj.match(/^<\d+\s+"([^"]+)"/)
      if (sym) { exprs.push(sym[1].toLowerCase()); ops.push(parseSymop(sym[1])) }
      j++
    }
    if (lattRaw > 0) {
      exprs.push('-x,-y,-z')
      ops.push(inversionOp())
    }
    entries.push({ name: nameM[1], number: numM ? parseInt(numM[1], 10) : 0, latt, hs, full, exprs, sig: signatureWithCentering(ops, latt) })
    i = j
  }
  tableCache = entries
  return entries
}

function identityOp(): Symop {
  const op = ((x: number, y: number, z: number): [number, number, number] => [x, y, z]) as Symop
  op.matrix = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  op.translation = [0, 0, 0]
  return op
}

function inversionOp(): Symop {
  const op = ((x: number, y: number, z: number): [number, number, number] => [-x, -y, -z]) as Symop
  op.matrix = [[-1, 0, 0], [0, -1, 0], [0, 0, -1]]
  op.translation = [0, 0, 0]
  return op
}

// ---------------------------------------------------------------------------
// 空间群识别
// ---------------------------------------------------------------------------

const CRYSTAL_SYSTEMS: [number, number, string][] = [
  [1, 2, 'triclinic'], [3, 15, 'monoclinic'], [16, 74, 'orthorhombic'], [75, 142, 'tetragonal'],
  [143, 167, 'trigonal'], [168, 194, 'hexagonal'], [195, 230, 'cubic'],
]

// SHELX/国际表约定（与 getCenteringFor、symmlib.xld LATT 属性一致）：
// 1=P 2=I 3=R(六方轴) 4=F 5=A 6=B 7=C
export const LATTICE_NAMES: Record<number, string> = {
  1: 'P (primitive)', 2: 'I (body-centred)', 3: 'R (rhombohedral, hex axes)',
  4: 'F (face-centred)', 5: 'A (A-centred)', 6: 'B (B-centred)', 7: 'C (C-centred)',
}

function crystalSystemOf(number: number): string | undefined {
  for (const [lo, hi, name] of CRYSTAL_SYSTEMS) if (number >= lo && number <= hi) return name
  return undefined
}

export interface SpaceGroupInfo {
  /** HM 名（如 "I23"）。 */
  name: string
  /** 国际编号（如 197）。 */
  number: number
  /** 完整 HM 符号（如 "I 2 3"），来自 symmlib FULL 属性。 */
  fullSymbol?: string
  crystalSystem: string
  latticeType: string
  /** 操作组是否含纯反演（= 中心对称）。 */
  centrosymmetric: boolean
  /** 每胞对称操作总数（含中心平移，一般位置多重度）。 */
  generalMultiplicity: number
  /** 对称操作表达式（含恒等；不含中心平移，centering 单列）。 */
  symops: string[]
  centeringTranslations: string[]
}

/**
 * 从 .res/.ins 识别权威空间群（symmlib.xld 操作组匹配）。
 * SHELX 语义：LATT > 0 时程序自动生成反演（即使 SYMM 行未显式列出）——识别时据此补全
 * 操作组后再匹配。匹配不到/表不可用返回 null（调用方回退 "LATT n" 原文，不硬编）。
 * 本函数不因 symmlib 表缺失而抛错——识别是 best-effort 润饰，不能拖垮主流程。
 */
export function identifySpaceGroup(resText: string): SpaceGroupInfo | null {
  let derived: SpaceGroup | undefined
  try { derived = deriveSpaceGroupFromRes(resText) } catch { return null }
  if (!derived) return null
  const lattM = resText.match(/^\s*LATT\s+(-?\d+)/m)
  const lattRaw = lattM ? parseInt(lattM[1], 10) : 1
  const latt = Math.abs(lattRaw) || 1

  // 构造文件侧操作组（含恒等；LATT>0 时按 SHELX 语义补反演），闭包后做含中心签名
  const ops: Symop[] = [...derived.symops]
  if (lattRaw > 0) {
    const inv = inversionOp()
    ops.push(inv)
  }
  const sig = signatureWithCentering(ops, latt)
  let hit: TableEntry | undefined
  try { hit = loadTable().find((e) => e.sig === sig) } catch { return null }  // 表不可用 → 不识别
  if (!hit) return null

  // 中心对称 = 操作组含纯反演（定义式判定，不依赖 HS 记法）
  const centrosymmetric = ops.some((op) => {
    if (!op.matrix || !op.translation) return false
    const isI = op.matrix.every((row, i) => row.every((v, j) => (i === j ? v === -1 : v === 0)))
    return isI && op.translation.every((v) => Math.abs(v) < 1e-9)
  }) || (lattRaw > 0)

  const centering = getCenteringFor(latt)
  const genMult = countGeneralMultiplicity(ops, latt)
  return {
    name: hit.name,
    number: hit.number,
    fullSymbol: hit.full,
    crystalSystem: crystalSystemOf(hit.number) ?? 'unknown',
    latticeType: LATTICE_NAMES[latt] ?? `LATT ${latt}`,
    centrosymmetric,
    generalMultiplicity: genMult,
    symops: hit.exprs,
    centeringTranslations: centering.map((c) => c.map((v) => fracStr(v)).join(',')),
  }
}

/** 一般位置多重度 = 去重后的 op×centering 组合数。 */
function countGeneralMultiplicity(ops: Symop[], latt: number): number {
  return signatureWithCentering(ops, latt).split('|').filter(Boolean).length
}

/** 按空间群 HM 名查表判断是否中心对称（依据 symmlib HS 符号的前导 '-' 约定）。
 * 未知名字/表不可用返回 null（调用方不标注），不猜。 */
export function isCentrosymmetricSpaceGroupName(name: string): boolean | null {
  let e: TableEntry | undefined
  try { e = loadTable().find((t) => t.name === name || t.full?.replace(/\s+/g, '') === name.replace(/\s+/g, '')) } catch { return null }
  if (!e) return null
  if (e.hs) return e.hs.trim().startsWith('-')
  return null
}

function fracStr(v: number): string {
  const r = ((v % 1) + 1) % 1
  if (Math.abs(r) < 1e-6) return '0'
  if (Math.abs(r - 0.5) < 1e-6) return '1/2'
  if (Math.abs(r - 0.25) < 1e-6) return '1/4'
  if (Math.abs(r - 0.75) < 1e-6) return '3/4'
  return r.toFixed(3)
}

// ---------------------------------------------------------------------------
// 每胞成分（UNIT 权威 / 对称展开回退）
// ---------------------------------------------------------------------------

export interface CellContent {
  /** 成分来源：unit=UNIT 指令（权威）；expansion=对称展开现模型（可能不完整）。 */
  source: 'unit' | 'expansion'
  byElement: Record<string, number>
  total: number
  /** 事实性备注（如 UNIT 各元素计数全等——制备阶段占位值的典型模式）。 */
  note?: string
}

/** 从 SFAC/UNIT 行解析每胞成分（SHELX 权威语义：UNIT 各计数按 SFAC 元素顺序）。 */
export function cellContentFromUnit(model: InsModel): CellContent | null {
  const sfac = model.instructions['SFAC']
  const unit = model.instructions['UNIT']
  if (!sfac || !unit) return null
  // SFAC 行：元素符号序列，或每元素 9 个系数（a1 b1 a2 b2 a3 b3 a4 b4 c）——
  // 遇到元素符号收一个，随后吞掉连续数字。
  const elements: string[] = []
  for (let i = 0; i < sfac.length; i++) {
    const tok = sfac[i]
    if (isElement(tok)) {
      elements.push(tok)
      let j = i + 1
      while (j < sfac.length && /^[-+0-9.eE]+$/.test(sfac[j])) j++
      i = j - 1
    }
  }
  const counts = unit.map((v) => Math.round(parseFloat(v))).filter((v) => Number.isFinite(v))
  if (!elements.length || counts.length !== elements.length) return null
  const byElement: Record<string, number> = {}
  let total = 0
  for (let i = 0; i < elements.length; i++) {
    if (counts[i] === 0) continue
    byElement[elements[i]] = (byElement[elements[i]] ?? 0) + counts[i]
    total += counts[i]
  }
  if (total === 0) return null
  // 事实性备注：不同元素计数全等是"制备阶段占位 UNIT 未被更新"的典型模式
  // （真实化学式几乎不会各元素等量）。只陈述模式，不下化学结论。
  const uniq = [...new Set(counts)]
  const note = elements.length > 1 && uniq.length === 1
    ? `all element counts are equal (${uniq[0]}) — a pattern typical of an un-updated pre-solution placeholder; cross-check against the refined model`
    : undefined
  return { source: 'unit', byElement, total, ...(note ? { note } : {}) }
}

/** 回退：对称展开现模型统计每胞成分（模型不完整时低估，如实标 source）。 */
export function cellContentFromExpansion(resText: string): CellContent | null {
  const derived = deriveSpaceGroupFromRes(resText)
  if (!derived) return null
  const { model } = parseIns(resText)
  const nonQ = model.atoms.filter((a) => !a.isQpeak)
  if (!nonQ.length) return null
  const expanded = expandSymmetry(derived, nonQ.map((a) => ({ element: a.element, x: a.x, y: a.y, z: a.z })))
  const seen = new Set<string>()
  const byElement: Record<string, number> = {}
  for (const a of expanded) {
    // 先 wrap 到 [0,1) 再量化，且 1.0 归 0：避免 0/1 边界同一原子被计两次
    const key = [a.x, a.y, a.z].map((v) => {
      const w = ((v % 1) + 1) % 1
      const r = Math.round(w * 1000) / 1000
      return r >= 1 ? 0 : r
    }).join(',')
    if (seen.has(key)) continue
    seen.add(key)
    byElement[a.element] = (byElement[a.element] ?? 0) + 1
  }
  const total = [...Object.values(byElement)].reduce((s, v) => s + v, 0)
  return total > 0 ? { source: 'expansion', byElement, total } : null
}

// ---------------------------------------------------------------------------
// Z / Z′ 估算（给了化学式才算）
// ---------------------------------------------------------------------------

export interface ZPrimeEstimate {
  /** 化学式（解析后）。 */
  formula: Record<string, number>
  /** 每胞化学式单元数。 */
  Z: number
  /** 每不对称单元化学式单元数；仅当 asym 成分与化学式成一致整数比时给出，否则 null。 */
  Zprime: number | null
}

/** 解析 "C41 N4 O11 Cu2" 形式的化学式。 */
export function parseFormula(s: string): Record<string, number> | null {
  const out: Record<string, number> = {}
  const re = /([A-Z][a-z]?)(\d*)/g
  let m: RegExpExecArray | null
  let any = false
  while ((m = re.exec(s))) {
    if (m[0] === '') break
    const el = m[1]
    if (!isElement(el)) return null
    const n = m[2] ? parseInt(m[2], 10) : 1
    out[el] = (out[el] ?? 0) + n
    any = true
  }
  return any ? out : null
}

/**
 * Z = 每胞成分 / 化学式（取各元素商的最小值；商不一致超过 5% 时仍给 min，附一致性在
 * 调用方输出的 detail 里）。Z′ 仅当「不对称单元成分 = 整数份化学式」时可判——否则 null，
 * 不硬猜（不对称单元成分按模型原子数 × 每原子多重度近似，模型不完整时会失真）。
 */
export function estimateZPrime(cell: CellContent, asymByElement: Record<string, number>, formula: Record<string, number>): ZPrimeEstimate {
  const ratios = Object.entries(formula)
    .filter(([el, n]) => n > 0 && cell.byElement[el])
    .map(([el, n]) => cell.byElement[el] / n)
  const Z = ratios.length ? Math.min(...ratios) : 0
  // 不对称单元份数：各元素 asymCount/(Z·formulaCount) 应同为同一整数 k
  let Zprime: number | null = null
  if (Z > 0) {
    const ks: number[] = []
    let consistent = true
    for (const [el, n] of Object.entries(formula)) {
      const asymCount = asymByElement[el]
      if (asymCount == null) continue
      const k = asymCount / (Z * n)
      const kr = Math.round(k)
      if (Math.abs(k - kr) > 0.15) { consistent = false; break }
      ks.push(kr)
    }
    if (consistent && ks.length > 0 && new Set(ks).size === 1) Zprime = ks[0]
  }
  return { formula, Z: Math.round(Z * 100) / 100, Zprime }
}

// ---------------------------------------------------------------------------
// 汇总：周期性数据块
// ---------------------------------------------------------------------------

export interface PeriodicityOverview {
  spaceGroup: SpaceGroupInfo | null
  /** 识别失败时的回退（文件原文，如 "LATT -2"）。 */
  spaceGroupFallback: string
  cell: { a: number; b: number; c: number; alpha: number; beta: number; gamma: number; volume: number }
  asymmetricUnit: { atomCount: number; qpeakCount: number; byElement: Record<string, number> }
  cellContent: CellContent | null
  zEstimate?: ZPrimeEstimate
}

/**
 * 周期性全局数据块（docs/49 §6.3）：HM 空间群 + 对称操作 + 晶胞（含角度）+ 不对称单元
 * 显式标注 + 每胞成分 + 可选 Z/Z′。只报数据；识别不到就明说，不硬编。
 * @param resText .res/.ins 文本
 * @param opts.formula 可选化学式（如 "C41 N4 O11 Cu2"），给了才估算 Z/Z′
 */
export function structureOverview(resText: string, opts: { formula?: string } = {}): PeriodicityOverview {
  const { model } = parseIns(resText)
  if (!model.cell) throw new Error('periodicity: no CELL in input')
  const sg = identifySpaceGroup(resText)
  const nonQ = model.atoms.filter((a) => !a.isQpeak)
  const asymByElement: Record<string, number> = {}
  for (const a of nonQ) asymByElement[a.element] = (asymByElement[a.element] ?? 0) + 1
  const cellContent = cellContentFromUnit(model) ?? cellContentFromExpansion(resText)
  const overview: PeriodicityOverview = {
    spaceGroup: sg,
    spaceGroupFallback: model.spaceGroup,
    cell: { a: model.cell.a, b: model.cell.b, c: model.cell.c, alpha: model.cell.alpha, beta: model.cell.beta, gamma: model.cell.gamma, volume: cellVolume(model.cell) },
    asymmetricUnit: { atomCount: nonQ.length, qpeakCount: model.atoms.length - nonQ.length, byElement: asymByElement },
    cellContent,
  }
  if (opts.formula && cellContent) {
    const formula = parseFormula(opts.formula)
    if (formula) overview.zEstimate = estimateZPrime(cellContent, asymByElement, formula)
  }
  return overview
}

/** 渲染周期性数据块为紧凑英文文本（数据行，无指令句）。 */
export function renderOverview(o: PeriodicityOverview): string {
  const lines: string[] = []
  const sg = o.spaceGroup
  if (sg) {
    lines.push(`Space group: ${sg.name} (#${sg.number}, ${sg.crystalSystem}, ${sg.centrosymmetric ? 'centrosymmetric' : 'non-centrosymmetric'}, ${sg.latticeType} lattice)`)
    lines.push(`Symmetry operations: ${sg.symops.length} basis ops (general position multiplicity ${sg.generalMultiplicity} incl. centering)`)
    lines.push(`  ops: ${sg.symops.join(' | ')}`)
    if (sg.centeringTranslations.some((c) => c !== '0,0,0')) {
      lines.push(`  centering translations: ${sg.centeringTranslations.join(' | ')}`)
    }
  } else {
    lines.push(`Space group: not identified from LATT/SYMM (file code: ${o.spaceGroupFallback}) — no HM name available`)
  }
  const c = o.cell
  lines.push(`Cell: a=${c.a.toFixed(4)} b=${c.b.toFixed(4)} c=${c.c.toFixed(4)} alpha=${c.alpha.toFixed(2)} beta=${c.beta.toFixed(2)} gamma=${c.gamma.toFixed(2)} (V=${c.volume.toFixed(0)} Å³)`)
  const au = o.asymmetricUnit
  lines.push(`Asymmetric unit (what the model file contains, NOT the full cell): ${au.atomCount} atoms (Q peaks: ${au.qpeakCount})`)
  const cc = o.cellContent
  if (cc) {
    const parts = Object.entries(cc.byElement).map(([el, n]) => `${el} ${n}`).join(', ')
    const src = cc.source === 'unit' ? 'UNIT instruction' : 'symmetry expansion of current model — may be incomplete'
    lines.push(`Unit-cell content (${src}${cc.note ? `; note: ${cc.note}` : ''}): ${cc.total} atoms — ${parts}`)
  }
  const z = o.zEstimate
  if (z) {
    const f = Object.entries(z.formula).map(([el, n]) => `${el}${n}`).join('')
    lines.push(`Z (formula units per cell, formula ${f}): ${z.Z}`)
    lines.push(z.Zprime != null
      ? `Z' (formula units per asymmetric unit): ${z.Zprime}`
      : `Z': not derivable — asymmetric-unit composition does not match an integer multiple of the formula`)
  }
  return lines.join('\n')
}
