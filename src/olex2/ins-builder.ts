/**
 * ins-builder.ts —— 由「化学信息 + 晶胞 + 空间群」生成一份可被 SHELXT/SHELXL 接受的 .ins，
 * 以及对任意 .ins/.res 做静态体检（lint）。纯逻辑、零 I/O，可用 node 单测。
 *
 * 为什么需要（平台实测，2026-12-11）：
 *   新手只有仪器导出的 .hkl，没有 .ins；让 LLM 凭记忆手写 .ins 的结果是一半反射当负 F、
 *   CELL 写占位值 1、UNIT 全填 266、SFAC 里混进 Cd/Cl。SHELX 要么直接中止，要么给出
 *   化学式荒唐的"解"。与其让 LLM 自由发挥，不如把它知道的东西（元素组成、Z、晶胞、空间群）
 *   变成结构化输入，由这里确定性地渲染 + 校验。
 *
 * 已用真实 SHELX 核对的约定（每条都在 testbench 有对应场景）：
 *   - HKLF 4 的第 4/5 列是 F² 与 σ(F²)（HKLF 3 才是 F/σ(F)）。本生成器不写反射，只写 HKLF 4 指令。
 *   - LATT 符号：正值 = 中心对称（SHELX 自动补反演并闭包），负值 = 非中心对称。
 *     symmlib.xld 的 LATT 属性已经是这个约定（Pm-3m=1、P-1=1、P1=-1、Fm-3m=4），直接沿用。
 *   - SYMM 只列"非恒等的基本操作"，LATT 的中心平移由 SHELX 展开（F 心 4 倍、I 心 2 倍）。
 *   - UNIT = Z × 每个化学式单元的元素数，顺序必须与 SFAC 一致；部分占位允许小数。
 */
import { getCenteringFor, type SpaceGroup, type Symop } from './symm.ts'
import { isElement } from './elements.ts'

export interface InsSpec {
  /** TITL 行（数据基名；不要含空格，SHELX 用文件名找 .hkl） */
  title: string
  wavelength: number
  /** a b c alpha beta gamma */
  cell: [number, number, number, number, number, number]
  /** 空间群（symmlib 里的名字，如 "P-1"、"Pm-3m"、"Fm-3m"、"P21/c"） */
  spaceGroup: SpaceGroup
  /** 化学式（有序：元素 → 每个化学式单元的原子数）。顺序决定 SFAC/UNIT 的顺序。 */
  formula: Array<[string, number]>
  /** 每个晶胞的化学式单元数 */
  Z: number
  /** 测量温度（K）；null = 不写 TEMP */
  temperature?: number | null
  /** 额外指令（原样追加在 HKLF 之前），例如 BOND、LIST 6、ACTA */
  extra?: string[]
}

export interface InsBuildResult {
  text: string
  lines: string[]
  /** 由空间群推出的 SHELX 指令 */
  derived: { latt: number; symmCount: number; centering: number; unit: number[]; sfac: string[] }
  warnings: string[]
}

const f6 = (v: number) => (Number.isInteger(v) ? v.toFixed(1) : String(+v.toFixed(6)))

/** 把 Symop 渲染成 SHELX 的 SYMM 表达式（矩阵 + 平移 → "X,-Y+1/2,Z"）。 */
export function symopToExpr(op: Symop): string {
  const m = op.matrix
  const t = op.translation ?? [0, 0, 0]
  if (!m) throw new Error('symopToExpr: symop has no matrix (parseSymop 未提供矩阵)')
  const axes = ['X', 'Y', 'Z']
  return [0, 1, 2].map((row) => {
    let s = ''
    for (let col = 0; col < 3; col++) {
      const c = m[row][col]
      if (Math.abs(c) < 1e-9) continue
      s += (c > 0 ? (s ? '+' : '') : '-') + (Math.abs(c) === 1 ? '' : `${Math.abs(c)}*`) + axes[col]
    }
    const tr = t[row]
    if (Math.abs(tr) > 1e-9) {
      const frac = Math.abs(tr - 0.5) < 1e-9 ? '1/2' : Math.abs(tr - 1 / 3) < 1e-6 ? '1/3' : Math.abs(tr - 2 / 3) < 1e-6 ? '2/3' : String(+tr.toFixed(6))
      s += (tr > 0 ? '+' : '-') + frac
    }
    return s || '0'
  }).join(',')
}

const isIdentity = (op: Symop) => !!op.matrix && !!op.translation &&
  op.matrix.every((r, i) => r.every((v, j) => (i === j ? Math.abs(v - 1) < 1e-9 : Math.abs(v) < 1e-9))) &&
  op.translation.every((v) => Math.abs(v) < 1e-9)

const isInversion = (op: Symop) => !!op.matrix && !!op.translation &&
  op.matrix.every((r, i) => r.every((v, j) => (i === j ? Math.abs(v + 1) < 1e-9 : Math.abs(v) < 1e-9))) &&
  op.translation.every((v) => Math.abs(v) < 1e-9)

/** 行列式：+1 = 正当操作（旋转），-1 = 非正当（反演/镜面/映轴）。 */
function detOf(op: Symop): number {
  const m = op.matrix!
  return m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
    - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
    + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
}

/**
 * SHELX 的 SYMM 只写**正当操作（旋转，det=+1）**；反演由正 LATT 自动补齐，非正当操作
 * （det=−1，如镜面 m、−3、−4）由"反演 × 正当操作"生成。而 parseSpaceGroups 为了几何展开
 * 已经把闭包（含反演、含恒等）都算好了——直接把它全部写进 SYMM 会让 SHELX 再乘一次中心平移，
 * 操作数翻倍、晶胞内容对不上（实测：Fm-3m 写出 47 行 → SHELX 展开 384 个操作）。
 * 所以这里只取"非恒等的正当操作"，与 symmlib 原始条目一致（Fm-3m 23 行、Pm-3m 23 行、P21/c 1 行）。
 */
function generatorOps(sg: SpaceGroup): Symop[] {
  return sg.symops.filter((op) => !!op.matrix && !isIdentity(op) && detOf(op) > 0)
}

/** 生成 .ins 文本。不写任何原子行——SHELXT 从 HKLF + CELL + SFAC/UNIT 起步。 */
export function buildIns(spec: InsSpec): InsBuildResult {
  const warnings: string[] = []
  const { cell } = spec
  if (cell.some((v) => !Number.isFinite(v))) throw new Error('CELL 含非有限数值')
  if (cell.slice(0, 3).some((v) => v <= 0)) throw new Error('CELL 的 a/b/c 必须为正')
  if (cell.slice(3).some((v) => v <= 0 || v >= 180)) throw new Error('CELL 的角度必须在 (0,180) 内')
  if (!(spec.wavelength > 0.1 && spec.wavelength < 10)) throw new Error(`波长不合理：${spec.wavelength}`)
  if (!(spec.Z > 0)) throw new Error(`Z 必须为正：${spec.Z}`)
  if (!spec.formula.length) throw new Error('化学式为空')

  const sg = spec.spaceGroup
  const latticeSign = sg.latt // 正 = 中心对称（SHELX 补反演），负 = 非中心对称
  const centering = getCenteringFor(latticeSign).length
  const baseOps = generatorOps(sg)
  const needInversion = latticeSign > 0
  // 估算生成的操作数（仅用于体检提示；精确闭包由 SHELX 自己做）
  const properCount = baseOps.length + 1 // + 恒等
  const inversionExtra = needInversion ? properCount : 0
  const totalOps = (properCount + inversionExtra) * centering
  if (totalOps > 192) warnings.push(`按 LATT/SYMM 展开约 ${totalOps} 个操作，超过晶体学上限 192——请核对空间群`)

  const sfac = spec.formula.map(([el]) => el)
  const unit = spec.formula.map(([, n]) => +(n * spec.Z).toFixed(6))
  const dup = sfac.filter((el, i) => sfac.indexOf(el) !== i)
  if (dup.length) throw new Error(`化学式里元素重复：${[...new Set(dup)].join(', ')}`)

  const lines: string[] = [
    `TITL ${spec.title}`,
    `CELL ${f6(spec.wavelength)} ${cell.map(f6).join(' ')}`,
    `ZERR ${spec.Z} 0 0 0 0 0 0`,
    `LATT ${latticeSign}`,
  ]
  for (const op of baseOps) lines.push(`SYMM ${symopToExpr(op)}`)
  lines.push(`SFAC ${sfac.join(' ')}`)
  lines.push(`UNIT ${unit.join(' ')}`)
  if (spec.temperature != null) lines.push(`TEMP ${f6(spec.temperature)}`)
  for (const e of spec.extra ?? []) if (e.trim()) lines.push(e.trim())
  lines.push('HKLF 4', 'END')

  // 电子数/体积合理性（18 Å³/非氢原子是经验值，只作提示）
  const v = cellVolume(cell)
  const zSum = spec.formula.reduce((s, [, n]) => s + n, 0) * spec.Z
  const perAtom = v / Math.max(zSum, 1)
  if (perAtom < 8) warnings.push(`晶胞体积/原子数 = ${perAtom.toFixed(1)} Å³ 偏小（<8），Z 或化学式可能偏大`)
  if (perAtom > 40) warnings.push(`晶胞体积/原子数 = ${perAtom.toFixed(1)} Å³ 偏大（>40），Z 或化学式可能偏小`)

  return { text: lines.join('\r\n') + '\r\n', lines, derived: { latt: latticeSign, symmCount: baseOps.length, centering, unit, sfac }, warnings }
}

export function cellVolume([a, b, c, al, be, ga]: [number, number, number, number, number, number]): number {
  const r = (d: number) => (d * Math.PI) / 180
  const ca = Math.cos(r(al)), cb = Math.cos(r(be)), cg = Math.cos(r(ga))
  return a * b * c * Math.sqrt(Math.max(0, 1 - ca * ca - cb * cb - cg * cg + 2 * ca * cb * cg))
}

/** 解析化学式："C7 H5 Br O2" / "C7H5BrO2" / "C7 H5 Br1 O2" → [['C',7],['H',5],['Br',1],['O',2]] */
export function parseFormula(text: string): Array<[string, number]> {
  const t = String(text ?? '').replace(/\s+/g, '')
  if (!t) throw new Error('化学式为空')
  const out: Array<[string, number]> = []
  const re = /([A-Z][a-z]?)(\d*\.?\d*)/g
  let m: RegExpExecArray | null
  let consumed = 0
  while ((m = re.exec(t))) {
    if (m.index !== consumed) throw new Error(`化学式无法解析（位置 ${consumed}）：${text}`)
    consumed = m.index + m[0].length
    const el = m[1]
    const n = m[2] === '' ? 1 : Number(m[2])
    if (!Number.isFinite(n) || n <= 0) throw new Error(`化学式里 ${el} 的数量无效：${m[2]}`)
    out.push([el, n])
  }
  if (consumed !== t.length) throw new Error(`化学式无法解析（尾部）：${text}`)
  if (!out.length) throw new Error('化学式为空')
  return out
}

export interface LintIssue {
  /** 稳定的机器可读标签（preflight 据此区分"求解也需要"与"只有精修才需要"） */
  code: string
  message: string
}

export interface InsLint {
  errors: string[]
  /** errors 的子集：这些会让 SHELX 直接拒收（0 字节 .res）或静默丢数据。
   *  跑 SHELX 前的 preflight 只看这一组——「UNIT 是占位值」这类化学问题不该拦住精修。 */
  fatal: LintIssue[]
  warnings: string[]
  info: {
    cell?: number[]
    wavelength?: number
    latt?: number
    symmCount?: number
    sfac?: string[]
    unit?: number[]
    hklf?: number
    hasAtoms: boolean
    title?: string
  }
}

const ELEMENT_RE = /^[A-Z][a-z]?$/
/** SHELX 读 SFAC 时按大小写不敏感匹配元素（实测 `SFAC C H N O S ZN` 完全正常，
 *  而 `Uu`/`Qq` 直接 `** UNKNOWN ELEMENT **`）。所以这里规范化后查真实元素表，
 *  不能只用正则——正则会把合法的 `ZN` 判成错误。 */
function isShexElement(sym: string): boolean {
  if (!/^[A-Za-z]{1,2}$/.test(sym)) return false
  return isElement(sym.charAt(0).toUpperCase() + sym.slice(1).toLowerCase())
}
const KEYWORDS = new Set('TITL CELL ZERR LATT SYMM SFAC UNIT TEMP HKLF END REM L.S. BOND LIST FMAP PLAN FVAR WGHT DEFS ANIS ACTA HTAB CONF DELU SIMU RIGU SADI CHIV EADP EQIV DFIX DANG BUMP ISOR NAG SAME FREE MORE OMIT EXTI SWAT ABIN BIND CALL CENT CHAN COMM DAMP EDIT ENSG ENSX GRID HELP HFIX LAUE MERG MOLE MOVE MPLA NEUT NONN NOVP OBLX PART PRSI RESI RTAB SHEL SPEC TWIN XNMA SIZE WPDB FLAT HADM ADPS DISP SUMP REST WMAT TWST NCSY RENUM FONT WRDA'.split(' '))

/** 原子行判定：标签 + 整数类型 + 至少 3 个浮点数（与下面的原子分支同一口径）。 */
function isKnownAtomLine(line: string): boolean {
  const t = line.split(/\s+/)
  if (t.length < 6 || !/^[A-Za-z]/.test(t[0]) || !/^\d+$/.test(t[1] ?? '')) return false
  return (line.match(/-?\d+\.\d+/g) ?? []).length >= 3
}

/**
 * 静态体检：只做「不需要跑 SHELX 就能确定」的检查。
 *
 * 每一条都对应 2026-12-11 用本仓库 bin/shelxl.exe（SHELXL-2019/3）实测到的真实拒收/静默
 * 失败，不是从手册抄的：
 *
 * | 输入构造                         | SHELXL 的反应                                  | 后果 |
 * |----------------------------------|-----------------------------------------------|------|
 * | 任一指令行 >80 列（尾部空格不算）  | `** INPUT INSTRUCTION … IS LONGER THAN 80 CHARACTERS **` | 0 字节 .res |
 * | 行尾 `=` 但续行不以空格开头        | `** BAD CONTINUATION LINE **`                  | 0 字节 .res |
 * | 只以空格开头（无 `=`）的数据行      | **无任何报错**，该行被丢弃                       | 若丢掉的是 UNIT 的一个数 → 0 字节 .res，.lst 里连 `**` 都没有 |
 * | 同 part 内标签重复                | `** DUPLICATE ATOM X IN RESIDUE 0 WITH PART NUMBER 0 **` | 0 字节 .res |
 * | 标签 >4 字符                      | `** ATOM NAMES NOT ALLOWED **`                 | 0 字节 .res |
 * | 类型列写元素符号/超出 SFAC 序号     | `** ATOM NAMES NOT ALLOWED **`                 | 0 字节 .res |
 * | 缺 ZERR（哪怕有原子也一样）        | `** ZERR MISSING **`                           | 0 字节 .res |
 * | SYMM 出现在 SFAC/原子之后          | `** MISPLACED SYMM INSTRUCTION **`             | 0 字节 .res |
 * | 一行写多个 SYMM                   | `** MISPLACED SYMM INSTRUCTION **`             | 0 字节 .res |
 * | LATT 出现在 SYMM 之后             | `** REPEATED LATT INSTRUCTION **`              | 0 字节 .res |
 * | UNIT 出现在 SFAC 之前             | `** SFAC MISSING **`                           | 0 字节 .res |
 * | TEMP 出现在原子之后               | `** TEMP MUST PRECEDE ALL ATOMS **`            | 0 字节 .res |
 * | UNIT 个数 ≠ SFAC 个数             | **无任何报错**                                  | 0 字节 .res（最阴的一种） |
 */
export function lintIns(text: string): InsLint {
  const errors: string[] = []
  const fatal: string[] = []
  const warnings: string[] = []
  /** 记录"这条一定会让 SHELX 拒收输入"的错误（同时进 errors 供人读）。 */
  const fail = (code: string, msg: string) => { errors.push(msg); fatal.push({ code, message: msg }) }
  const info: InsLint['info'] = { hasAtoms: false }
  const rawLines = text.split(/\r?\n/)
  let sawEnd = false
  let sawZerr = false
  // 指令阶段（实测的硬顺序：CELL/ZERR → LATT/SYMM → SFAC → UNIT → 原子）
  const STAGE = { none: 0, cell: 1, lattsymm: 2, sfac: 3, unit: 4, atoms: 5 } as const
  let stage: number = STAGE.none
  const labels = new Map<string, number>() // `${label}/${part}` → 行号
  let part = 0
  /** TITL 允许跨行：SHELXL 把非关键字行静默忽略，Olex2 就靠这个写多行标题
   *  （`TITL …` 后跟 `final3.res` / `created by SHELXL-2019/3 …`，带缩进或不带都见过）。
   *  这些行必须与"被静默丢弃的孤立数据行"区分开，否则真实 .res 全被误报。 */
  let inTitleBlock = false

  for (let li = 0; li < rawLines.length; li++) {
    const raw = rawLines[li]
    // 1) 列宽：SHELX 只裁掉尾部空格后再判 80 列（实测尾部补空格到 85 列可通过）
    if (raw.replace(/\s+$/, '').length > 80) {
      fail('line-too-long', `第 ${li + 1} 行超过 80 列（${raw.replace(/\s+$/, '').length}）——SHELXL 报 INPUT INSTRUCTION … IS LONGER THAN 80 CHARACTERS 并拒收整份文件：${raw.trim().slice(0, 40)}…`)
    }
    // 2) 续行：'=' 结尾的行，下一行必须以空格开头（实测唯一被接受的组合，
    //    对 SIMU/UNIT 和原子行都一样：无前导空格 → BAD CONTINUATION LINE）
    if (/\=\s*$/.test(raw) && !raw.trim().startsWith(';')) {
      const next = rawLines[li + 1]
      if (next != null && next !== '' && !/^\s/.test(next)) {
        fail('bad-continuation', `第 ${li + 1} 行以 '=' 结尾，但下一行不是以空格开头的续行——SHELXL 报 BAD CONTINUATION LINE`)
      }
    }
    // 3) 孤立的前导空格行：SHELX 无报错地丢弃（只有 TITL/REM 的多行标题里合法）
    if (/^\s+\S/.test(raw) && li > 0) {
      const prev = rawLines[li - 1] ?? ''
      const prevKw = /^\s*([A-Za-z][A-Za-z0-9.]*)/.exec(prev)?.[1]?.toUpperCase() ?? ''
      const prevIsTitlBlock = inTitleBlock || prevKw === 'TITL' || prevKw === 'REM'
      if (!/\=\s*$/.test(prev) && !prevIsTitlBlock) {
        fail('dropped-line', `第 ${li + 1} 行以空格开头但上一行没有 '=' 续行标记——SHELX 会静默丢弃这一行的内容：${raw.trim().slice(0, 40)}`)
      }
      // 缩进行继续留在标题块里（Olex2 的 `TITL … / final3.res / created by SHELXL…` 就是这种）
      if (inTitleBlock) continue
      continue
    }

    const line = raw.trim()
    if (!line || line.startsWith('REM') || line.startsWith(';')) continue
    const kw = /^([A-Za-z][A-Za-z0-9.]*)/.exec(line)?.[1]?.toUpperCase() ?? ''
    // 标题块：TITL 开，遇到下一条真正被 SHELX 识别的行（指令或原子）才闭。
    // 块内的自由文本 SHELX 静默忽略，因此不算错误、也不参与 SFAC/UNIT 校验。
    if (kw === 'TITL') inTitleBlock = true
    else if (KEYWORDS.has(kw) || isKnownAtomLine(line)) inTitleBlock = false
    if (inTitleBlock && kw !== 'TITL' && !KEYWORDS.has(kw) && !isKnownAtomLine(line)) continue
    const args = line.slice(kw.length).trim().split(/\s+/).filter(Boolean)
    if (kw === 'TITL') info.title = line.slice(4).trim()
    else if (kw === 'CELL') {
      stage = Math.max(stage, STAGE.cell)
      const nums = args.map(Number)
      if (nums.length < 7) fail('cell-short', `CELL 需要 7 个数值（波长 a b c α β γ），实际 ${nums.length} 个`)
      else {
        info.wavelength = nums[0]
        info.cell = nums.slice(1, 7)
        // 波长 <0.1 Å 是**合法的电子衍射**（MicroED 常见 ~0.02 Å），不能拦——
        // runcore.warnEdRegime 专门为它给 SFAC 提示。只有非正/荒谬值才是输入错误。
        if (!(nums[0] > 0)) fail('cell-wavelength', `CELL 波长必须为正：${nums[0]}`)
        else if (nums[0] < 0.1) warnings.push(`CELL 波长 ${nums[0]} Å < 0.1——电子衍射（MicroED）区制；符号形 SFAC 会让 SHELXL 静默套用 X 射线散射因子`)
        else if (nums[0] > 10) warnings.push(`CELL 波长 ${nums[0]} Å 不常见（Mo 0.71073 / Cu 1.54184 / 中子 ~1）`)
        if (nums.slice(1, 4).some((v) => !(v > 0))) fail('cell-abc', `CELL 的 a/b/c 必须为正：${nums.slice(1, 4).join(' ')}`)
        if (nums.slice(4, 7).some((v) => !(v > 0 && v < 180))) fail('cell-angles', `CELL 角度必须在 (0,180)：${nums.slice(4, 7).join(' ')}`)
        if (nums.slice(1, 4).every((v) => Math.abs(v - 1) < 1e-6)) errors.push('CELL 的 a/b/c 全是占位值 1——这是模板没填，SHELX 会按 1 Å 的晶胞处理')
      }
    } else if (kw === 'ZERR') {
      sawZerr = true
      if (!/^\d+(\.\d+)?$/.test(args[0] ?? '')) warnings.push(`ZERR 第一项应为 Z（整数），实际 "${args[0] ?? ''}"`)
    } else if (kw === 'LATT') {
      if (stage >= STAGE.sfac && info.latt != null) fail('latt-repeated', 'LATT 出现在 SFAC/原子之后——SHELXL 报 REPEATED LATT INSTRUCTION')
      stage = Math.max(stage, STAGE.lattsymm)
      const n = Number(args[0])
      if (!Number.isInteger(n) || n === 0) fail('latt-value', `LATT 必须是非零整数（1=P 中心对称；-1=P 非中心对称；±2=I，±3=R，±4=F，±5=A，±6=B，±7=C）`)
      else info.latt = n
    } else if (kw === 'SYMM') {
      if (stage >= STAGE.sfac) fail('symm-misplaced', 'SYMM 出现在 SFAC/原子之后——SHELXL 报 MISPLACED SYMM INSTRUCTION（每行只能一个操作，且必须在 SFAC 之前）')
      stage = Math.max(stage, STAGE.lattsymm)
      info.symmCount = (info.symmCount ?? 0) + 1
      const expr = line.slice(4).trim()
      // 一行多个操作（"x,y,z -x,-y,-z"）会被 SHELX 判为 MISPLACED
      if (/\s-?[XYZxyz]?\s*,|\s,/.test(expr) && expr.split(',').length > 3) {
        fail('symm-multi', `SYMM 一行只能写一个操作（实测：多个操作挤一行 → MISPLACED SYMM INSTRUCTION）：${expr}`)
      } else if (!/^[-+XYZ0-9/.,* ]+$/i.test(expr)) warnings.push(`SYMM 表达式可疑：${line}`)
    } else if (kw === 'SFAC') {
      stage = Math.max(stage, STAGE.sfac)
      const numeric = args.filter((a) => Number.isFinite(Number(a))).length
      if (args.length >= 15 && numeric >= 14) {
        // 展开式 SFAC（一行一个散射因子，14 个系数）——只算一个条目，不校验符号
        info.sfac = [...(info.sfac ?? []), `$expanded${(info.sfac?.length ?? 0) + 1}`]
      } else {
        info.sfac = args
        for (const el of args) if (!isShexElement(el)) fail('sfac-symbol', `SFAC 里的 "${el}" 不是元素符号`)
        const dup = args.filter((el, i) => args.indexOf(el) !== i)
        if (dup.length) fail('sfac-dup', `SFAC 元素重复：${[...new Set(dup)].join(', ')}`)
      }
    } else if (kw === 'UNIT') {
      if (stage < STAGE.sfac && !info.sfac?.length) fail('unit-before-sfac', 'UNIT 出现在 SFAC 之前——SHELXL 报 SFAC MISSING')
      stage = Math.max(stage, STAGE.unit)
      info.unit = args.map(Number)
      if (args.length && args.length !== (info.sfac?.length ?? args.length)) {
        // 实测：个数不一致时 SHELX **不报任何错**，只是写出 0 字节 .res（比任何报错都难查）
        fail('unit-count', `UNIT 数值个数（${args.length}）与 SFAC（${info.sfac?.length ?? '?'}）不一致——SHELXL 不报错，直接写 0 字节 .res`)
      }
      const nums = info.unit
      if (nums.some((v) => !Number.isFinite(v) || v < 0)) fail('unit-value', `UNIT 含无效数值：${args.join(' ')}`)
      if (nums.length > 2 && nums.every((v) => v === nums[0])) {
        // 全相同不一定是占位：`Fe3 C3 N3`（Z=1）就是合法的 3/3/3。仪器模板的占位值通常是
        // 大整数（266、999、1000）。分界线取 50：低于它的相同值只提醒，高于它的按占位错误拦下。
        if (nums[0] > 50) errors.push(`UNIT 全部相同且数值很大（${nums[0]}）——高度疑似占位值，应按 Z×化学式逐元素填写`)
        else warnings.push(`UNIT 各元素计数完全相同（${nums[0]}）——若化学式并非等比例请核对`)
      }
    } else if (kw === 'PART') {
      const p = Number(args[0])
      part = Number.isFinite(p) ? p : 0
    } else if (kw === 'TEMP') {
      if (stage >= STAGE.atoms) fail('temp-late', 'TEMP 出现在原子之后——SHELXL 报 TEMP MUST PRECEDE ALL ATOMS')
    } else if (kw === 'HKLF') {
      const n = Number(args[0] ?? 4)
      info.hklf = n
      if (![3, 4, 5].includes(n)) warnings.push(`HKLF ${n} 不是常见格式（3=F/σ(F)；4=F²/σ(F²)；5=自由格式 F²/σ(F²)）`)
    } else if (kw === 'END') {
      sawEnd = true
      break
    } else if (!KEYWORDS.has(kw) && /^[A-Za-z]/.test(kw)) {
      // 非关键字行：可能是原子行（名字 + 类型 + 3 个坐标）。
      // SHELXL 的固定列宽写法里负坐标会与前一列粘连（"0.123456-0.234567"），所以按"整行里有多少个浮点数"判断。
      const floats = line.match(/-?\d+\.\d+/g) ?? []
      if (floats.length >= 3) {
        stage = Math.max(stage, STAGE.atoms)
        info.hasAtoms = true
        const label = line.split(/\s+/)[0]
        const typeTok = line.split(/\s+/)[1]
        // 标签：SHELX 硬上限 4 字符（5 字符实测 ATOM NAMES NOT ALLOWED）
        if (label.length > 4) fail('label-too-long', `原子标签 "${label}" 超过 4 个字符——SHELXL 报 ATOM NAMES NOT ALLOWED`)
        // 类型列：必须是 SFAC 表里的序号（1..n），写元素符号同样报 ATOM NAMES NOT ALLOWED
        if (!/^\d+$/.test(typeTok ?? '')) {
          fail('type-column', `原子 "${label}" 的类型列是 "${typeTok}"——必须写 SFAC 表里的序号（写元素符号 → ATOM NAMES NOT ALLOWED）`)
        } else if (info.sfac?.length && Number(typeTok) > info.sfac.length) {
          fail('type-index', `原子 "${label}" 的类型序号 ${typeTok} 超出 SFAC 条目数 ${info.sfac.length}`)
        }
        const key = `${label.toUpperCase()}/${part}`
        const prev = labels.get(key)
        if (prev != null) {
          fail('label-too-long', `原子标签 "${label}" 在第 ${prev} 行已出现过（PART ${part}）——SHELXL 报 DUPLICATE ATOM … IN RESIDUE 0 WITH PART NUMBER ${part}`)
        } else labels.set(key, li + 1)
      }
    }
  }
  if (!info.title) fail('titl-missing', '缺少 TITL')
  if (!info.cell) fail('cell-missing', '缺少 CELL')
  if (!sawZerr) fail('zerr-missing', '缺少 ZERR——即使有原子，SHELXL 也报 ZERR MISSING 并写 0 字节 .res')
  if (info.latt == null) fail('latt-missing', '缺少 LATT')
  if (!info.sfac?.length) fail('sfac-missing', '缺少 SFAC')
  if (!info.unit?.length) fail('unit-missing', '缺少 UNIT')
  if (info.hklf == null) fail('hklf-missing', '缺少 HKLF')
  if (!sawEnd) fail('end-missing', '缺少 END')
  return { errors, fatal, warnings, info }
}
