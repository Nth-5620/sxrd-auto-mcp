/**
 * insEditor.ts —— INS 指令编辑器（严格比照 OLEX2 xlib/ins.cpp 的 TIns 机制）。
 *
 * OLEX2 真实机制（docs/14）：不从头生成 .ins，而是「以已解析的 InsModel 为起点，
 *   通过指令级 API（AddIns/DelIns/FindIns/InsExists）增量编辑，_ParseIns 做语义分发，
 *   最后 SaveToStrings/HyphenateIns 写回」。
 *
 * 本模块实现 OLEX2 的指令编辑 API + 语义分发（对应 _ParseIns + AddIns）：
 *   - addIns(name, params)   对应 TIns::AddIns（语义分发：SFAC/约束/信息表/raw）
 *   - delIns(name)           对应 TIns::DelIns
 *   - getIns(name)           对应 TIns::FindIns/InsExists
 *   - setInsParam(name,i,v)  改某指令的第 i 个参数
 *   - listIns()              列出所有指令
 *   - compile(model)         写回合法 .ins（复用 Hyperphone/SaveToStrings）
 *
 * 白名单取自 _ParseIns（约 34 种 SHELX INS 指令，docs/14 §1）。
 * LLM 只发「指令编辑意图」（加一条 SIMU/删 ABIN/改 WGHT），本模块保证结构合法。
 */

import type { InsModel } from './ins.ts'

/** SHELX INS 指令全集（_ParseIns 白名单，docs/14 §1） */
export type InsInstruction =
  | 'CELL' | 'LATT' | 'SFAC' | 'UNIT' | 'SYMM' | 'FVAR' | 'L.S.' | 'WGHT'
  | 'AFIX' | 'PART' | 'RESI' | 'HKLF' | 'OMIT' | 'SIMU' | 'ISOR' | 'DFIX'
  | 'SADI' | 'DANG' | 'EADP' | 'RIGU' | 'DELU' | 'FLAT' | 'EXYZ' | 'ACTA'
  | 'LIST' | 'ABIN' | 'HTAB' | 'CONF' | 'MPLA' | 'RTAB' | 'TWIN' | 'BASF'
  | 'EXTI' | 'MERG' | 'SIZE' | 'DISP' | 'NEUT' | 'SWAT' | 'DEFS' | 'ENBD'
  | 'FREE' | 'BIND' | 'END' | 'MOLE'

/** 指令白名单（含语义分发类别） */
export const INS_INSTRUCTIONS: Record<InsInstruction, {
  /** 语义分发类别：model=进精修模型(改cell/空间群/fvar)，restraint=约束，info=信息表，raw=存raw */
  kind: 'model' | 'restraint' | 'info' | 'raw'
  /** 允许的最小参数数（非负；-1=任意）。 */
  argc: number
  /** 可选：允许的最大参数数（SHELX 指令普遍支持缺省尾参，如 L.S. 1-3 参、PART 1-2 参）。 */
  argcMax?: number
}> = {
  CELL:   { kind: 'model', argc: 7 }, LATT:  { kind: 'model', argc: 1 },
  SFAC:   { kind: 'model', argc: -1 }, UNIT:  { kind: 'model', argc: -1 },
  SYMM:   { kind: 'model', argc: -1 }, FVAR:  { kind: 'model', argc: -1 },
  'L.S.': { kind: 'model', argc: 1, argcMax: 3 },  WGHT: { kind: 'model', argc: -1 },  // cycles [nflag [damp]]：1-3 参皆合法  WGHT:  { kind: 'model', argc: -1 },
  AFIX:   { kind: 'model', argc: 1, argcMax: 2 },  // AFIX n [dist]
  PART:   { kind: 'model', argc: 1, argcMax: 2 },  // PART n [sof]
  RESI:   { kind: 'model', argc: 1 },  HKLF:  { kind: 'model', argc: 1 },
  OMIT:   { kind: 'model', argc: -1 }, MOLE:  { kind: 'model', argc: -1 },
  // 约束指令 → ParseRestraint
  SIMU:   { kind: 'restraint', argc: -1 }, ISOR: { kind: 'restraint', argc: -1 },
  DFIX:   { kind: 'restraint', argc: -1 }, SADI: { kind: 'restraint', argc: -1 },
  DANG:   { kind: 'restraint', argc: -1 }, EADP: { kind: 'restraint', argc: -1 },
  RIGU:   { kind: 'restraint', argc: -1 }, DELU: { kind: 'restraint', argc: -1 },
  FLAT:   { kind: 'restraint', argc: -1 }, EXYZ: { kind: 'restraint', argc: -1 },
  // 信息表 → rm.AddInfoTab
  HTAB:   { kind: 'info', argc: -1 }, CONF:  { kind: 'info', argc: -1 },
  MPLA:   { kind: 'info', argc: -1 }, RTAB:  { kind: 'info', argc: -1 },
  // 精修模型专用（FVAR 变量/消光等）
  TWIN:   { kind: 'model', argc: -1 }, BASF:  { kind: 'model', argc: -1 },
  EXTI:   { kind: 'model', argc: -1 }, MERG:  { kind: 'model', argc: 1 },
  SIZE:   { kind: 'model', argc: 4 },  DISP:  { kind: 'model', argc: -1 },
  NEUT:   { kind: 'model', argc: -1 }, SWAT:  { kind: 'model', argc: -1 },
  DEFS:   { kind: 'model', argc: -1 }, ENBD:  { kind: 'model', argc: -1 },
  FREE:   { kind: 'model', argc: -1 }, BIND:  { kind: 'model', argc: -1 },
  // 输出指令
  ACTA:   { kind: 'model', argc: 0 },  LIST:  { kind: 'model', argc: -1 },
  ABIN:   { kind: 'model', argc: 0 },  END:   { kind: 'raw', argc: 0 },
}

export interface AddInsResult {
  ok: boolean
  /** 语义分发结果（哪类处理了） */
  category?: 'model' | 'restraint' | 'info' | 'raw'
  error?: string
}

/** 把一条新增指令做语义分发（对应 TIns::AddIns）
 * 返回 ok + category；非法指令抛错（编译器不猜，格栅约束） */
export function addIns(model: InsModel, name: string, params: string[] = [], opts: { checkUniq?: boolean } = {}): AddInsResult {
  const up = name.toUpperCase() as InsInstruction
  const spec = INS_INSTRUCTIONS[up]
  if (!spec) throw new Error(`[insEditor] unknown instruction '${name}' (out of whitelist)`)
  // argc 语义 = 允许的最大参数数（0=无参数，-1=任意）。SHELX 指令普遍支持缺省尾参：
  // L.S. 可 1-3 参（cycles [nflag [damp]]）、PART 可 1-2 参（n [sof]）——按「至多」校验，
  // 此前按「恰好」校验把 `L.S. 4`、`PART 1 10.5` 这类最常用写法拒之门外。
  if (spec.argc >= 0 && (params.length < spec.argc || (spec.argcMax != null && params.length > spec.argcMax))) {
    const expect = spec.argcMax != null ? `${spec.argc}-${spec.argcMax}` : String(spec.argc)
    throw new Error(`[insEditor] '${up}' takes ${expect} params, got ${params.length}: ${params.join(' ')}`)
  }

  // 模型类：CELL/LATT/SFAC/FVAR 等有语义副作用（对应 _ParseIns）
  if (spec.kind === 'model') {
    applyModelIns(model, up, params)
    return { ok: true, category: 'model' }
  }
  // 约束类：存约束列表（这里存 instructions，模拟 ParseRestraint）
  if (spec.kind === 'restraint') {
    appendIns(model, up, params, opts.checkUniq)
    return { ok: true, category: 'restraint' }
  }
  if (spec.kind === 'info') {
    appendIns(model, up, params, opts.checkUniq)
    return { ok: true, category: 'info' }
  }
  // raw：直接存指令
  appendIns(model, up, params, opts.checkUniq)
  return { ok: true, category: 'raw' }
}

/** 删除一条指令（对应 TIns::DelIns） */
export function delIns(model: InsModel, name: string): boolean {
  const up = name.toUpperCase()
  let found = false
  for (const key of Object.keys(model.instructions)) {
    if (key.toUpperCase() === up) { delete model.instructions[key]; found = true; break }
  }
  // 模型类指令可能不在 instructions（如 CELL）——找不到也尝试清除 cell/fvar 语义
  return found || clearModelIns(model, up)
}

/** 查指令是否存在（对应 TIns::InsExists/FindIns） */
export function insExists(model: InsModel, name: string): boolean {
  const up = name.toUpperCase()
  if (up in model.instructions) return true
  // 模型类由语义字段体现
  return semanticInsExists(model, up)
}

/** 取某指令的参数（对应 olx.Ins('weight1') 等） */
export function getIns(model: InsModel, name: string): string[] | undefined {
  const up = name.toUpperCase()
  if (up in model.instructions) return model.instructions[up]
  return semanticGetIns(model, up)
}

/** 修改某指令的第 i 个参数（对应 setInsParam） */
export function setInsParam(model: InsModel, name: string, index: number, value: string | number): boolean {
  const up = name.toUpperCase()
  if (up in model.instructions) {
    const arr = model.instructions[up]
    if (index < 0 || index >= arr.length) return false
    arr[index] = String(value)
    return true
  }
  // 模型类（如 WGHT 不是 instructions → 需存为指令）
  return false
}

/** 列出全部指令（对应 listIns） */
export function listIns(model: InsModel): { name: string; params: string[]; category: string }[] {
  const out: { name: string; params: string[]; category: string }[] = []
  for (const [k, v] of Object.entries(model.instructions)) {
    const spec = INS_INSTRUCTIONS[k.toUpperCase() as InsInstruction]
    out.push({ name: k, params: v, category: spec?.kind ?? 'raw' })
  }
  return out
}

// ---------- 内部：指令存储 / 语义模型应用 ----------

function appendIns(model: InsModel, name: string, params: string[], checkUniq?: boolean): void {
  const up = name.toUpperCase()
  // 去重：同指令名+同参数则跳过（对应 CheckUniq）
  if (checkUniq && up in model.instructions) {
    const existing = model.instructions[up]
    if (existing.length === params.length && existing.every((p, i) => p === params[i])) {
      return
    }
  }
  model.instructions[up] = [...params]
}

/** 模型类指令的语义副作用（对应 _ParseIns 对 CELL/LATT/SFAC/FVAR/WGHT 等） */
function applyModelIns(model: InsModel, up: string, params: string[]): void {
  switch (up) {
    case 'CELL':
      // SHELX CELL 格式：CELL wavelength a b c alpha beta gamma
      // params = [wavelength, a, b, c, alpha, beta, gamma]
      if (params.length >= 7) {
        model.cell = {
          a: parseFloat(params[1]), b: parseFloat(params[2]), c: parseFloat(params[3]),
          alpha: parseFloat(params[4]), beta: parseFloat(params[5]), gamma: parseFloat(params[6]),
        }
      }
      break
    case 'LATT':
      model.spaceGroup = params[0] ? `LATT ${params[0]}` : 'P1'
      break
    case 'SFAC':
      model.instructions.SFAC = params
      break
    case 'FVAR':
      model.fvarCount = Math.max(1, params.length)
      break
    default:
      // 其他模型类指令存到 instructions（不在语义字段的）
      model.instructions[up] = [...params]
  }
}

/** delIns 时的模型类清理 */
function clearModelIns(model: InsModel, up: string): boolean {
  switch (up) {
    case 'CELL': model.cell = null; return model.cell === null
    case 'LATT': model.spaceGroup = 'P1'; return true
    default: return false
  }
}

/** 模型类指令是否在语义字段 */
function semanticInsExists(model: InsModel, up: string): boolean {
  switch (up) {
    case 'CELL': return model.cell !== null
    case 'LATT': return model.spaceGroup !== 'P1'
    case 'SFAC': return 'SFAC' in model.instructions
    case 'FVAR': return model.fvarCount >= 1
    default: return false
  }
}

/** 模型类指令取参 */
function semanticGetIns(model: InsModel, up: string): string[] | undefined {
  switch (up) {
    case 'CELL': return model.cell ? [String(model.cell.a), String(model.cell.b), String(model.cell.c), String(model.cell.alpha), String(model.cell.beta), String(model.cell.gamma)] : undefined
    default: return undefined
  }
}
