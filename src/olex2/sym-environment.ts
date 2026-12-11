/**
 * sym-environment.ts —— 对称感知的焦点原子局部环境 + 无序归并（纯 TS 零依赖）。
 *
 * 解决分子解析器在真实晶体（尤其高对称 MOF）上的三个缺陷（docs/32）：
 *   1. **最小单元结构不完整**：`.res` 只含不对称单元，截断处配体缺失 → 焦点原子的
 *      配位球**按空间群对称展开**（SYMM 操作 + LATT 中心平移）补全对称等效配体。
 *   2. **无序干扰**：PART 拆分位点（如 Cu-BTB 的 CU1A/CU1B 相距 0.009Å）被当作两个
 *      独立金属 → 幻键与假簇 → 把**几乎重合的拆分位点归并**为单个位点。
 *   3. **全局遍历延迟**：`analyzeStructure` 对每个原子跑最近邻（O(N²·27)）→ 提供
 *      **焦点原子 API**，只围绕选定原子生长局部环境（O(N)），不全局摊开。
 *
 * 哲学（docs/28 GR3D / docs/32）：AI 选某原子做焦点，解析器围绕它**充分对称展开**，
 * 输出以焦点为中心的第一配位球 + 金属成键 + 近邻 Q 峰，LLM 据此做无序/孪晶/策略推理。
 */

import { buildLattice, fracToCart, cartDist, type CartCoord, type FracCoord } from './geometry.ts'
import { isMetal as isMetalElement } from './elements.ts'
import type { Cell } from './ins.ts'
import { parseIns, type Atom } from './ins.ts'
import { deriveSpaceGroupFromRes, type Symop } from './symm.ts'
import { identifySpaceGroup } from './periodicity.ts'

// ---------------------------------------------------------------------------
// 无序归并
// ---------------------------------------------------------------------------

/** 无序归并：把几乎重合的 PART 拆分位点合并为单个物理位点。
 * 拆分位点是同一个原子被无序拆分（如 Cu-BTB CU1A/CU1B 相距 0.009Å），
 * 把它们并成一个位点可避免：幻键（0.009Å 的 Cu-Cu）、假金属簇、配位球重复计数。
 * @param atoms 原子列表
 * @param opts.maxFrac 归并阈值（分数坐标最大分差，默认 0.02；无序拆分远小于此）
 * @returns 归并后的位点列表（保留占率最高的代表 name/sof，保持首个出现的标签）
 */
export function mergeDisorderSites<T extends { name: string; element: string; x: number; y: number; z: number; part: number; sof: number }>(
  atoms: T[],
  opts: { maxFrac?: number } = {},
): T[] {
  const maxFrac = opts.maxFrac ?? 0.02
  const out: T[] = []
  const consumed = new Set<number>()
  for (let i = 0; i < atoms.length; i++) {
    if (consumed.has(i)) continue
    const a = atoms[i]
    const group: T[] = [a]
    consumed.add(i)
    for (let j = i + 1; j < atoms.length; j++) {
      if (consumed.has(j)) continue
      const b = atoms[j]
      if (a.element !== b.element) continue
      // 分差按 PBC 环面距离：0.992 与 0.008 是同一拆分位点跨胞边界，直接作差会漏归并
      if (Math.max(fracDistPBC(a.x, b.x), fracDistPBC(a.y, b.y), fracDistPBC(a.z, b.z)) > maxFrac) continue
      consumed.add(j)
      group.push(b)
    }
    // 保留占率最高的代表（无序时主组分占率更高）
    const rep = group.reduce((m, x) => (x.sof > m.sof ? x : m), group[0])
    out.push(rep)
  }
  return out
}

/** 金属判定统一走 elements.ts 的 118 元素金属全集（与 structure.ts 一致） */
export function isMetal(element: string): boolean {
  return isMetalElement(element)
}

// ---------------------------------------------------------------------------
// 焦点原子局部环境
// ---------------------------------------------------------------------------

export interface FocusNeighbor {
  id: string
  element: string
  /** 生成该镜像的对称操作表达式（如 "-x,y,-z"；恒等 → "sym-equivalent"，含 LATT 中心平移） */
  op: string
  dist: number
  /** 该等价镜像的分数坐标（供锚定/后续查询） */
  frac: FracCoord
  /** PBC 最近镜像下的直角坐标（Å），用于给 LLM 输出焦点所涉原子的坐标数组做精确复核。
   *  与 `dist` 一致（同一最小镜像），由 `bestFrac` + `lat` 的 fracToCart 求得。 */
  cart: CartCoord
  isQpeak: boolean
}

export interface FocusEnvironment {
  focus: string
  element: string
  frac: FracCoord
  cart: CartCoord
  cell: Cell
  spaceGroup: string
  /** 配位近邻（对称展开后最近邻，非金属；按距离升序） */
  neighbors: FocusNeighbor[]
  /** 金属-金属成键（仅当焦点为金属；如 Cu 的 Cu-Cu 桨轮轴） */
  metalBonds: FocusNeighbor[]
  /** 近邻 Q 峰（无序/缺失原子/残余密度的证据） */
  qpeaks: FocusNeighbor[]
  /** 簇/骨架球（clusterRadius 内所有原子，元素无关，含对称等效配体）。
   *  这是"成簇范围"与"第一配位球"的权衡层级：看清完整桨轮/多核簇又不混入大量骨架。 */
  clusterSphere: FocusNeighbor[]
  cn: number
  /** 簇/骨架球半径（Å，本次调用实际采用值） */
  clusterRadius: number
}

/**
 * 逐镜像邻居收集器：同一原子标签可有**多个对称镜像**同时落在截断内（桥连配体、特殊位置
 * 焦点的镜像给体）——CN 必须按「镜像」计数而非按「标签」去重。真实事故 TPB_1048
 * （p-connectivity-scripts-vs-mcp）：ZN1 在 2 次轴特殊位置，每个给体标签有一个 2-fold
 * 对称镜像，旧实现按标签去重得 CN=3（真实 CN=6），让 CSoM 配位对称性输出退化成 C2。
 * 简并处理：不同操作产生的重合坐标（特殊位置自身像，<0.05Å）只记一个。
 */
class ImageBucket {
  private byLabel = new Map<string, FocusNeighbor[]>()

  add(nb: FocusNeighbor): void {
    const list = this.byLabel.get(nb.id) ?? []
    if (list.some((m) => Math.abs(m.dist - nb.dist) < 0.05 && cartDist(m.cart, nb.cart) < 0.05)) return
    list.push(nb)
    this.byLabel.set(nb.id, list)
  }

  all(): FocusNeighbor[] {
    const out: FocusNeighbor[] = []
    for (const list of this.byLabel.values()) out.push(...list)
    return out.sort((p, q) => p.dist - q.dist)
  }
}

/** wrap 分数坐标单分量到 [0,1)。 */
function wrap01(v: number): number {
  return ((v % 1) + 1) % 1
}

/** 平移分量 → 惯用分数写法（1/2、1/3、2/3、1/4、3/4 …，其余三位小数）。 */
function fmtTrans(v: number): string {
  const w = wrap01(v)
  if (w < 1e-4 || w > 1 - 1e-4) return '0'
  for (const d of [2, 3, 4, 6]) {
    const n = Math.round(w * d)
    if (Math.abs(w - n / d) < 1e-4) {
      if (n === 0) return '0'
      const g = (a: number, b: number): number => (b ? g(b, a % b) : a)
      const div = g(n, d)
      return `${n / div}/${d / div}`
    }
  }
  return w.toFixed(3)
}

/** 对称操作 → 惯用表达式（如 "-x+1/2,y,-z"；恒等 → "sym-equivalent"）。
 *  centering 是 LATT 中心平移（折叠进各分量的平移项）。 */
export function symopExpr(op: Symop, centering: readonly [number, number, number] = [0, 0, 0]): string {
  if (!op.matrix || !op.translation) return 'sym-equivalent'
  const isIdentity = op.matrix.every((row, i) => row.every((v, j) => (i === j ? Math.abs(v - 1) < 1e-9 : Math.abs(v) < 1e-9)))
  const t = op.translation.map((v, i) => wrap01(v + centering[i]))
  if (isIdentity && t.every((v) => v < 1e-4 || v > 1 - 1e-4)) return 'sym-equivalent'
  const axisNames = ['x', 'y', 'z']
  const rows: string[] = []
  for (let r = 0; r < 3; r++) {
    let s = ''
    for (let c = 0; c < 3; c++) {
      const coef = op.matrix[r][c]
      if (Math.abs(coef) < 1e-9) continue
      const sign = coef < 0 ? '-' : s ? '+' : ''
      const mag = Math.abs(coef)
      s += `${sign}${mag === 1 ? '' : `${mag}`}*${axisNames[c]}`
    }
    const tv = fmtTrans(t[r])
    if (tv !== '0') s += `${s ? '+' : ''}${tv}`
    rows.push(s || '0')
  }
  return rows.join(',')
}

/**
 * 焦点原子局部环境：以一个原子为焦点，把其周围**按空间群充分对称展开**，输出第一配位球。
 * - 先无序归并（拆分位点 → 单一位点），再对称展开，只生长焦点邻域（O(N·ops)），不全局摊开。
 * - **逐镜像枚举**：每个给体标签的全部对称镜像都参与配位球/CN（特殊位置焦点、桥连配体）；
 *   CN 按镜像计数，CSoM 配位对称性用展开后的完整配位球评估。
 * - 返回配位球 + 金属成键 + 近邻 Q 峰 + 簇/骨架球，供 LLM 做无序/配位/成簇/策略语义推理。
 * - 金属-金属成键用独立截断（默认 3.0Å，覆盖桨轮 Cu-Cu=2.65Å）；非金属配位用更紧截断
 *   （默认金属 2.6Å / 非金属 1.9Å），剔除骨架 C/H 噪声，避免配位球被次要接触污染。
 * - **结构完整性-解析速度权衡**（docs/32 §6）：`clusterRadius` 控制"成簇范围"——
 *   第一配位球（默认 2.6Å）给出直接化学键；增大到 ~3.5Å 能看清完整 Cu₂(羧基)₄ 桨轮/多核
 *   金属簇 + 对称等效配体；再大到 5-6Å 则进入骨架/超分子环境（原子数↑、时间↑）。
 *
 * @param resText INS/.res 文本（推导空间群 SYMM/LATT + 原子列表）
 * @param focusName 焦点原子名（如 "CU1A"）
 * @param opts.cutoffM 金属-金属成键截断（Å，默认 3.0）
 * @param opts.coordCutoff 非金属配位截断（Å，默认金属 2.6 / 非金属 1.9）
 * @param opts.clusterRadius 簇/骨架球半径（Å；默认金属 3.5、非金属 3.2，取"完整桨轮又不混入骨架"的甜点档）
 * @param opts.maxCount 配位球上限（默认 12）
 */
export function analyzeFocus(
  resText: string,
  focusName: string,
  opts: { cutoffM?: number; coordCutoff?: number; clusterRadius?: number; maxCount?: number } = {},
): FocusEnvironment {
  const { model } = parseIns(resText)
  const cell = model.cell
  if (!cell) throw new Error('sym-env: no CELL')
  const sg = deriveSpaceGroupFromRes(resText)
  if (!sg) throw new Error('sym-env: no space group derivable from LATT/SYMM')

  // 无序归并：拆分位点并成一个物理位点，避免焦点自身被自己拆分位点污染
  const merged = mergeDisorderSites(model.atoms)
  const named = model.atoms.find((a) => a.name === focusName)
  const focus = findFocus(merged, focusName, named)
  if (!focus) throw new Error(`sym-env: focus atom ${focusName} not found`)

  const isMetalEl = isMetal(focus.element)
  const cutoffM = opts.cutoffM ?? 3.0             // 金属-金属成键（含桨轮 Cu-Cu）
  const coordCutoff = opts.coordCutoff ?? (isMetalEl ? 2.6 : 1.9)  // 非金属配位
  const clusterRadius = opts.clusterRadius ?? (isMetalEl ? 3.5 : 3.2)  // 簇/骨架球（甜点档）
  const maxCount = opts.maxCount ?? 12

  const lat = buildLattice(cell)
  const focusCart = fracToCart(focus, lat)

  const neighborsBucket = new ImageBucket()
  const metalBucket = new ImageBucket()
  const qBucket = new ImageBucket()
  const clusterBucket = new ImageBucket()

  // 自身排除只按「位置」不按「标签」：<0.5Å 的镜像是焦点自己（恒等/特殊位置）；
  // 同标签的更远镜像（如 2 次轴上的 M…M 链）是真实原子，必须参与金属成键/簇球。
  const SELF_EXCLUDE = 0.5

  for (const a of merged) {
    const isQ = !!a.isQpeak
    // 逐 op × 中心平移展开，并记录每个镜像的实际对称操作（op 标注的 provenance）
    for (let oi = 0; oi < sg.symops.length; oi++) {
      const op = sg.symops[oi]
      for (const c of sg.CENTERING) {
        const img = op(a.x, a.y, a.z)
        const ex = wrap01(img[0] + c[0])
        const ey = wrap01(img[1] + c[1])
        const ez = wrap01(img[2] + c[2])
        const opTag = symopExpr(op, c)
        // 找该镜像相对焦点的最近 PBC 镜像（27 邻胞平移搜索）
        let best = Infinity
        let bestFrac: FracCoord = { x: ex, y: ey, z: ez }
        for (let i = -1; i <= 1; i++) {
          for (let j = -1; j <= 1; j++) {
            for (let k = -1; k <= 1; k++) {
              const d = cartDist(focusCart, fracToCart({ x: ex + i, y: ey + j, z: ez + k }, lat))
              if (d < best) { best = d; bestFrac = { x: ex + i, y: ey + j, z: ez + k } }
            }
          }
        }
        if (best < SELF_EXCLUDE) continue // 焦点自身（恒等像/特殊位置自身像）
        // PBC 最近镜像下的直角坐标（Å），与 best/dist 同镜像——供坐标数组输出做精确复核。
        const nbCart = fracToCart(bestFrac, lat)
        // 簇/骨架球：clusterRadius 内所有原子（元素无关、含 Q 峰）
        if (best <= clusterRadius) {
          clusterBucket.add({ id: a.name, element: a.element, op: opTag, dist: best, frac: bestFrac, cart: nbCart, isQpeak: isQ })
        }
        // 严格配位球：金属-金属走 cutoffM；非金属配位走 coordCutoff；Q 峰宽一点（残余密度/缺失原子证据）
        const allow = isQ ? best <= 3.2 : isMetal(a.element) ? best <= cutoffM : best <= coordCutoff
        if (!allow) continue
        const nb: FocusNeighbor = { id: a.name, element: a.element, op: opTag, dist: best, frac: bestFrac, cart: nbCart, isQpeak: isQ }
        ;(isQ ? qBucket : isMetal(a.element) ? metalBucket : neighborsBucket).add(nb)
      }
    }
  }

  const neighbors = neighborsBucket.all().slice(0, maxCount)
  const metalBonds = metalBucket.all().slice(0, 6)
  const qpeaks = qBucket.all()
  const clusterSphere = clusterBucket.all()
  // 空间群显示名：尽量给 HM 名（docs/49 §4.2："LATT 2" 不是空间群名）；识别失败回退文件编码
  const sgDisplay = identifySpaceGroup(resText)?.name ?? sg.name
  return {
    focus: focus.name, element: focus.element, frac: { x: focus.x, y: focus.y, z: focus.z }, cart: focusCart,
    cell, spaceGroup: sgDisplay, neighbors, metalBonds, qpeaks, clusterSphere, clusterRadius, cn: neighbors.length,
  }
}

/** 定位焦点：优先按名字；归并后名字可能被改写（代表保留首个标签），失败则按坐标找最近位点。 */
function findFocus(merged: Atom[], focusName: string, named?: Atom): Atom | undefined {
  const byName = merged.find((a) => a.name === focusName)
  if (byName) return byName
  if (!named) return undefined
  // 名字被归并改写 → 取与原始坐标最近的归并位点
  let best: Atom | undefined
  let bestD = Infinity
  for (const a of merged) {
    const d = Math.max(Math.abs(a.x - named.x), Math.abs(a.y - named.y), Math.abs(a.z - named.z))
    if (d < bestD) { bestD = d; best = a }
  }
  return best
}

/** 焦点所涉原子的坐标条目（PBC 最近镜像直角坐标 + 分数坐标），供 LLM 精确复核。 */
export interface FocusCoordRow {
  id: string
  element: string
  /** 距焦点的距离（Å）；焦点自身为 0 */
  dist: number
  /** 分数坐标（PBC 最近镜像） */
  frac: FracCoord
  /** 直角坐标（Å，PBC 最近镜像，与 dist 同镜像） */
  cart: CartCoord
  isQpeak: boolean
  /** 对称性标注（"sym-equivalent" / "x+1,x..."） */
  op: string
}

/**
 * 汇总焦点所涉原子/Q峰的坐标数组（去重，按距离升序）。含焦点自身（dist=0）+ 簇球 +
 * 配位近邻 + 金属键 + 近邻 Q 峰。去重按「镜像」（标签+坐标）而非按标签——同一标签的
 * 多个对称镜像是物理上不同的原子（特殊位置/桥连），必须逐条列出。
 */
export function focusCoordinateList(env: FocusEnvironment): FocusCoordRow[] {
  const focusRow: FocusCoordRow = { id: env.focus, element: env.element, dist: 0, frac: env.frac, cart: env.cart, isQpeak: false, op: 'sym-equivalent' }
  const rows: FocusCoordRow[] = [focusRow]
  // 汇聚所有邻居桶（簇球/配位/金属键/Q 峰），按镜像键（标签+PBC 镜像坐标）去重，保留最近的。
  const all = [...env.clusterSphere, ...env.neighbors, ...env.metalBonds, ...env.qpeaks]
  const byImage = new Map<string, FocusNeighbor>()
  for (const n of all) {
    const key = `${n.id}|${n.frac.x.toFixed(3)},${n.frac.y.toFixed(3)},${n.frac.z.toFixed(3)}`
    const cur = byImage.get(key)
    if (!cur || n.dist < cur.dist) byImage.set(key, n)
  }
  for (const n of [...byImage.values()].sort((p, q) => p.dist - q.dist)) {
    rows.push({ id: n.id, element: n.element, dist: n.dist, frac: n.frac, cart: n.cart, isQpeak: n.isQpeak, op: n.op })
  }
  return rows
}

/** 同一标签出现 ≥2 个镜像时，在摘要行尾追加对称操作标注（让 LLM 能区分桥连镜像）。 */
function dupOpTagger(neighbors: FocusNeighbor[]): (n: FocusNeighbor) => string {
  const counts = new Map<string, number>()
  for (const n of neighbors) counts.set(n.id, (counts.get(n.id) ?? 0) + 1)
  return (n) => ((counts.get(n.id) ?? 0) > 1 ? ` [${n.op}]` : '')
}

/** 生成焦点环境的人类可读文本摘要（喂 LLM）。末尾附"所涉原子/Q峰坐标数组列表"。
 *  `withCoords` 控制是否加载实时坐标列表（默认 true；纯环境摘要可关）。 */
export function renderFocusSummary(env: FocusEnvironment, opts: { withCoords?: boolean } = {}): string {
  const withCoords = opts.withCoords ?? true
  const lines: string[] = []
  lines.push(`Focus ${env.focus} (${env.element}) @ frac(${env.frac.x.toFixed(3)},${env.frac.y.toFixed(3)},${env.frac.z.toFixed(3)})  sg=${env.spaceGroup}  cart=(${env.cart.x.toFixed(3)},${env.cart.y.toFixed(3)},${env.cart.z.toFixed(3)})Å`)
  const metalTag = dupOpTagger(env.metalBonds)
  if (env.metalBonds.length) lines.push(`Metal bonds: ${env.metalBonds.map((m) => `${m.id}(${m.element}) ${m.dist.toFixed(2)}Å${metalTag(m)}`).join(', ')}`)
  lines.push(`Coordination (CN=${env.cn}):`)
  const nbTag = dupOpTagger(env.neighbors)
  for (const n of env.neighbors) lines.push(`  ${n.id}(${n.element}) ${n.dist.toFixed(2)}Å${nbTag(n)}`)
  lines.push(`Cluster sphere (r=${env.clusterRadius.toFixed(1)}Å, ${env.clusterSphere.length} atoms, excl. focus):`)
  const clTag = dupOpTagger(env.clusterSphere)
  for (const n of env.clusterSphere) lines.push(`  ${n.id}(${n.element}) ${n.dist.toFixed(2)}Å${clTag(n)}`)
  if (env.qpeaks.length) lines.push(`Nearby Q peaks: ${env.qpeaks.map((q) => `${q.id}@${q.dist.toFixed(2)}Å`).join(', ')}`)
  if (withCoords) {
    lines.push('Coordinates (Å, PBC-nearest image; frac = fractional, cart = Cartesian):')
    for (const c of focusCoordinateList(env)) {
      lines.push(`  ${c.id.padEnd(5)}(${c.element})  frac=(${c.frac.x.toFixed(4)},${c.frac.y.toFixed(4)},${c.frac.z.toFixed(4)})  cart=(${c.cart.x.toFixed(3)},${c.cart.y.toFixed(3)},${c.cart.z.toFixed(3)})  dist=${c.dist.toFixed(2)}Å`)
    }
  }
  return lines.join('\n')
}

/** 分数坐标单分量环面距离：|a-b| mod 1 后取 min(d, 1-d)。 */
function fracDistPBC(a: number, b: number): number {
  const d = Math.abs(a - b) % 1
  return Math.min(d, 1 - d)
}
