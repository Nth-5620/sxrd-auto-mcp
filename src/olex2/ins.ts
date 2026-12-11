/**
 * INS 对象模型与解析器 —— 从 OLEX2 xlib/ins.cpp 的 ParseContext 状态机移植（BSD）。
 *
 * 关键设计（对应 OLEX2 分层模型）：
 *   - ParseContext 状态机：维护 Part/AFIX/RESI 栈
 *   - AFIX 是组对象（Pivot-Dependent 关系），而非原子简单属性
 *   - RefinementModel 统一管理精修参数
 *
 * 这是「LLM 不写 INS 文本」的地基：LLM 只产出结构化的 InsModel 决策对象，
 * 由本模块解析（.ins/.res → 对象）与生成（对象 → 合法 .ins 文本）。
 */

import { getElement, isElement, symbolFromLabel } from './elements.ts'

// ---------- 数据类型 ----------

export interface Cell {
  a: number
  b: number
  c: number
  alpha: number
  beta: number
  gamma: number
}

export interface Atom {
  name: string           // 如 "Cu1"
  element: string
  x: number
  y: number
  z: number
  sof: number            // 占有率（解码后的 0–1 值，用于计算/显示）
  /** SHELX 原始占位编码（如 "10.16667"）。round-trip 必须原样写回：直接写解码值 0.1667 会让
   *  SHELXL 把它当成 0.1667 的占位，模型化学式随之改变。 */
  sofRaw?: number
  uiso: number           // 等效各向同性（若无则默认）
  uAniso: number[] | null // 6 个椭球参数 U11..U23，各向异性时有
  part: number           // PART 编号（无序组分）
  afix: number           // AFIX 编码（H 几何/约束）
  resi: string | null    // RESI 残基
  specialPos: number      // SPEC 特殊位置
  isQpeak: boolean
  height: number          // Q 峰强度
}

export interface AfixGroup {
  type: number           // AFIX 编码
  pivot: string | null   // 枢纽原子名（显式枢纽时有）
  dependent: string[]    // 依赖原子
}

export interface InsModel {
  cell: Cell | null
  /** CELL 行的波长（Å）。旧实现丢弃它，round-trip 时写成 `CELL 1 …`——SHELX 会按 1 Å 辐射处理，
   *  这是"LLM 提交的 INS 总是出错"的直接来源之一。 */
  wavelength?: number
  /** TITL 原文。旧实现写死 `TITL ...`，每次 round-trip 都丢掉标题（Olex2 的
   *  SaveHeader 是把 GetTitle() 原样写回，从不替换）。 */
  title?: string
  spaceGroup: string     // 如 "P-1"
  atoms: Atom[]
  afixGroups: AfixGroup[]
  instructions: Record<string, string[]> // 指令名 → 参数
  fvarCount: number
  /** FVAR 自由变量的值（[osf, fv2, fv3…]）。此前只存个数不存值，占率解码不可能正确
   *  （审核报告 §4.3）。sof 引用 fv(m+1) 时缺省按 1（SHELX 语义）。 */
  fvar?: number[]
}

// ---------- 解析 ----------

export interface ParseResult {
  model: InsModel
  warnings: string[]
}

const ELEMENTS = /^([A-Z][a-z]?)/

/** SHELX 指令关键词全集（非原子行）。`parseIns` 用它拦截 `.res/.ins` 里
 * 形似原子行（首 token 大写字母开头 + 多列）但实为指令的行，避免误判成原子。
 * 例：`ZERR` 被误判成元素 Z、`UNIT` 被误判成 U（均会使 SQUEEZE 的 F_calc
 * 因这些"伪原子"的高 Z 而虚高，实测 F(000) 偏移）。 */
const INSTRUCTION_KEYWORDS = new Set([
  'TITL', 'REM', 'CELL', 'LATT', 'SYMM', 'SFAC', 'UNIT', 'ZERR', 'FVAR', 'MOLE',
  'MERG', 'WGHT', 'SIZE', 'TEMP', 'CONF', 'BOND', 'LIST', 'MORE', 'ABIN', 'FMAP',
  'ACTA', 'SHEL', 'PLAN', 'HKLF', 'END', 'PATT', 'ANIS', 'L.S.', 'LS', 'DCON',
  'OMIT', 'DFIX', 'SADI', 'SIMU', 'ISOR', 'DELU', 'RIGU', 'FLAT', 'EADP', 'EXYZ',
  'DANG', 'TWIN', 'TWIN', 'BASF', 'RTAB', 'EQIV', 'SAME', 'DEFS', 'BIND', 'CHIV',
  'NCSY', 'FREE', 'WPDB', 'NTRY', 'SHEL', 'SOME', 'GRID', 'NPRO', 'SNTP',
])

/** 从一行原子文本解析成 Atom（对应 _ParseAtom 的固定列逻辑）
 * SHELX 原子行格式：<label> <SFAC序号> x y z sof U... 
 *   label 形如 "C00A"、"N13B"、"Cu1"、"Q1"；SFAC序号对应 SFAC 表位置。
 *   元素优先从 label 前缀提取（C00A→C），SFAC序号作后备。
 */
function parseAtomLine(line: string, state: { part: number; afix: number; resi: string | null; partOccu: number; fvar: number[] }): Atom {
  const toks = line.trim().split(/\s+/)
  const label = toks[0]
  // 元素：从 label 前缀（C00A→C, N13B→N, Cu1→Cu）；Q 峰标签"Q1"单独处理
  const element = symbolFromLabel(label)
  const x = num(toks[2]), y = num(toks[3]), z = num(toks[4])
  const sofRaw = num(toks[5])
  let sof = decodeSof(sofRaw ?? 1, state.fvar)
  if (state.partOccu !== 0) sof = state.partOccu  // PART 占有率覆盖（PART 行已按同规则解码）
  let uiso = 1
  let uAniso: number[] | null = null
  if (toks.length >= 12) {
    // 椭球六参 [U11,U22,U33,U12,U13,U23]
    uAniso = toks.slice(6, 12).map(num) as number[]
    // 等效各向同性 U_eq = (U11+U22+U33)/3（对角平均，正确；旧代码错用全部6项/6）
    const ueq = (uAniso[0] + uAniso[1] + uAniso[2]) / 3
    uiso = ueq > 0 ? ueq : 0.02
  } else if (toks.length > 6) {
    uiso = num(toks[6]) ?? 0.02
  }
  // Q 峰判断：类型为 Q，或标签以 Q 开头
  const isQ = toks[1] === 'Q' || /^Q\d+$/.test(label) || element === 'Q'
  // Q 峰高度在行尾（Q 行固定 8 列：label sfac x y z sof 拥高，末列是峰高）
  const height = isQ ? (num(toks[toks.length - 1]) ?? 0) : 0
  return {
    name: label,
    element: isQ ? 'Q' : element,
    x, y, z,
    sof,
    sofRaw,
    uiso,
    uAniso,
    part: state.part,
    afix: state.afix,
    resi: state.resi,
    specialPos: 0,
    isQpeak: isQ,
    height,
  }
}

/**
 * 解析 INS 文件（或 .ins 字符串）→ InsModel。
 * 对应 OLEX2 TIns::LoadFromStrings + ParseContext 状态机。
 * 关键：先合并 SHELX 的 '=' 续行（80 列拆分），再逐行走状态机。
 */
export function parseIns(content: string): ParseResult {
  const warnings: string[] = []
  const model: InsModel = {
    cell: null,
    spaceGroup: 'P1',
    atoms: [],
    afixGroups: [],
    instructions: {},
    fvarCount: 1,
  }

  // 1) 预处理：合并 '=' 续行（物理上是一行，被 80 列拆分成两行）
  const lines = mergeContinuation(content.split(/\r?\n/))

  // 2) 解析上下文状态机
  const state = { part: 0, afix: 0, partOccu: 0, resi: null as string | null, fvar: [] as number[] }
  let pendingAfix = 0
  let pendingPart = 0
  let pendingPartOccu = 0
  let passedEnd = false

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const tok = line.split(/\s+/)
    const head = tok[0].toUpperCase()

    if (head.startsWith('TITL')) { model.title = line.slice(4).trim(); continue }
    if (head.startsWith('REM')) continue

    // 指令 + 状态机
    if (head === 'CELL') {
      model.cell = {
        a: num(tok[2]) ?? 0, b: num(tok[3]) ?? 0, c: num(tok[4]) ?? 0,
        alpha: num(tok[5]) ?? 90, beta: num(tok[6]) ?? 90, gamma: num(tok[7]) ?? 90,
      }
      const w = num(tok[1])
      if (w != null && w > 0) model.wavelength = w
    } else if (head === 'LATT') {
      // 保留原始 LATT 值（真实事故 2026-12-11）：旧实现把 `LATT -1` 映射成字符串 'P1'，
      // generateIns 再从中正则提取数字时失败、落回默认 'LATT 1'——等于把 P-1（有反演）静默改成
      // P1（无对称），SHELXL 于是按错误空间群精修、甚至拒绝整份文件。
      model.spaceGroup = `LATT ${tok.length > 1 ? tok[1] : '1'}`
    } else if (head === 'SFAC') {
      model.instructions['SFAC'] = tok.slice(1)
    } else if (head === 'FVAR') {
      model.fvarCount = Math.max(1, tok.length - 1)
      model.fvar = tok.slice(1).map(num).filter((v): v is number => v != null)
    } else if (head === 'PART') {
      // PART n [occu]：设置后续原子所属的分组（n=0 结束 PART）
      const p = num(tok[1]) ?? 0
      if (p !== 0) {
        pendingPart = p
        // PART n sof：sof 与原子行同编码（21 = 1×fv(3)），须按 FVAR 解码；
        // 字面量 10 是 SHELX 的「不改占率」缺省哨兵，不是占率 0。
        const rawOcc = num(tok[2])
        pendingPartOccu = rawOcc != null && rawOcc !== 10 ? decodeSof(rawOcc, model.fvar ?? []) : 0
      }
      else { state.part = 0; state.partOccu = 0 }
    } else if (head === 'AFIX') {
      // AFIX n：开启一个约束/加氢组，作用于其后整段原子（首原子为枢纽，其余为依赖）直至 AFIX 0。
      // 此前逐原子各成一组 → round-trip 产出 `AFIX 2/原子/AFIX 0/AFIX 2/…` 的语义错乱文件。
      const af = num(tok[1]) ?? 0
      pendingAfix = af
      if (af === 0) state.afix = 0
      else model.afixGroups.push({ type: af, pivot: null, dependent: [] })
    } else if (head === 'RESI') {
      state.resi = tok[1] ?? null
    } else if (head === 'HKLF') {
      model.instructions['HKLF'] = tok.slice(1)
    } else if (head === 'END') {
      // END 表示主文件结束；但 SHELXL 常把 Q 峰列表放在 END 之后。
      // 只标记结束，不打断——随后仅识别 Q 峰行。
      passedEnd = true
      continue
    } else if (['DFIX', 'SADI', 'SIMU', 'ISOR', 'DELU', 'RIGU', 'FLAT', 'EADP', 'EXYZ', 'DANG', 'OMIT'].includes(head)) {
      model.instructions[head] = tok.slice(1)
    } else if (head === 'ZERR') {
      // ZERR 晶胞参数误差（数值不参与原子）
      model.instructions['ZERR'] = tok.slice(1)
    } else if (head === 'UNIT') {
      model.instructions['UNIT'] = tok.slice(1)
    } else if (INSTRUCTION_KEYWORDS.has(head)) {
      // 其余 SHELX 指令（WGHT/L.S./PLAN/ACTA/TEMP/SIZE/BASF/TWIN/HTAB/SYMM/MOLE…）：
      // 存入 instructions 以便 ins_edit list 列全、applyDecisions→renderIns round-trip 不再
      // 丢指令破坏模型（此前直接丢弃——审核报告 §4.5#8）。
      // **SYMM 必须整行保留**（真实事故 2026-12-11）：操作写作 `-X, -Y, Z`（逗号后有空格），
      // 按空白切分会被拆成 `-X,` `-Y,` `Z` 三个 token，累积后 23 行变 69 段、每个操作也被截断。
      // 其余可重复指令同理累积（一行一份完整参数），不可重复的仍以后值为准。
      const args = head === 'SYMM' ? [line.slice(4).trim()] : tok.slice(1)
      model.instructions[head] = head === 'SYMM'
        ? [...(model.instructions[head] ?? []), ...args]
        : args
    } else if (passedEnd && /^Q\d+/.test(tok[0])) {
      // END 之后的 Q 峰行（Q 标签 + 坐标 + sof + 高度）
      const atom = parseAtomLine(line, state)
      atom.isQpeak = true
      model.atoms.push(atom)
    } else if (/^[A-Z][a-zA-Z0-9]*$/.test(tok[0]) && tok.length >= 5) {
      // 原子行：应用当前状态机的 PART/AFIX，解析原子，然后消费一次性状态
      if (pendingPart) { state.part = pendingPart; state.partOccu = pendingPartOccu; pendingPart = 0; pendingPartOccu = 0 }
      // pendingAfix 是**一次性**的：AFIX n 只在其后的第一行生效，之后由 state.afix 维持到 AFIX 0。
      // 旧实现从不清零，于是第一个 AFIX 之后的所有原子都被塞进同一组，generateIns 只按组输出，
      // 38 个原子被静默写成 12 个（本轮真实数据上实测）。
      if (pendingAfix) { state.afix = pendingAfix; pendingAfix = 0 }
      const atom = parseAtomLine(line, state)
      model.atoms.push(atom)
      if (state.afix !== 0) {
        // 归入当前打开的 AFIX 组：首个原子 = 枢纽，其余 = 依赖（SHELX 组语义）
        const g = model.afixGroups[model.afixGroups.length - 1]
        if (g && g.type === state.afix && g.pivot == null) g.pivot = atom.name
        else if (g && g.type === state.afix) g.dependent.push(atom.name)
        else model.afixGroups.push({ type: state.afix, pivot: atom.name, dependent: [] })
      }
      // 注意：SHELX 的 AFIX n 作用于集合；每个原子行带自身 afix，直至 AFIX 0。
      // 这里保持 state.afix 直到 AFIX 0（已在 AFIX 分支清空）。
    }
  }

  if (!model.cell) warnings.push('INS missing CELL instruction; unit cell unknown')
  if (model.atoms.length === 0) warnings.push('INS parsed 0 atoms')
  return { model, warnings }
}

/** 合并 SHELX '=' 续行（'=' 结尾的行 + 下一行 = 同一逻辑行） */
function mergeContinuation(lines: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i]
    // 行尾以 '=' 结尾（可能带空格）→ 合并下一行
    while (/\s*=\s*$/.test(l) && i + 1 < lines.length) {
      const cont = lines[++i].trim()
      l = l.replace(/\s*=\s*$/, '') + ' ' + cont
    }
    out.push(l)
  }
  return out
}

/** 从 .res 解析（原子行带更多信息，但格式与 .ins 原子行一致） */
export function parseRes(content: string): ParseResult {
  return parseIns(content)
}

// ---------- 生成 ----------

/** 生成一个合法 INS 文本（原子行固定列、80 列安全）。
 *
 * 平台实测（2026-12-11，逐条用真实 SHELXL 裁决）——这个函数以前有 5 处会让 SHELX 直接拒绝输出：
 *   1. `CELL 1 …`：把波长写成 1 Å（模型里根本没存波长）。→ 现在存并输出真实波长。
 *   2. 原子行的"类型"列写元素符号 → `** ATOM NAMES NOT ALLOWED **`，整份文件不被接受。
 *      该列必须是 SFAC 表里的**序号**（1..n）。
 *   3. 多个 SYMM 拼在一行 → `** MISPLACED SYMM INSTRUCTION **`（SHELX 只读每行一个操作）。
 *   4. 指令顺序：CELL → ZERR → LATT → SYMM×N → SFAC → UNIT → 其它 → 原子行（照抄 SHELX 自己的 .res 输出；
 *      LATT 在 SYMM 前报 MISPLACED，在 SYMM 后但 SFAC 前报 REPEATED LATT）。
 *   5. 占位写成 0–1 的小数**是合法的**（已实测：UNIT 与原子表按小数占位核算一致）。
 */
export function generateIns(model: InsModel): string {
  return generateInsEx(model).text
}

export interface GenerateInsResult {
  text: string
  /** 归一化过程中被修正的构造（标签截断/去重、SFAC 补元素、UNIT 补齐） */
  warnings: string[]
  lines: string[]
}

/** 生成 + 把归一化的修正作为 warning 返回（菜单层据此提示，不再静默改模型）。 */
export function generateInsEx(input: InsModel): GenerateInsResult {
  // 写入前归一化：对应 OLEX2 TIns::FixTypeListAndLabels（xlib/ins.cpp:1600）。
  // Olex2 不"检查"文件是否合法，它保证自己写不出不合法的构造——这里照做。
  const { model, warnings } = normalizeInsModel(input)
  const lines: string[] = []
  if (model.cell) {
    lines.push(`TITL ${model.title && model.title.trim() ? model.title.trim() : '...'}`)
    const wl = model.wavelength && model.wavelength > 0 ? model.wavelength : 0.71073
    lines.push(`CELL ${wl.toFixed(5)} ${model.cell.a.toFixed(6)} ${model.cell.b.toFixed(6)} ${model.cell.c.toFixed(6)} ${model.cell.alpha.toFixed(3)} ${model.cell.beta.toFixed(3)} ${model.cell.gamma.toFixed(3)}`)
    // ZERR 必须紧跟 CELL（SHELX 的指令顺序要求）。旧实现把它排到 FVAR 之后/原子行之后，
    // 于是 SHELXL 报 ** ZERR MISSING ** 并写出 0 字节 .res——本轮真实数据上实测到。
    if (model.instructions['ZERR']) lines.push(`ZERR ${model.instructions['ZERR'].join(' ')}`)
  }
  // SFAC/UNIT：normalizeInsModel 已保证「每个原子的元素都在 SFAC 里」且「UNIT 个数 = SFAC 个数」。
  const modelAtoms = model.atoms.filter((a) => !a.isQpeak)
  const sfac = model.instructions['SFAC'] ?? []
  const els: string[] = []
  for (const a of modelAtoms) if (!els.includes(a.element)) els.push(a.element)
  // 指令顺序照抄 SHELX 自己的输出（真实事故 2026-12-11，以真实 .res 为对照逐条试出来）：
  //   CELL → ZERR → LATT → SYMM×N → SFAC → UNIT → 其余指令 → 原子行
  // 把 LATT 放在 SYMM 之前会报 `MISPLACED SYMM INSTRUCTION`；放在 SYMM 之后但 SFAC 之前会报
  // `REPEATED LATT`——SHELX 期望的正是上面这个次序。
  const lattN = /LATT\s+(-?\d+)/.exec(model.spaceGroup ?? '')
  lines.push(`LATT ${lattN ? lattN[1] : '1'}`)
  if (model.instructions['SYMM']) for (const op of model.instructions['SYMM']) lines.push(`SYMM ${op}`)
  if (sfac.length) lines.push(`SFAC ${sfac.join(' ')}`)
  if (model.instructions['UNIT']) lines.push(`UNIT ${model.instructions['UNIT'].join(' ')}`)
  else if (els.length) {
    const counts = els.map((e) => String(modelAtoms.filter((a) => a.element === e).length))
    const pad = sfac.length - counts.length
    lines.push(`UNIT ${counts.concat(Array(Math.max(0, pad)).fill('0')).join(' ')}`)
  }
  lines.push(`FVAR ${(model.fvar && model.fvar.length ? model.fvar : [1]).map((v) => v.toFixed(5)).join(' ')}`)
  if (model.instructions['MOLE']) lines.push(`MOLE ${model.instructions['MOLE'].join(' ')}`)
  // 必须排在原子行之前的指令（SHELXL 报 `TEMP MUST PRECEDE ALL ATOMS`、`MISPLACED ...`）：
  // TEMP 与各类约束/加权/L.S. 都属于"作用于其后原子"的指令，写到最后面会被拒。
  const beforeAtoms = new Set(['TEMP', 'WGHT', 'L.S.', 'LS', 'BOND', 'LIST', 'FMAP', 'PLAN', 'ACTA', 'SHEL',
    'ANIS', 'DFIX', 'SADI', 'SIMU', 'ISOR', 'DELU', 'RIGU', 'FLAT', 'EADP', 'EXYZ', 'DANG', 'OMIT',
    'CONF', 'HTAB', 'SIZE', 'TWIN', 'BASF', 'RTAB', 'EQIV', 'SAME', 'CHIV', 'NCSY', 'FREE', 'MORE', 'ABIN'])
  for (const [k, v] of Object.entries(model.instructions)) {
    if (!beforeAtoms.has(k)) continue
    lines.push(`${k} ${v.join(' ')}`)
  }

  const typeOf = (a: Atom): string => {
    const i = sfac.findIndex((e) => e.toUpperCase() === a.element.toUpperCase())
    // 归一化已保证元素在 SFAC 表里。这里若还找不到，说明模型自相矛盾——**抛错**而不是
    // 默默写 '1'：写 1 等于把这个原子当成第一种元素，SHELX 不报错、化学式却是错的（实测）。
    if (i < 0) throw new Error(`[ins] atom ${a.name} (${a.element}) has no SFAC entry — refusing to write a type index that silently changes the element`)
    return String(i + 1)
  }
  const lineOf = (a: Atom) => atomToLine(a, typeOf(a))

  for (const g of model.afixGroups) {
    // 状态机：AFIX 组（展开为原子前导指令 + 原子行）
    lines.push(`AFIX ${g.type}`)
    if (g.pivot) lines.push(lineOf(model.atoms.find((a) => a.name === g.pivot) ?? atom(model, 'C')))
    for (const d of g.dependent) lines.push(lineOf(model.atoms.find((a) => a.name === d) ?? atom(model, 'H')))
    lines.push(`AFIX 0`)
  }
  // 剩下的非组原子（Q 峰不在这里：SHELX/Olex2 把 Q 峰写在 END 之后，用类型列 1 +
  // 末尾峰高；混进原子表会让 SHELX 当成真原子，或逼我们给 'Q' 造一条 SFAC）
  const grouped = new Set(model.afixGroups.flatMap((g) => [g.pivot, ...g.dependent]))
  for (const a of model.atoms) {
    if (a.isQpeak || grouped.has(a.name)) continue
    lines.push(lineOf(a))
  }

  // 约束与指令（SYMM/LATT/FVAR/MOLE 已按正确顺序输出，不能再重复）
  const emitted = new Set(['SFAC', 'UNIT', 'SYMM', 'LATT', 'FVAR', 'MOLE', 'HKLF', 'ZERR',
    // 已在上面的 "beforeAtoms" 段输出，这里不能再重复
    'TEMP', 'WGHT', 'L.S.', 'LS', 'BOND', 'LIST', 'FMAP', 'PLAN', 'ACTA', 'SHEL',
    'ANIS', 'DFIX', 'SADI', 'SIMU', 'ISOR', 'DELU', 'RIGU', 'FLAT', 'EADP', 'EXYZ', 'DANG', 'OMIT',
    'CONF', 'HTAB', 'SIZE', 'TWIN', 'BASF', 'RTAB', 'EQIV', 'SAME', 'CHIV', 'NCSY', 'FREE', 'MORE', 'ABIN'])
  for (const [k, v] of Object.entries(model.instructions)) {
    if (emitted.has(k)) continue
    lines.push(`${k} ${v.join(' ')}`)
  }
  lines.push(model.instructions['HKLF'] ? `HKLF ${model.instructions['HKLF'].join(' ')}` : `HKLF 4`)
  lines.push(`END`)
  // Q 峰：ENX 之后，`label 1 x y z sof 0.05 height`（对应 Olex2 SaveToStrings 末尾的 peaks 循环）。
  // 类型列固定 1，不参与 SFAC；SHELX 只把它当差值峰打印。
  for (const a of model.atoms) {
    if (!a.isQpeak) continue
    const sof = a.sofRaw != null ? a.sofRaw.toFixed(5) : a.sof.toFixed(5)
    lines.push(`${a.name} 1 ${a.x.toFixed(4)} ${a.y.toFixed(4)} ${a.z.toFixed(4)} ${sof} 0.05 ${(a.height ?? 0).toFixed(2)}`)
  }
  // 折行用 OLEX2 HyphenateIns 的忠实移植（xlib/ins.cpp:1566）：断在空格处、行尾 " ="、
  // 续行以空格开头。旧实现按 80 列硬切并在行尾补 "="，续行不带前导空格——
  // 实测 SHELX 直接 ** BAD CONTINUATION LINE ** / `IS LONGER THAN 80 CHARACTERS`。
  const wrapped: string[] = []
  for (const line of lines) for (const w of hyphenateIns(line)) wrapped.push(w)
  return { text: wrapped.join('\n') + '\n', warnings, lines: wrapped }
}

/** 写入前归一化模型 —— 对应 OLEX2 TIns::FixTypeListAndLabels + LabelCorrector
 *  （xlib/ins.cpp:1600、xlib/label_corrector.h）。
 *
 * Olex2 之所以"从不会把 SHELX 惹毛"，不是因为它在写之前校验格式，而是因为**它根本不生成文本**：
 * 文本是内部模型（TAsymmUnit/RefinementModel）的序列化，而序列化前会把模型里那几类
 * 会在 SHELX 里致命的构造直接修好。这个函数就是那一步。每条都对应本轮用真实 SHELXL
 * 实测出来的错误：
 *   - 标签 >4 字符                      → `** ATOM NAMES NOT ALLOWED **`
 *   - 同 residue/part 里标签重复          → `** DUPLICATE ATOM X IN RESIDUE 0 WITH PART NUMBER 0 **`
 *   - 原子元素不在 SFAC 表                → 类型列无对应序号，只能写 1（静默改成第一种元素）
 *   - UNIT 个数 ≠ SFAC 个数               → SHELX 写出 **0 字节 .res**，.lst 里没有任何 `**` 错误行
 *   - 标签里有空格/制表符/下划线           → 标签被切成两列，整行错位
 */
export function normalizeInsModel(input: InsModel): { model: InsModel; warnings: string[] } {
  const warnings: string[] = []
  const model: InsModel = {
    cell: input.cell,
    wavelength: input.wavelength,
    title: input.title,
    spaceGroup: input.spaceGroup,
    atoms: input.atoms.map((a) => ({ ...a, uAniso: a.uAniso ? [...a.uAniso] : null })),
    afixGroups: input.afixGroups.map((g) => ({ ...g, dependent: [...g.dependent] })),
    instructions: Object.fromEntries(Object.entries(input.instructions).map(([k, v]) => [k, [...v]])),
    fvarCount: input.fvarCount,
    fvar: input.fvar ? [...input.fvar] : undefined,
  }

  // ---- 1) 标签归一化（LabelCorrector：去空格/下划线、截到最大长度、全局唯一）----
  const MAX_LABEL = 4 // SHELX 实测上限：5 字符标签 → ATOM NAMES NOT ALLOWED
  const used = new Set<string>()
  for (const a of model.atoms) {
    if (a.isQpeak) continue
    const raw = a.name
    let lab = raw.replace(/[\s_]+/g, '').replace(/[^A-Za-z0-9]/g, '')
    if (!lab) lab = `${a.element}${model.atoms.indexOf(a) + 1}`
    if (lab.length > MAX_LABEL) lab = lab.slice(0, MAX_LABEL)
    if (!/^[A-Za-z]/.test(lab)) lab = `X${lab}`.slice(0, MAX_LABEL)
    // 去重：同元素递增编号（C1/C2/…），与 Olex2 LabelIterator 的行为一致
    if (used.has(lab.toUpperCase())) {
      const el = (a.element && /^[A-Za-z]{1,2}$/.test(a.element) ? a.element : lab.replace(/[^A-Za-z]/g, '').slice(0, 2)) || 'X'
      let n = 1
      let cand = `${el}${n}`
      while (used.has(cand.toUpperCase()) || cand.length > MAX_LABEL) { n++; cand = `${el.slice(0, 2)}${n}` }
      warnings.push(`label "${raw}" duplicates another atom — renamed to "${cand}" (SHELX: DUPLICATE ATOM)`)
      lab = cand
    }
    used.add(lab.toUpperCase())
    if (lab !== raw) {
      // 重名已在上面单独提示过，这里只补"格式不合法"的情况
      if (!warnings.some((w) => w.includes(`"${raw}"`))) {
        warnings.push(`label "${raw}" is not a valid SHELX label (max ${MAX_LABEL} chars, no spaces/underscores) — written as "${lab}"`)
      }
      // AFIX 组 / 约束指令里引用的是旧名，必须一起改（否则 DFIX 指向不存在的原子）
      for (const g of model.afixGroups) {
        if (g.pivot === a.name) g.pivot = lab
        g.dependent = g.dependent.map((d) => (d === a.name ? lab : d))
      }
      for (const [k, v] of Object.entries(model.instructions)) {
        if (k === 'SYMM') continue
        model.instructions[k] = v.map((tok) => (tok === a.name ? lab : tok))
      }
    }
    a.name = lab
  }

  // ---- 2) SFAC 覆盖所有元素（FixTypeListAndLabels 的 AddUserContent 分支）----
  const sfac = model.instructions['SFAC']?.length
    ? [...model.instructions['SFAC']]
    : (() => {
        const els: string[] = []
        for (const a of model.atoms) if (!a.isQpeak && !els.includes(a.element)) els.push(a.element)
        return els
      })()
  for (const a of model.atoms) {
    if (a.isQpeak) continue
    if (!sfac.some((e) => e.toUpperCase() === a.element.toUpperCase())) {
      sfac.push(a.element)
      warnings.push(`SFAC did not contain ${a.element} (atom ${a.name}) — appended as type ${sfac.length} instead of writing type 1 (= first element)`)
    }
  }
  if (sfac.length) model.instructions['SFAC'] = sfac

  // ---- 3) UNIT 个数对齐 SFAC（SaveSfacUnit：缺的补 0，多的截断）----
  if (sfac.length) {
    const stored = model.instructions['UNIT']
    if (stored) {
      if (stored.length < sfac.length) {
        model.instructions['UNIT'] = [...stored, ...Array(sfac.length - stored.length).fill('0')]
        warnings.push(`UNIT had ${stored.length} values for ${sfac.length} SFAC entries — padded with 0 (SHELX writes a 0-byte .res on a mismatch, with no ** error line)`)
      } else if (stored.length > sfac.length) {
        model.instructions['UNIT'] = stored.slice(0, sfac.length)
        warnings.push(`UNIT had ${stored.length} values for ${sfac.length} SFAC entries — truncated to ${sfac.length}`)
      }
    } else {
      const counts = sfac.map((e) => String(model.atoms.filter((a) => !a.isQpeak && a.element.toUpperCase() === e.toUpperCase()).length))
      model.instructions['UNIT'] = counts
    }
  }

  return { model, warnings }
}

function atom(model: InsModel, element: string): Atom {
  return {
    name: `${element}1`, element, x: 0, y: 0, z: 0, sof: 1, uiso: 0.02,
    uAniso: null, part: 0, afix: 0, resi: null, specialPos: 0, isQpeak: false, height: 0,
  }
}

/** 原子 → 固定列 INS 行。
 *  类型列必须是 SFAC 序号（元素符号会触发 `** ATOM NAMES NOT ALLOWED **`，整份文件不被 SHELX 接受）。
 *  不传 type 时退回元素符号（仅供显示/调试，不要直接喂 SHELX）。 */
/** 原子 → SHELX **固定列宽**原子行（对应 SHELXL .res 的真实布局，实测列位）：
 *
 *     0–3   label      4–7   SFAC 序号    8–17  x      18–27 y
 *    28–37  z         38–47  sof          48–57  U
 *
 * 这三条都是真实事故（2026-12-11）：
 *   - 类型列写元素符号 → `** ATOM NAMES NOT ALLOWED **`
 *   - 整行加一个前导空格 / 字段宽度用 8 或 9 → SHELX 列解析错位，报 `NO ATOMS FOR SFLS`
 *     （SHELX 按**列**读，不按空白切分；行宽必须恰好对齐）
 *   - sof 用解码后的 0.1667 而不是原始 raw 编码 → 占位被当成 0.1667
 */
export function atomToLine(a: Atom, type?: string): string {
  const f = (v: number, w: number, d: number) => v.toFixed(d).padStart(w)
  const label = a.name.slice(0, 4).padEnd(4)
  const typ = String(type ?? a.element).slice(0, 4).padStart(4)
  const sofRaw = a.sofRaw != null ? a.sofRaw.toFixed(5) : a.sof.toFixed(5)
  return `${label}${typ}${f(a.x, 10, 5)}${f(a.y, 10, 5)}${f(a.z, 10, 5)}${sofRaw.padStart(10)}${f(a.uiso, 10, 5)}`
}

/** 把一行 INS 折成 ≤ sz 的若干行 —— **逐行移植** OLEX2 TIns::HyphenateIns
 *  （xlib/ins.cpp:1566，默认 sz = 79）。规则全部用真实 SHELXL-2019/3 实测确认：
 *
 *   - 断点取「sz−3 之前的最后一个空格」，所以从不把数字/标签劈成两半；
 *   - 被断行以 ` =` 结尾（空格可有可无，实测两种都接受）；
 *   - **续行必须以空格开头**——这是 SHELX 判断"这是上一行的续行"的唯一依据。
 *     实测：行尾有 `=` 但续行不带前导空格 → `** BAD CONTINUATION LINE **`；
 *   - 拼接时 SHELX 在断点处插入一个空格，所以剪断在 token 中间等于把 "11" 变成 "1 1"
 *     （实测 → `** WRONG NUMBER OF NUMERICAL PARAMETERS **`）。
 *
 * 因此这里对「整行没有任何可断空格」的情况直接抛错，而不是硬切：硬切一定改数据。
 * 唯一例外是纯描述文本（TITL / REM）：那里插入一个空格不改变任何科学内容，允许硬切
 * （Olex2 的 HyphenateIns 对所有行都硬切，我们只在文本行保留这个行为）。
 */
export function hyphenateIns(line: string, sz = 79): string[] {
  const out: string[] = []
  const isProse = /^\s*(TITL|REM)\b/i.test(line)
  let tmp = line
  let multiLine = false
  let added = false
  while (tmp.length >= sz) {
    multiLine = true
    const sp = tmp.lastIndexOf(' ', sz - 3)
    if (sp > 0) {
      // 续行前缀空格（Olex2 的 `added` 标志）；首段不加，避免被 SHELX 当成上一行的续行
      let piece = added ? ' ' : ''
      piece += tmp.slice(0, sp)
      if (piece && !piece.endsWith(' ')) piece += ' '
      piece += '='
      out.push(piece)
      tmp = tmp.slice(sp + 1)
      added = true
    } else if (isProse) {
      // 文本行（标题/注释）没有空格可断：硬切，续行同样以空格开头
      const prefix = added ? ' ' : ''
      const cut = sz - 2 - prefix.length // 留给 " ="（总长 ≤ sz）
      out.push(prefix + tmp.slice(0, cut) + ' =')
      tmp = tmp.slice(cut)
      added = true
    } else {
      throw new Error(
        `[ins] cannot wrap a ${line.length}-char INS line without splitting a token: ${JSON.stringify(line.slice(0, 40))}… — ` +
        'SHELX joins continuations with a space, so a hard cut silently changes the value. Shorten the label/list instead.',
      )
    }
  }
  if (tmp) {
    if (multiLine) tmp = ' ' + tmp
    out.push(tmp)
  }
  return out
}

/** 兼容旧名：把一组行按 HyphenateIns 规则折到 ≤80 列。 */
export function ensure80Col(lines: string[], sz = 79): string[] {
  const out: string[] = []
  for (const line of lines) for (const w of hyphenateIns(line, sz)) out.push(w)
  return out
}

// ---------- 工具 ----------

function num(s: string | undefined): number | undefined {
  if (s == null) return undefined
  const n = parseFloat(s)
  return Number.isFinite(n) ? n : undefined
}

/** SHELX sof 编码解码（SHELX 手册语义：sof = s + 10m → 占率 = s × fv(m+1)；
 * fv(1)=osf=FVAR 首值，fv(2)= 第二个值…；引用了不存在的自由变量时按 1）。
 * 实测样例验证：`10.125`（特殊位置固定占率 0.125，fv2 缺省 1）→ 0.125；
 * `11.0` → 1×fv(2)；`21.0` → 1×fv(3)（此前 `21-10=11` 的荒谬值直落下游——审核报告 §4.3）；
 * FVAR 1.0 0.69 时 `11.0` → 0.69（精修出的真实主组分占率，此前恒输出 1）。 */
function decodeSof(s: number | undefined, fvar: number[] = []): number {
  if (s == null || Number.isNaN(s)) return 1
  if (s < 10) return s
  const m = Math.floor(s / 10)
  const rest = s - 10 * m
  const fv = fvar[m]
  return rest * (fv != null && Number.isFinite(fv) ? fv : 1)
}

function formatCol(v: number, width: number, decimals: number): string {
  const s = v.toFixed(decimals)
  return s.padStart(width)
}

// 简单 ljust / trimEnd（避免 TS target 无 String.prototype 兼容问题）
function trimEnd(s: string): string {
  return s.replace(/\s+$/, '')
}
