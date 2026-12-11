/**
 * symm.ts —— 空间群对称展开（从 OLEX2 symmlib.xld 移植，BSD）。
 *
 * 解析 symmlib.xld（461 空间群，含 LATT + 对称操作表达式），
 * 给 geometry 提供 expandSymmetry（不对称单元 → 完整晶胞对称等效原子）。
 * 这是 SQUEEZE（溶剂遮蔽）/grow（对称等价）/Q峰对称性 的共同前置依赖。
 *
 * symmlib.xld 结构：
 *   <Im-3 #="204" LATT="2" HS="-I 2 2 3" FULL="I m -3"
 *     <1 "Z,X,Y">  <2 "Y,Z,X">  ...  <11 "-Y,-Z,X">
 *   >
 * LATT：SHELX 点阵类型（1=P 2=I 3=F 4=A 5=B 6=C 7=R），需补中心平移。
 * 表达式："-X,Y,-Z" / "0.5-Y,-Z,0.5+X" —— 逗号分隔的 3 坐标变换。
 */

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 对称操作：输入分数坐标(x,y,z)，输出变换后的坐标。
 * `matrix`/`translation` 为等价旋转矩阵与平移（供各向异性张量旋转等用）。 */
export type Symop = ((x: number, y: number, z: number) => [number, number, number]) & {
  matrix?: number[][]
  translation?: number[]
}

export interface SpaceGroup {
  name: string          // 如 "Im-3"
  number: number        // 国际编号，如 204
  latt: number          // LATT 点阵类型
  symops: Symop[]       // 基础对称操作（不含 LATT 中心平移）
  CENTERING: [number, number, number][]  // 中心平移向量组
}

/** 按 LATT 点阵类型（取绝对值；符号只表示是否中心对称）返回中心平移组。
 * 映射遵循 SHELX/国际表约定（与 symmlib.xld 的 LATT 属性一致，可由表内条目验证：
 * Fm-3m #225 LATT="4"、R-3c #167 LATT="3"、C2/m #12 LATT="7"、Aea2 #41 LATT="-5"）：
 * 1=P 2=I 3=R(六方轴，正定向) 4=F 5=A 6=B 7=C。 */
export function getCenteringFor(latt: number): [number, number, number][] {
  const n = Math.abs(latt) || 1
  switch (n) {
    case 1: return [[0,0,0]]                 // P
    case 2: return [[0,0,0],[0.5,0.5,0.5]]   // I 体心
    case 3: return [[0,0,0],[2/3,1/3,1/3],[1/3,2/3,2/3]]  // R（六方定向，obverse）
    case 4: return [[0,0,0],[0,0.5,0.5],[0.5,0,0.5],[0.5,0.5,0]]  // F 面心
    case 5: return [[0,0,0],[0,0.5,0.5]]              // A
    case 6: return [[0,0,0],[0.5,0,0.5]]              // B
    case 7: return [[0,0,0],[0.5,0.5,0]]              // C
    default: return [[0,0,0]]
  }
}

/** 平移分量 canonical 化：wrap 到 [0,1) 后吸附到最近的 1/12 网格（容差 1e-4）。
 * 晶体学平移分母最大为 12；symmlib 用 0.333333 这类十进制字面量表示 1/3，组合求和
 * 会产生 0.666666 / 0.999999 等漂移值——不归一则闭包永不收敛（0.999999 ≠ 0）。 */
function canonT(v: number): number {
  const w = ((v % 1) + 1) % 1
  for (let d = 1; d <= 12; d++) {
    const g = Math.round(w * d) / d
    if (Math.abs(w - g) < 1e-4) return g === 1 ? 0 : g
  }
  return w
}

/** 量化键（矩阵+平移 canonical 化后取整）：闭包去重用。 */
function opKey(op: Symop): string {
  if (!op.matrix || !op.translation) return ''
  return JSON.stringify([
    op.matrix.map((r) => r.map((v) => Math.round(v * 1e6))),
    op.translation.map((v) => Math.round(canonT(v) * 1e6)),
  ])
}

/** 操作组闭包：反复组合直到不再产生新操作（BFS，上限 4096 防病态输入）。
 * compose(A,B) = A∘B：R = RA·RB，t = canonT(RA·tB + tA)。 */
function closeOps(ops: Symop[]): Symop[] {
  const out: Symop[] = []
  const seen = new Set<string>()
  const queue: Symop[] = []
  for (const op of ops) {
    const k = opKey(op)
    if (!op.matrix || !op.translation || seen.has(k)) continue
    seen.add(k)
    out.push(op)
    queue.push(op)
  }
  let head = 0
  while (head < queue.length && out.length <= 4096) {
    const cur = queue[head++]
    for (const g of out) {
      for (const [a, b] of [[g, cur], [cur, g]] as const) {
        if (!a.matrix || !a.translation || !b.matrix || !b.translation) continue
        const R = a.matrix.map((row, i) => b.matrix[0].map((_, j) => row.reduce((s, v, k) => s + v * b.matrix![k][j], 0)))
        const t = a.translation.map((v, i) => canonT(a.matrix![i].reduce((s, rv, k) => s + rv * b.translation![k], v)))
        const comp = ((x: number, y: number, z: number): [number, number, number] => {
          const v = [x, y, z]
          return [0, 1, 2].map((r) => t[r] + R[r][0] * v[0] + R[r][1] * v[1] + R[r][2] * v[2]) as [number, number, number]
        }) as Symop
        comp.matrix = R
        comp.translation = t
        const k = opKey(comp)
        if (!seen.has(k)) {
          seen.add(k)
          out.push(comp)
          queue.push(comp)
        }
      }
    }
  }
  return out
}

/** 纯反演操作（-X,-Y,-Z）。 */
function inversionSymop(): Symop {
  const op = ((x: number, y: number, z: number): [number, number, number] => [-x, -y, -z]) as Symop
  op.matrix = [[-1, 0, 0], [0, -1, 0], [0, 0, -1]]
  op.translation = [0, 0, 0]
  return op
}

/** 解析单个对称表达式 → Symop 函数（含旋转矩阵 R 与平移 t）。
 *
 * 逐分量解析为「带符号项之和」，term := [±]（轴 | 数[轴] | 数/数[轴]），
 * 覆盖 symmlib（"0.5-Y"、"0.333333+Z"）与 SHELX SYMM（"-X,Y+0.5,0.5-Z"、"1/2-X"、
 * 复合项 "X-Y"）等全部惯用写法。每分量可有多个轴项（如 R 心群的 X-Y）与多个平移项。 */
export function parseSymop(expr: string): Symop {
  const axisIdx: Record<string, number> = { X: 0, Y: 1, Z: 2 }
  const parseComponent = (comp: string): { coeff: [number, number, number]; trans: number } => {
    const coeff: [number, number, number] = [0, 0, 0]
    let trans = 0
    const t = comp.replace(/\s/g, '')
    let i = 0
    let sign = 1
    while (i < t.length) {
      const ch = t[i]
      if (ch === '+') { sign = 1; i++; continue }
      if (ch === '-') { sign = -1; i++; continue }
      if (/[XYZxyz]/.test(ch)) {
        coeff[axisIdx[ch.toUpperCase()]] += sign
        i++; sign = 1
        continue
      }
      // 数（可带小数点）→ 可跟 "/分母"（分数写法）或直接跟轴字母（把数当作该轴系数）
      let j = i
      while (j < t.length && /[0-9.]/.test(t[j])) j++
      if (j === i) { i++; continue } // 未知字符：跳过防死循环
      let val = parseFloat(t.slice(i, j))
      if (t[j] === '/') {
        let k = j + 1
        while (k < t.length && /[0-9]/.test(t[k])) k++
        const den = parseFloat(t.slice(j + 1, k))
        if (den) val = val / den
        j = k
      }
      const next = t[j] ?? ''
      if (/[XYZxyz]/.test(next)) {
        coeff[axisIdx[next.toUpperCase()]] += sign * val
        j++
      } else {
        trans += sign * val
      }
      i = j
      sign = 1
    }
    return { coeff, trans }
  }
  const parts = expr.split(',')
  const comps = [0, 1, 2].map((k) => parseComponent(parts[k] ?? '0'))
  // 旋转矩阵 R：out 行, axis 列 → coeff；平移 t：out → trans
  const R: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
  const t: number[] = [0, 0, 0]
  comps.forEach((comp, out) => {
    comp.coeff.forEach((v, axis) => { R[out][axis] += v })
    t[out] = comp.trans
  })
  const op = ((x: number, y: number, z: number): [number, number, number] => {
    const v = [x, y, z]
    const out: [number, number, number] = [0, 0, 0]
    for (let r = 0; r < 3; r++) {
      let s = t[r]
      for (let c = 0; c < 3; c++) s += R[r][c] * v[c]
      out[r] = s
    }
    return out
  }) as Symop
  op.matrix = R
  op.translation = t
  return op
}

/** 解析空间群表（整个 symmlib.xld）→ SpaceGroup[] */
export function parseSpaceGroups(text: string): SpaceGroup[] {
  const result: SpaceGroup[] = []
  // 逐行扫描顶层空间群条目
  const lines = text.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const l = lines[i].trim()
    // 懒匹配：顶层空间群 = 行首 <名，且含 #= 属性和 LATT= 属性（顺序不固定）
    // 名字可含 "/"（单斜/正交滑移群，如 P21/c）；后面必跟空白或 '>'
    const m = l.match(/^<([A-Za-z0-9_:/-]+)(?=[\s>])/)
    const numM = l.match(/#="(\d+)"/)
    const lattM = l.match(/LATT="(-?\d+)"/)
    if (m && (numM || lattM) && !l.startsWith('</')) {
      const name = m[1]
      const number = numM ? parseInt(numM[1], 10) : 0
      const latt = lattM ? parseInt(lattM[1], 10) : 1
      let symops: Symop[] = []
      let j = i + 1
      // 收集对称操作子项，直到本条目结束（> / </）或下一个空间群（<名 #= LATT=）
      while (j < lines.length) {
        const sj = lines[j].trim()
        if (sj.startsWith('</') || sj === '>') break
        if (/^<[A-Za-z0-9_:/-]+(?=[\s>])/.test(sj) && /#=/.test(sj)) break  // 新空间群
        const sym = sj.match(/^<\d+\s+"([^"]+)"/)
        if (sym) symops.push(parseSymop(sym[1]))
        j++
      }
      // 补恒等（docs/40 §2.2）：symmlib.xld 只列非恒等的对称操作，而 `expandSymmetry` 假定操作组
      // 含恒等（否则对称展开会漏掉原不对称单元原子自身）。与 `deriveSpaceGroupFromRes` 对齐。
      if (!symops.some((op) => op.matrix && op.translation &&
        op.matrix.every((r, i) => r.every((v, j) => (i === j ? Math.abs(v - 1) < 1e-9 : Math.abs(v) < 1e-9))) &&
        op.translation!.every((v) => Math.abs(v) < 1e-9))) {
        symops.unshift(idOp)
      }
      // SHELX 语义：LATT > 0 = 中心对称 → 程序自动补纯反演（symmlib 表条目通常不显式列出）。
      // 反演 × 已列操作（螺旋轴/滑移面）会产生新操作，因此补完反演后必须闭包，
      // 否则 P21/c 只展开 2 个（应 4）、Im-3 只展开 24 个（应 48）。
      if (latt > 0) {
        const hasInversion = symops.some((op) => op.matrix && op.translation &&
          op.matrix.every((r, i) => r.every((v, j) => (i === j ? Math.abs(v + 1) < 1e-9 : Math.abs(v) < 1e-9))) &&
          op.translation!.every((v) => Math.abs(v) < 1e-9))
        if (!hasInversion) symops.push(inversionSymop())
        symops = closeOps(symops)
      }
      result.push({
        name, number, latt, symops,
        CENTERING: getCenteringFor(latt),
      })
      i = j
    } else {
      i++
    }
  }
  return result
}

/** 按空间群名找 SpaceGroup。修复 docs/40 §2.2：原代码引用了不存在的 `sg.FULL` 字段
 * （SpaceGroup 接口无此字段，parseSpaceGroups 也不写），第二匹配分支永远是死代码且是类型隐患。 */
export function findSpaceGroup(spaceGroups: SpaceGroup[], name: string): SpaceGroup | undefined {
  return spaceGroups.find((sg) => sg.name === name)
}

/**
 * 从 `.res/.ins` 文本推导空间群（含 SYMM 操作 + LATT 中心）。
 *
 * `parseIns` 会丢弃 SYMM/LATT（见 ins.ts），只留 `spaceGroup="LATT 2"` 这类标记。
 * 本函数直接从原始文本提取 `LATT` + 全部 `SYMM` 行，构造可用的 SpaceGroup：
 *   - 提取的 SYMM 行（去重）作为对称操作，首项补恒等（expandSymmetry 假定操作组含恒等）；
 *   - LATT 决定中心平移（I=体心, F=面心, ...）；
 *   - 若完全没有 SYMM 行，回退到标准表查找（需先给纯空间群名，如 "P-1"）。
 * 这样分子解析器可把不对称单元原子对称展开成完整晶胞，补全截断处配体。
 */
export function deriveSpaceGroupFromRes(
  resText: string,
  spaceGroups?: SpaceGroup[],
): SpaceGroup | undefined {
  const lattM = resText.match(/^\s*LATT\s+(-?\d+)/m)
  const latt = lattM ? parseInt(lattM[1], 10) : 1
  const symmExprs = resText.split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^SYMM\s+/.test(l))
    .map((l) => l.replace(/^SYMM\s+/, '').trim())
    .filter((e) => e !== '')
  if (symmExprs.length === 0) {
    // 无 SYMM：只能靠标准表按空间群查（不含 LATT 标记）。标准表经 parseSpaceGroups 已补恒等，
    // "无对称操作"组 = 仅含恒等 op（symops.length===1 且恒等）。无表/无匹配时返回 P1 退化组。
    if (spaceGroups) {
      const fallback = spaceGroups.find((sg) =>
        sg.latt === latt && sg.symops.length === 1 && isIdentityOp(sg.symops))
      return fallback ?? (spaceGroups.find((sg) => sg.latt === latt && sg.symops.length === 1))
    }
    return { name: 'P1', number: 1, latt: 1, symops: [idOp], CENTERING: getCenteringFor(1) }
  }
  // 收集 SYMM 操作（去重）
  const opList: Symop[] = []
  const seenExpr = new Set<string>()
  for (const raw of symmExprs) {
    const key = raw.replace(/\s/g, '')
    if (seenExpr.has(key)) continue
    seenExpr.add(key)
    opList.push(parseSymop(raw))
  }
  // 恒等必须存在（expandSymmetry 假定操作组含恒等），没有则首项补上
  if (!isIdentityOp(opList)) opList.unshift(idOp)
  // SHELX 语义：LATT > 0 = 中心对称 → 程序自动补纯反演（.res SYMM 行通常不显式列出），
  // 补完须闭包（反演×螺旋轴/滑移面产生新操作），否则展开多重度少一半。
  if (latt > 0) {
    const hasInversion = opList.some((op) => op.matrix && op.translation &&
      op.matrix.every((r, i) => r.every((v, j) => (i === j ? Math.abs(v + 1) < 1e-9 : Math.abs(v) < 1e-9))) &&
      op.translation!.every((v) => Math.abs(v) < 1e-9))
    if (!hasInversion) opList.push(inversionSymop())
    const closed = closeOps(opList)
    opList.length = 0
    opList.push(...closed)
  }
  return { name: lattM ? `LATT ${latt}` : 'P1', number: 0, latt, symops: opList, CENTERING: getCenteringFor(latt) }
}

/** 恒等对称操作（expandSymmetry 的操作组必须含恒等，否则会漏掉原原子自身）。 */
const idOp: Symop = ((x: number, y: number, z: number): [number, number, number] => [x, y, z]) as Symop
idOp.matrix = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
idOp.translation = [0, 0, 0]

/** 判断一组操作里是否已有恒等（用通用点判据，避免依赖具体坐标）。 */
function isIdentityOp(ops: Symop[]): boolean {
  for (const op of ops) {
    // 若旋转矩阵存在且为 I、平移为 0 → 恒等
    if (op.matrix && op.translation) {
      const isI = op.matrix.every((row, i) => row.every((v, j) => (i === j ? Math.abs(v - 1) < 1e-9 : Math.abs(v) < 1e-9)))
      const isZeroT = op.translation!.every((v) => Math.abs(v) < 1e-9)
      if (isI && isZeroT) return true
    }
  }
  return false
}

/**
 * 空间群对称展开：不对称单元原子 → 完整晶胞内所有对称等效原子。
 * 每个原子 × 每个对称操作 × 每个中心平移 = 一个等效原子（坐标规约到 [0,1)）。
 *
 * 重要：用泛型 T 保留原原子除坐标外的其余属性（element、name、uiso 等）。
 * 若只丢 x/y/z 之外字段，SQUEEZE 的 FFT 会用 element=undefined → 散射因子退化为
 * Z≈1，使 F_calc 低估一个数量级（实测 289 vs 2272，用户指出不可接受）。对称展开
 * 必须保留元素以算晶胞总电子（Cu-BTB F(000)=5174）。
 */
export function expandSymmetry<T extends { x: number; y: number; z: number; uaniso?: number[] }>(
  sg: SpaceGroup,
  atoms: T[],
): T[] {
  const out: T[] = []
  const EPS = 1e-5
  // 环面上的分量距离：|a-b| mod 1 后取 min(d, 1-d)。直接量化取整在 0/1 边界不连续
  // （1.1e-6 与其镜像 0.9999989 会被判成两个不同点 → 特殊位置原子翻倍）。
  const closeMod = (a: number, b: number) => {
    const d = Math.abs(a - b) % 1
    return Math.min(d, 1 - d) < EPS
  }
  for (const a of atoms) {
    const accepted: [number, number, number][] = []
    for (const symop of sg.symops) {
      const [sx, sy, sz] = symop(a.x, a.y, a.z)
      const R = symop.matrix
      const rotatedU = a.uaniso && R ? rotateUaniso(a.uaniso, R) : a.uaniso
      for (const [cx, cy, cz] of sg.CENTERING) {
        // 规约到 [0,1)，并做最小模处理
        const rx = ((sx + cx) % 1 + 1) % 1
        const ry = ((sy + cy) % 1 + 1) % 1
        const rz = ((sz + cz) % 1 + 1) % 1
        // 特殊位置去重：同一对称等效位置只保留一次（PBC 感知比较）
        if (accepted.some(([qx, qy, qz]) => closeMod(rx, qx) && closeMod(ry, qy) && closeMod(rz, qz))) continue
        accepted.push([rx, ry, rz])
        out.push({
          ...a,
          x: rx, y: ry, z: rz,
          ...(rotatedU ? { uaniso: rotatedU } : {}),
        })
      }
    }
  }
  return out
}

/** 旋转各向异性张量 U' = R·U·Rᵀ（R = 分数坐标对称操作矩阵）。
 * U 以 SHELX 顺序 [U11,U22,U33,U12,U13,U23]（分数坐标基）。 */
function rotateUaniso(u: number[], R: number[][]): number[] {
  const U = [[u[0], u[3], u[4]], [u[3], u[1], u[5]], [u[4], u[5], u[2]]]
  // R·U
  const RU = matMul(R, U)
  // (R·U)·Rᵀ
  const RT = transpose(R)
  const U2 = matMul(RU, RT)
  // 转回 6 参数 [U11,U22,U33,U12,U13,U23]
  const [b11, b22, b33, b12, b13, b23] = [U2[0][0], U2[1][1], U2[2][2], U2[0][1], U2[0][2], U2[1][2]]
  // 对称化：U2 应是对称，取平均消除浮点误差
  return [
    b11, b22, b33,
    (b12 + U2[1][0]) / 2, (b13 + U2[2][0]) / 2, (b23 + U2[2][1]) / 2,
  ]
}

function matMul(A: number[][], B: number[][]): number[][] {
  return A.map((row, i) => B[0].map((_, j) => row.reduce((s, v, k) => s + v * B[k][j], 0)))
}
function transpose(m: number[][]): number[][] {
  return m[0].map((_, i) => m.map(row => row[i]))
}

/**
 * 便捷加载（从 samples/symmlib.xld）。
 *
 * 真实事故（2026-12-11，测试台首轮）：这里原先是 `join(模块目录, '..', '..', 'samples', …)`——
 * 源码里对（src/olex2 → 仓库根），但**打包成单文件 dist/server.js 之后**模块目录变成 <pkg>/dist，
 * 上两级成了 <pkg> 的父目录，于是装好的包永远找不到 symmlib（报 ENOENT，整个 ins_build 失效）。
 * 现在沿模块目录逐级向上找 samples/symmlib.xld，覆盖 src/、dist/、以及 pkg 内 samples/ 三种布局。
 */
export function loadSpaceGroups(path?: string): SpaceGroup[] {
  const candidates = path
    ? [path]
    : (() => {
        const out: string[] = []
        let dir = dirname(fileURLToPath(import.meta.url))
        for (let i = 0; i < 5; i++) {
          out.push(join(dir, 'samples', 'symmlib.xld'))
          out.push(join(dir, '..', 'samples', 'symmlib.xld'))
          const up = dirname(dir)
          if (up === dir) break
          dir = up
        }
        return out
      })()
  for (const p of candidates) {
    try { return parseSpaceGroups(readFileSync(p, 'utf-8')) } catch { /* 下一个 */ }
  }
  throw new Error(`symmlib.xld not found (looked in: ${candidates.slice(0, 6).join(', ')}…)`)
}
