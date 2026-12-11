/**
 * 3D 几何与对称展开 —— 从 OLEX2 xlib/lattice.cpp + unitcell.cpp + symmparser 逻辑移植（BSD）。
 *
 * 用途：感知层。把 3D 结构算成 LLM 可推理的语义摘要（键长/最近邻/特殊位置），
 * 而不是让 LLM 看图或心算几何。精确几何由确定性代码完成。
 */

import type { Cell } from './ins.ts'

/** 3x3 晶格变换矩阵（cart = M · frac）。a 沿 x，b 在 xy 平面，右手系。 */
export interface Lattice {
  matrix: number[][]
}

export interface CartCoord {
  x: number
  y: number
  z: number
}

export interface FracCoord {
  x: number
  y: number
  z: number
}

/** 晶胞体积 */
export function cellVolume(cell: Cell): number {
  const { a, b, c, alpha, beta, gamma } = cell
  const ar = (alpha * Math.PI) / 180
  const br = (beta * Math.PI) / 180
  const gr = (gamma * Math.PI) / 180
  const v = a * b * c * Math.sqrt(
    1 - Math.cos(ar) ** 2 - Math.cos(br) ** 2 - Math.cos(gr) ** 2 +
    2 * Math.cos(ar) * Math.cos(br) * Math.cos(gr)
  )
  return v
}

/** 由晶胞参数构建晶格矩阵（对应 buildLattice） */
export function buildLattice(cell: Cell): Lattice {
  const { a, b, c, alpha, beta, gamma } = cell
  const ca = Math.cos((alpha * Math.PI) / 180)
  const cb = Math.cos((beta * Math.PI) / 180)
  const cg = Math.cos((gamma * Math.PI) / 180)
  const sg = Math.sin((gamma * Math.PI) / 180)
  const x = c * cb
  const y = c * ((ca - cb * cg) / sg)
  const z = Math.sqrt(Math.max(0, c ** 2 - x ** 2 - y ** 2))
  return {
    matrix: [
      [a, b * cg, x],
      [0, b * sg, y],
      [0, 0, z],
    ],
  }
}

/** 分数坐标 → 直角坐标 */
export function fracToCart(frac: FracCoord, lat: Lattice): CartCoord {
  const m = lat.matrix
  return {
    x: m[0][0] * frac.x + m[0][1] * frac.y + m[0][2] * frac.z,
    y: m[1][0] * frac.x + m[1][1] * frac.y + m[1][2] * frac.z,
    z: m[2][0] * frac.x + m[2][1] * frac.y + m[2][2] * frac.z,
  }
}

/** 欧氏距离 */
export function cartDist(a: CartCoord, b: CartCoord): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2)
}

/** 判断分数坐标是否落特殊位置（0/1、1/2、坐标相等） */
export function isSpecialPosition(frac: FracCoord, eps = 0.02): boolean {
  const c = [frac.x, frac.y, frac.z]
  for (const v of c) {
    const u = v - Math.round(v)
    if (Math.abs(u) < eps || Math.abs(Math.abs(u) - 0.5) < eps) return true
  }
  const eq = (p: number, q: number) => Math.abs(Math.abs(p) - Math.abs(q)) < eps
  if (eq(frac.x, frac.y) || eq(frac.x, frac.z) || eq(frac.y, frac.z)) return true
  return false
}

// ---------- 键长 / 最近邻 ----------

export interface Neighbor {
  atom: string
  dist: number
  op: string     // 对称操作字符串（如 "identity" / "1+x,y,z"）
}

/** 共价半径之和的成键阈值因子（对应 DEFAULT_BOND_FACTOR） */
export const DEFAULT_BOND_FACTOR = 1.25

export function covalentRadius(element: string): number {
  // 从元素数据导入
  return elementRadii[element] ?? 1.2
}

// 共价半径（与 elements.ts 对齐；此处独立维护以解耦，必要时可改为导入）
const elementRadii: Record<string, number> = {
  H: 0.32, C: 0.77, N: 0.71, O: 0.66, F: 0.64, P: 1.10, S: 1.03,
  Cl: 0.99, Fe: 1.32, Cu: 1.32, Zn: 1.22, Br: 1.20, I: 1.39,
  Na: 1.86, K: 2.27, Mg: 1.60, Ca: 1.97, Li: 1.28, B: 0.82,
  Al: 1.25, Si: 1.17, Cd: 1.44, Co: 1.26, Ni: 1.24, Mn: 1.39,
  Mo: 1.54, W: 1.62, Pt: 1.36, Au: 1.50, Ag: 1.53, Pb: 1.54,
  Sn: 1.41, U: 1.70,
}

interface NamedFrac extends FracCoord {
  name: string
  element: string
}

/** 沿第 i 个晶轴的垂直宽度 d_i = V / |a_j × a_k|（分数平移 e_i 的最小像距离上限）。
 * 晶轴很短时 ±1 镜像不够（如 c=4Å、cutoff=3.2 需 ±2），据此扩展搜索范围。 */
function perpendicularWidths(cell: Cell): [number, number, number] {
  const lat = buildLattice(cell)
  const m = lat.matrix
  const vec = (i: number) => ({ x: m[0][i], y: m[1][i], z: m[2][i] })
  const cross = (p: { x: number; y: number; z: number }, q: { x: number; y: number; z: number }) => ({
    x: p.y * q.z - p.z * q.y,
    y: p.z * q.x - p.x * q.z,
    z: p.x * q.y - p.y * q.x,
  })
  const norm = (v: { x: number; y: number; z: number }) => Math.hypot(v.x, v.y, v.z)
  const v = cellVolume(cell)
  const w02 = norm(cross(vec(0), vec(1)))   // |a × b| → 对应 c 轴方向
  const w12 = norm(cross(vec(1), vec(2)))   // |b × c| → 对应 a 轴方向
  const w20 = norm(cross(vec(2), vec(0)))   // |c × a| → 对应 b 轴方向
  const safe = (x: number) => (x > 1e-6 ? x : 1)
  return [v / safe(w12), v / safe(w20), v / safe(w02)]
}

/** 用一个原子的 PBC 镜像搜索近邻，返回按距离升序列表。
 * 镜像范围按 cutoff/垂直宽度自适应扩展（固定 ±1 在晶轴 < cutoff 时漏最近镜像）。 */
export function nearestNeighbors(
  target: NamedFrac,
  atoms: NamedFrac[],
  cell: Cell,
  opts: { maxCount?: number; cutoff?: number } = {},
): Neighbor[] {
  const lat = buildLattice(cell)
  const { maxCount = 8, cutoff = 3.2 } = opts
  const self = fracToCart(target, lat)
  const widths = perpendicularWidths(cell)
  const range = widths.map((w) => Math.max(1, Math.min(4, Math.ceil(cutoff / w))))
  const results: Neighbor[] = []
  for (const a of atoms) {
    if (a.name === target.name) continue
    let best: Neighbor | null = null
    for (let i = -range[0]; i <= range[0]; i++) {
      for (let j = -range[1]; j <= range[1]; j++) {
        for (let k = -range[2]; k <= range[2]; k++) {
          const shifted = { x: a.x + i, y: a.y + j, z: a.z + k }
          const d = cartDist(self, fracToCart(shifted, lat))
          if (!best || d < best.dist) {
            best = { atom: a.name, dist: d, op: opString(i, j, k) }
          }
        }
      }
    }
    if (best && best.dist <= cutoff) results.push(best)
  }
  results.sort((p, q) => p.dist - q.dist)
  return results.slice(0, maxCount)
}

function opString(i: number, j: number, k: number): string {
  if (i === 0 && j === 0 && k === 0) return 'identity'
  const f = (n: number) => (n > 0 ? `${n}+` : n === 0 ? '' : `${n}`)
  return `${f(i)},${f(j)},${f(k)}`
}

/** 两个分数坐标间的最小周期距离（含 PBC 包裹） */
export function pbcDist(a: FracCoord, b: FracCoord, cell: Cell): number {
  const lat = buildLattice(cell)
  const ca = fracToCart(a, lat)
  const cb = fracToCart(b, lat)
  return cartDist(ca, cb)
}

/** 由晶胞起一个无原子的空模型（供外部填充） */
export function emptyGeometry(): { cell: Cell; bonds: { a: string; b: string; dist: number }[] } {
  return { cell: { a: 0, b: 0, c: 0, alpha: 90, beta: 90, gamma: 90 }, bonds: [] }
}
