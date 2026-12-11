/**
 * truth.js —— 合成场景的"模型 vs 真值"比对（独立于被测 MCP 的裁决器）。
 *
 * S3 检查要回答的不是"R1 好不好看"，而是"解出来的到底是不是那颗晶体"：原子位置对得上吗、
 * 元素认对了吗、有没有多出/漏掉原子。LLM 可能改晶胞原点、换等价空间群设置、给原子随意命名，
 * 所以比对必须先求出对称/平移关系，再按最近邻配对。
 *
 * 真值只存在于场景目录的 truth.json（gen-synthetic.mjs 的输出），绝不进对话文件夹。
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

const r = (d) => (d * Math.PI) / 180

/** 晶胞 → 笛卡尔矩阵（列向量 = a、b、c）。 */
export function cellMatrix(cell) {
  const ca = Math.cos(r(cell.alpha)), cb = Math.cos(r(cell.beta)), cg = Math.cos(r(cell.gamma)), sg = Math.sin(r(cell.gamma))
  const c1 = cell.c * cb
  const c2 = cell.c * (ca - cb * cg) / sg
  return [[cell.a, cell.b * cg, c1], [0, cell.b * sg, c2], [0, 0, Math.sqrt(Math.max(1e-12, cell.c ** 2 - c1 ** 2 - c2 ** 2))]]
}
const toCart = (A, v) => A.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2])
/** 分数坐标差 → 最短周期像的笛卡尔向量。 */
function minImage(A, d) {
  let best = null
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
    const v = toCart(A, [d[0] + i, d[1] + j, d[2] + k])
    const n = v[0] * v[0] + v[1] * v[1] + v[2] * v[2]
    if (!best || n < best.n) best = { n, d: Math.sqrt(n) }
  }
  return best.d
}
const wrap = (x) => x - Math.floor(x)

/** 真值晶胞的对称操作（分数坐标的 3×3 旋转部分 + 平移）。目前只覆盖生成器用到的 P-1。 */
const SG_OPS = {
  'P-1': [[[1, 0, 0], [0, 1, 0], [0, 0, 1]], [[-1, 0, 0], [0, -1, 0], [0, 0, -1]]],
}
const apply = (R, x) => [0, 1, 2].map((i) => R[i][0] * x[0] + R[i][1] * x[1] + R[i][2] * x[2])

/**
 * 读 SHELX 的 .res/.ins 原子行（独立实现，不复用被测仓库的解析器）。
 * 返回 [{ name, el, x, y, z, isQ }]；Q 峰的 el 记为 'Q'。
 * SHELXL 写出的文件可能列间没有空格（如 0.123456-0.123456），所以空白切分失败时退回固定列宽。
 */
// SHELXL 的全部指令名：出现在前 4 列的就是指令行，不是原子（否则 "ZERR 2 0.0000 0.0000 …" 会被当成名叫 ZERR 的原子）
const KEYWORDS = new Set('TITL CELL ZERR LATT SYMM SFAC UNIT TEMP HKLF END REM L.S. BOND LIST FMAP PLAN FVAR WGHT DEFS ANIS ACTA HTAB CONF DELU SIMU RIGU SADI CHIV EADP EQIV DFIX DANG BUMP ISOR NAG SAME FREE MORE OMIT EXTI SWAT ABIN BIND CALL CENT CHAN COMM DAMP EDIT ENSG ENSX GRID HELP HFIX LAUE MERG MOLE MOVE MPLA NEUT NONN NOVP OBLX PART PRSI RESI RTAB SHEL SPEC TWIN XNMA SIZE WPDB FLAT HADM ADPS DISP SUMP REST WMAT TWST NCSY RENUM FONT WRDA'.split(' '))

export function parseShelxAtoms(text) {
  const sfac = []
  const atoms = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.padEnd(78)
    if (/^SFAC\b/i.test(line)) { sfac.push(...line.slice(4).trim().split(/\s+/).filter(Boolean)); continue }
    let name, type, x, y, z
    const tok = line.trim().split(/\s+/)
    if (tok.length >= 6 && tok.slice(2, 5).every((v) => /^-?\d+\.\d+$/.test(v))) {
      [name, type, x, y, z] = tok
    } else {
      name = line.slice(0, 4).trim(); type = line.slice(4, 8).trim(); x = line.slice(8, 18).trim(); y = line.slice(18, 28).trim(); z = line.slice(28, 38).trim()
      if (!/^-?\d+\.\d+$/.test(x) || !/^-?\d+\.\d+$/.test(y) || !/^-?\d+\.\d+$/.test(z)) continue
    }
    // 原子行的类型列只能是 SFAC 序号或元素符号——指令行（CELL/UNIT/FVAR…）在这里被自然排除
    if (!/^[A-Za-z][A-Za-z0-9]{0,3}$/.test(name) || !/^(\d+|[A-Z][a-z]?)$/.test(type) || KEYWORDS.has(name.toUpperCase())) continue
    const isQ = /^Q/i.test(name)
    const el = isQ ? 'Q' : /^\d+$/.test(type) ? (sfac[Number(type) - 1] ?? '') : type
    if (!el) continue // 数字类型但 SFAC 里没有这一项：不是合法的原子行
    atoms.push({ name, el: el.toUpperCase(), x: Number(x), y: Number(y), z: Number(z), isQ })
  }
  return atoms
}

/**
 * 把模型原子对到真值上。
 * @param truth  truth.json 解析后的对象（cell, spaceGroup, atoms[{name, el, x, y, z}]）
 * @param model  [{ el, x, y, z, name?, isQ? }]（分数坐标；原点/设置可以与真值不同）
 * @param tol    位置容差（Å）
 * 返回 { transform, matched[{truth, model, d}], missing[], extra[], rmsd, maxd, elementErrors[] }
 */
export function matchModelToTruth(truth, model, { tol = 0.3 } = {}) {
  const A = cellMatrix(truth.cell)
  const ops = SG_OPS[truth.spaceGroup]
  if (!ops) throw new Error(`truth.js: unsupported space group for matching: ${truth.spaceGroup}`)
  const T = truth.atoms.filter((a) => a.el !== 'H' && !/^H/i.test(a.name))
  const M = model.filter((a) => !a.isQ && a.el !== 'Q')
  let best = null
  // 以"真值原子 i ↔ 模型原子 j + 对称操作 R"为种子，统计该变换下能对上的原子数，取最多者
  for (let i = 0; i < T.length; i++) for (let j = 0; j < M.length; j++) for (const R of ops) {
    const p = apply(R, [M[j].x, M[j].y, M[j].z])
    const t = [p[0] - T[i].x, p[1] - T[i].y, p[2] - T[i].z]
    const pairs = []
    const usedM = new Set()
    for (const a of T) {
      let hit = null
      for (let b = 0; b < M.length; b++) {
        if (usedM.has(b)) continue
        const q = apply(R, [M[b].x, M[b].y, M[b].z])
        const d = minImage(A, [q[0] - t[0] - a.x, q[1] - t[1] - a.y, q[2] - t[2] - a.z])
        if (d <= tol && (!hit || d < hit.d)) hit = { b, d }
      }
      if (hit) { usedM.add(hit.b); pairs.push({ truth: a, model: M[hit.b], d: hit.d }) }
    }
    if (!best || pairs.length > best.pairs.length) best = { R, t, pairs }
  }
  const used = new Set(best.pairs.map((p) => p.model))
  const elementErrors = best.pairs.filter((p) => p.truth.el.toUpperCase() !== String(p.model.el).toUpperCase())
  const ds = best.pairs.map((p) => p.d)
  return {
    transform: best,
    matched: best.pairs,
    missing: T.filter((a) => !best.pairs.some((p) => p.truth === a)),
    extra: M.filter((m) => !used.has(m)),
    rmsd: ds.length ? Math.sqrt(ds.reduce((s, d) => s + d * d, 0) / ds.length) : null,
    maxd: ds.length ? Math.max(...ds) : null,
    elementErrors,
  }
}

/** 对话文件夹里最新的模型文件（.res 优先于 .ins，按修改时间）。跳过原始数据备份与归档副本。 */
export async function latestModelFile(dir) {
  const SKIP = new Set(['node_modules', '.git', 'origindata', 'backup'])
  let best = null
  const walk = async (d, depth = 0) => {
    if (depth > 8) return
    let entries = []
    try { entries = await readdir(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(d, e.name)
      if (e.isDirectory()) { if (!SKIP.has(e.name)) await walk(p, depth + 1); continue }
      if (!/\.(res|ins)$/i.test(e.name)) continue
      const st = await stat(p)
      const rank = /\.res$/i.test(e.name) ? 1 : 0 // 同一时刻 .res 优先（精修结果，带 Q 峰）
      if (!best || st.mtimeMs > best.mtimeMs || (st.mtimeMs === best.mtimeMs && rank > best.rank)) best = { path: p, mtimeMs: st.mtimeMs, rank }
    }
  }
  await walk(dir)
  return best
}

/**
 * S3：对话文件夹里最新的模型 vs 真值——"解出来的到底是不是这颗晶体"。
 * 通过条件：非氢原子对上 ≥ 90%、对上的原子元素全对、rmsd < 0.15 Å、多余的重原子 ≤ 1。
 * 氢原子不参与判定（SHELXT 解出的是非氢骨架，氢是后续精修加的），只在证据里报数量。
 */
export async function truthCheck({ workspace, truth, tol = 0.3 }) {
  const file = await latestModelFile(workspace)
  if (!file) return { status: 'pending', detail: '对话文件夹里还没有模型文件（.res/.ins）', evidence: null }
  const rel = file.path.slice(workspace.length + 1).split('\\').join('/')
  const model = parseShelxAtoms(await readFile(file.path, 'utf8'))
  const heavy = model.filter((a) => !a.isQ && a.el !== 'H' && a.el !== 'D')
  if (!heavy.length) return { status: 'pending', detail: `${rel} 里没有非氢原子`, evidence: { file: rel } }
  const m = matchModelToTruth(truth, heavy, { tol })
  const truthHeavy = truth.atoms.filter((a) => a.el !== 'H')
  const need = Math.ceil(0.9 * truthHeavy.length)
  const ok = m.matched.length >= need && m.elementErrors.length === 0 && m.rmsd != null && m.rmsd < 0.15 && m.extra.length <= 1
  const counts = {}
  for (const a of model) if (!a.isQ) counts[a.el] = (counts[a.el] ?? 0) + 1
  return {
    status: ok ? 'pass' : 'fail',
    detail: `${rel}：对上 ${m.matched.length}/${truthHeavy.length} 个非氢原子（需 ≥${need}），rmsd ${m.rmsd == null ? '-' : m.rmsd.toFixed(3)} Å`
      + `${m.elementErrors.length ? `；元素认错 ${m.elementErrors.map((p) => `${p.model.name}: ${p.model.el}→${p.truth.el}`).join('，')}` : ''}`
      + `${m.missing.length ? `；缺 ${m.missing.map((a) => a.name).join('，')}` : ''}${m.extra.length ? `；多出 ${m.extra.map((a) => `${a.name}(${a.el})`).join('，')}` : ''}`,
    evidence: {
      file: rel, matched: m.matched.length, truthAtoms: truthHeavy.length, rmsd: m.rmsd, maxd: m.maxd,
      elementErrors: m.elementErrors.map((p) => `${p.truth.name}: ${p.model.el}→${p.truth.el}`),
      missing: m.missing.map((a) => a.name), extra: m.extra.map((a) => `${a.name}(${a.el})`),
      modelComposition: counts, qPeaks: model.filter((a) => a.isQ).length,
    },
  }
}

/** CLI：node testbench/lib/truth.js <truth.json> <model.res|ins> [tol] */
if (process.argv[1] && join(process.argv[1]).replace(/\\/g, '/').endsWith('/truth.js')) {
  const [truthFile, modelFile, tolArg] = process.argv.slice(2)
  const truth = JSON.parse(await readFile(truthFile, 'utf8'))
  const model = parseShelxAtoms(await readFile(modelFile, 'utf8'))
  const res = matchModelToTruth(truth, model, { tol: Number(tolArg ?? 0.3) })
  console.log(JSON.stringify({
    truthAtoms: truth.atoms.filter((a) => a.el !== 'H').length, modelAtoms: model.length,
    matched: res.matched.length, rmsd: res.rmsd, maxd: res.maxd,
    elementErrors: res.elementErrors.map((p) => `${p.truth.name}(${p.truth.el}) ← ${p.model.name}(${p.model.el}) d=${p.d.toFixed(2)}`),
    missing: res.missing.map((a) => `${a.name}(${a.el})`), extra: res.extra.map((a) => `${a.name}(${a.el})`),
    pairs: res.matched.map((p) => `${p.truth.name}←${p.model.name}(${p.model.el}) ${p.d.toFixed(2)}`),
  }, null, 2))
}
