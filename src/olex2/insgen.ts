/**
 * INS 生成器 —— 把「决策对象」编译成合法的 INS 片段（格栅约束模式的核心）。
 *
 * 设计哲学（docs/03 格栅约束）：
 *   - LLM 只产出结构化的 Decision（语义决策），不写 INS 文本。
 *   - 本模块是确定性编译器：Decision → 合法 INS 片段。
 *   - LLM 的决策即使「策略上错」（选了不合理的 AFIX），也必须是「结构合法」。
 *     合法性由编译器保证，LLM 的错只停在策略层，不落到格式层。
 *   - 编译器不「纠正」LLM 决策，只「拒绝不合法 + 生成合法格式」。
 *
 * 这部分从 OLEX2 xlib/ins.cpp 的生成逻辑（SaveToStrings/HyphenateIns）移植。
 */

import type { Atom, Cell, InsModel } from './ins.ts'
import { ensure80Col , generateIns, hyphenateIns } from './ins.ts'

/** 决策对象 —— LLM 的唯一产出（白名单动作的联合类型） */
export type Decision =
  // ——— 原子/结构 ———
  | { kind: 'addAtom'; where: string; element: string; afix: AfixN }
  | { kind: 'split';   atom: string; part: number; sof?: number }
  | { kind: 'addH';    to: string;   afix: AfixN }
  | { kind: 'setAfix'; atom: string;  afix: AfixN }
  | { kind: 'ride';    atom: string;  on: string }
  | { kind: 'hfix';    kind2?: HfixN; atoms: string[]; range?: string }  // HFIX 批量加氢（afix 编码 + 原子范围）
  | { kind: 'bloc';    atoms: string[] }                                 // BLOC 冻结参数
  | { kind: 'aniso';   atom: string | 'all' }
  | { kind: 'anisoDesel'; atom: string }                       // 去各向异性（删某原子椭球）
  | { kind: 'mergeAtoms'; from: string; to: string }           // 融合等价原子（如 fuse）
  | { kind: 'moveAtom'; atom: string; x: number; y: number; z: number } // 手动移原子至新坐标
  // ——— 约束（含真实项目全集）———
  | { kind: 'addRestraint'; type: RestraintType; atoms: string[]; value?: number; esd?: number; extra?: number }
  | { kind: 'delRestraint'; type: RestraintType; atoms: string[] }
  | { kind: 'setWeight'; a?: number; b?: number }              // WGHT（权重优化）
  // ——— 无序/分区 ———
  | { kind: 'setPart'; part: number; sof?: number }            // PART 分组（原子位于其后）
  | { kind: 'setResi'; resi: string }                          // RESI 残基
  // ——— 质量/输出指令 ———
  | { kind: 'omit'; h: number; k: number; l: number }          // OMIT 坏点
  | { kind: 'omitRange'; hMin: number; hMax: number; kMin: number; kMax: number; lMin: number; lMax: number } // OMIT 区域
  | { kind: 'plan'; n: number }                                // PLAN 最大 Q 峰
  | { kind: 'size'; a: number; b: number; c: number }          // SIZE 晶体尺寸（吸收）
  | { kind: 'temp'; value: number }                            // TEMP 温度
  | { kind: 'exti'; value?: number }                           // EXTI 消光（value 缺省=0 删除）
  | { kind: 'list'; n: number }                                // LIST 输出表
  | { kind: 'more'; n: number }                                // MORE 输出冗余度

/** AFIX 编码白名单（来自 OLEX2 xlib/ins.h AFIX_N_NAMES） */
export type AfixN =
  | 1   // fixed all
  | 2   // fixed occ+ADP
  | 3   // riding coords
  | 4   // riding + stretchable
  | 5   // dependent of rigid group
  | 6   // free rotating
  | 7   // rotating
  | 8   // rotating + stretchable
  | 9   // free rotating sizeable
  | 43  // aromatic/amide H
  | 137 // methyl H
  | 147 // tetrahedral OH
  | 0   // none

export type RestraintType =
  | 'DFIX' | 'SADI' | 'SIMU' | 'ISOR' | 'DELU' | 'RIGU' | 'FLAT'
  | 'DANG' | 'EADP' | 'EXYZ' | 'SAME' | 'CHIV' | 'NCSY'

/** HFIX 编码（批量加氢类型，来自 SHELX HFIX 指令）：
 *  1=CH, 2=CH2, 3=CH3, 4=NH/OH, 5=NH2, 6=CH/CH2(共用), 8=水/羟基, 43=芳香, 137=甲基 */
export type HfixN = 1 | 2 | 3 | 4 | 5 | 6 | 8 | 43 | 137

const VALID_AFIX: number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 43, 137, 147]
const VALID_HFIX: number[] = [1, 2, 3, 4, 5, 6, 8, 43, 137]

/** 把决策编译成 INS 片段。不合法的决策直接抛错（编译器不猜）。 */
export function compileDecision(d: Decision, model: InsModel): string[] {
  switch (d.kind) {
    case 'addAtom': {
      assertAfix(d.afix)
      if (!isValidElement(d.element)) throw new Error(`compile: invalid element '${d.element}'`)
      return [
        `AFIX ${d.afix}`,
        `${d.element}1  0.5  0.5  0.5  1.0  0.02`,
        `AFIX 0`,
      ]
    }
    case 'split': {
      if (d.part < 1 || d.part > 99) throw new Error(`compile: invalid part '${d.part}' (must be 1-99)`)
      return [`PART ${d.part}`, `PART 0`]
    }
    case 'addH': {
      assertAfix(d.afix)
      return [`AFIX ${d.afix}`, `AFIX 0`]
    }
    case 'setAfix': {
      assertAfix(d.afix)
      return [`AFIX ${d.afix}`, `AFIX 0`]
    }
    case 'hfix': {
      // HFIX 批量加氢：可选原子范围（如 $C 表示所有 C 原子），或缺省作用于原子列表
      const af = d.kind2 ?? 43
      if (!VALID_HFIX.includes(af)) throw new Error(`compile: invalid HFIX '${af}'`)
      const sel = d.range ?? d.atoms.join(' ')
      if (!sel.trim()) throw new Error(`compile: HFIX needs atoms or range`)
      return [`HFIX ${af} ${sel}`]
    }
    case 'bloc': {
      if (d.atoms.length === 0) throw new Error(`compile: BLOC needs ≥1 atom`)
      return [`BLOC ${d.atoms.join(' ')}`]
    }
    case 'ride': {
      return [`RIDE ${d.atom} ${d.on}`]
    }
    case 'aniso': {
      return [d.atom === 'all' ? `ANIS` : `ANIS ${d.atom}`]
    }
    case 'anisoDesel': {
      return [`ANIS ${d.atom} -`]
    }
    case 'mergeAtoms': {
      return [`SAME ${d.from} ${d.to}`]   // SAME 约束可融合等价（对应 fuse 思想）
    }
    case 'moveAtom': {
      if (!Number.isFinite(d.x) || !Number.isFinite(d.y) || !Number.isFinite(d.z)) throw new Error(`compile: invalid coordinates for '${d.atom}'`)
      return [`RESI`, `REM moved ${d.atom}`]   // 坐标由 applyDecisions 更新 model，非纯指令
    }
    case 'addRestraint': {
      if (!VALID_RESTRAINT.includes(d.type)) throw new Error(`compile: invalid restraint '${d.type}'`)
      if (d.atoms.length < 2) throw new Error(`compile: restraint '${d.type}' needs ≥2 atoms`)
      return [compileRestraint(d)]
    }
    case 'delRestraint': {
      if (!VALID_RESTRAINT.includes(d.type)) throw new Error(`compile: invalid restraint '${d.type}'`)
      return [`REM del ${d.type} ${d.atoms.join(' ')}`]
    }
    case 'setWeight': {
      // WGHT a b；缺省用 0.1/0
      const a = d.a ?? 0.1, b = d.b ?? 0
      if (a <= 0) throw new Error(`compile: WGHT a must be positive`)
      return [`WGHT ${fmtNum(a)} ${fmtNum(b)}`]
    }
    case 'setPart': {
      // 参数缺省时 PART 结束（0）
      return [d.part === 0 ? `PART 0` : `PART ${d.part}${d.sof != null ? ' ' + d.sof : ''}`]
    }
    case 'setResi': {
      return [`RESI ${d.resi}`]
    }
    case 'omit': {
      if (!Number.isFinite(d.h) || !Number.isFinite(d.k) || !Number.isFinite(d.l)) throw new Error(`compile: invalid OMIT indices`)
      return [`OMIT ${d.h} ${d.k} ${d.l}`]
    }
    case 'omitRange': {
      // 格式：OMIT -h1 h1 -k1 k1 -l1 l1（SHELX 区域剔除）
      return [`OMIT -${Math.abs(d.hMin)} ${Math.abs(d.hMax)} -${Math.abs(d.kMin)} ${Math.abs(d.kMax)} -${Math.abs(d.lMin)} ${Math.abs(d.lMax)}`]
    }
    case 'plan': {
      if (d.n < 0) throw new Error(`compile: PLAN n must be ≥0`)
      return [`PLAN ${d.n}`]
    }
    case 'size': {
      return [`SIZE ${d.a} ${d.b} ${d.c}`]
    }
    case 'temp': {
      return [`TEMP ${d.value}`]
    }
    case 'exti': {
      return d.value == null ? [`EXTI 0`] : [`EXTI ${d.value}`]
    }
    case 'list': {
      return [`LIST ${d.n}`]
    }
    case 'more': {
      return [`MORE ${d.n}`]
    }
    default: {
      const _exhaustive: never = d
      throw new Error(`compile: unknown decision ${JSON.stringify(_exhaustive)}`)
    }
  }
}

const VALID_RESTRAINT: RestraintType[] = ['DFIX', 'SADI', 'SIMU', 'ISOR', 'DELU', 'RIGU', 'FLAT', 'DANG', 'EADP', 'EXYZ', 'SAME', 'CHIV', 'NCSY']

/** 参数前置的约束（SIMU/ISOR/DELU/RIGU/FLAT）：值在前，原子在后（对应 SHELX 语法） */
const VALUE_FIRST_RESTRAINTS: RestraintType[] = ['SIMU', 'ISOR', 'DELU', 'RIGU', 'FLAT']

/** 编译约束行。SHELX 约束语法分两类：
 *  - 值前置型（SIMU/ISOR/DELU/RIGU/FLAT）：`TYPE value esd [delta] atoms...`（对应 Cu-BTB `SIMU 0.01 0.02 2 O00F...`）
 *  - 值后置型（DFIX/DANG/SADI）：`TYPE atoms... value`（对应 Cu-BTB `DFIX O00F C01 1.43`）
 *  - 纯原子对（EADP/SAME）：`TYPE atomA atomB`（无参数） */
function compileRestraint(d: Extract<Decision, { kind: 'addRestraint' }>): string {
  if (VALUE_FIRST_RESTRAINTS.includes(d.type)) {
    // SIMU 有第三个前置参数（delta，如 `SIMU 0.01 0.02 2`），其余值前置型只有两个
    const v = fmtNum(d.value ?? 0.01)
    const e = fmtNum(d.esd ?? 0.02)
    const extra = d.type === 'SIMU' ? fmtNum(d.extra ?? 2) : ''
    return `${d.type} ${v} ${e}${extra ? ' ' + extra : ''} ${d.atoms.join(' ')}`.replace(/\s+/g, ' ').trim()
  }
  // 纯原子对（EADP/SAME）或值后置型
  let out = `${d.type} ${d.atoms.join(' ')}`
  if (d.value != null) out += ` ${fmtNum(d.value)}`
  if (d.esd != null) out += ` ${fmtNum(d.esd)}`
  return out
}

/** 数值格式化：保留最多 4 位小数、去尾零（匹配 SHELX 最短表示，如 0.01 而非 0.010） */
function fmtNum(n: number): string {
  if (Number.isInteger(n)) return String(n)
  return String(parseFloat(n.toFixed(4)))
}

function assertAfix(a: number): void {
  if (!VALID_AFIX.includes(a)) throw new Error(`compile: invalid AFIX '${a}' (whitelist: ${VALID_AFIX.join(',')})`)
}

function isValidElement(e: string): boolean {
  return /^[A-Z][a-z]?$/.test(e)
}

/**
 * 把一组决策应用到当前的 InsModel，产出完整新一代 INS 文本。
 * 返回 `{ ins, model }` —— model 是更新后的对象（供感知层继续用）。
 */
export function applyDecisions(base: InsModel, decisions: Decision[]): { ins: string; model: InsModel } {
  // 深拷贝 base（避免污染原对象）
  // 注意：wavelength / title / fvar 必须一起带过来。旧实现漏了它们 →
  // add_h（HFIX + refine）把 Cu 辐射的 CELL 静默改写成 0.71073，并把 FVAR 归零
  // 使所有 sof 解码回 1.0——SHELX 不报错，但占位/物理都变了。
  const model: InsModel = {
    cell: base.cell,
    wavelength: base.wavelength,
    title: base.title,
    spaceGroup: base.spaceGroup,
    atoms: base.atoms.map((a) => ({ ...a, uAniso: a.uAniso ? [...a.uAniso] : null })),
    afixGroups: base.afixGroups.map((g) => ({ ...g, dependent: [...g.dependent] })),
    instructions: Object.fromEntries(Object.entries(base.instructions).map(([k, v]) => [k, [...v]])),
    fvarCount: base.fvarCount,
    fvar: base.fvar ? [...base.fvar] : undefined,
  }

  const extraLines: string[] = []
  for (const d of decisions) {
    const lines = compileDecision(d, model)
    extraLines.push(...lines)
    // 尝试更新 model（如添加原子/改坐标），使模型对象与 INS 一致
    if (d.kind === 'addAtom') {
      model.atoms.push({
        name: `${d.element}${model.atoms.length + 1}`,
        element: d.element,
        x: 0.5, y: 0.5, z: 0.5,
        sof: 1, uiso: 0.02, uAniso: null,
        part: 0, afix: d.afix, resi: null, specialPos: 0, isQpeak: false, height: 0,
      })
      model.afixGroups.push({ type: d.afix, pivot: `${d.element}${model.atoms.length}`, dependent: [] })
    } else if (d.kind === 'moveAtom') {
      const a = model.atoms.find((x) => x.name === d.atom)
      if (a) { a.x = d.x; a.y = d.y; a.z = d.z }
    } else if (d.kind === 'split' && d.sof != null) {
      // 拆分裂变：复制原子到新 PART，设置指定 sof
      const a = model.atoms.find((x) => x.name === d.atom)
      if (a) {
        const clone = { ...a, name: `${a.name}x`, part: d.part, sof: d.sof }
        model.atoms.push(clone)
      }
    }
  }

  // 重组 INS 文本（基础骨架 + 决策片段）
  const ins = renderIns(model, extraLines)
  return { ins, model }
}

/** 渲染完整的 INS 文本。
 *
 * 复用 ins.ts 的 generateIns（单一实现）：这里曾经有一份几乎相同的拷贝，同样把波长写成 CELL 1、
 * 原子类型写成元素符号（SHELX 报 ATOM NAMES NOT ALLOWED）、多个 SYMM 拼在一行
 * （MISPLACED SYMM INSTRUCTION）。重复实现 = 重复缺陷，删掉。
 * extraLines（决策产生的约束/指令）插在原子行之后、HKLF 之前。
 */
function renderIns(model: InsModel, extraLines: string[]): string {
  const base = generateIns(model).split('\n')
  const endIdx = base.findIndex((l) => /^HKLF\b/i.test(l.trim()))
  const at = endIdx >= 0 ? endIdx : base.length - 2
  base.splice(at, 0, ...extraLines)
  // 决策片段是在 generateIns 之后插进去的，没经过折行——必须在整份文件上重跑一次。
  // 否则一条 20 原子 SIMU 会以 91 列落盘，实测 SHELXL 报
  // ** INPUT INSTRUCTION … IS LONGER THAN 80 CHARACTERS ** 并拒收整份文件。
  // hyphenateIns 幂等，对已合规的行无副作用。
  const wrapped: string[] = []
  for (const line of base) for (const w of hyphenateIns(line)) wrapped.push(w)
  return wrapped.join('\n')
}

/** 校验决策的合法性（供 menu/工具层调用），返回错误信息或 null */
export function validateDecisions(decisions: Decision[]): string | null {
  for (const d of decisions) {
    try {
      compileDecision(d, emptyModel())
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  }
  return null
}

function emptyModel(): InsModel {
  return { cell: null, spaceGroup: 'P1', atoms: [], afixGroups: [], instructions: {}, fvarCount: 1 }
}
