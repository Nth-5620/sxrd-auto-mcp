/**
 * import.js —— 把仓库**之外**的真实项目数据导入测试台的外部数据根（~/.sxrd-bench/external/<name>/）。
 *
 * 为什么不直接引用原路径：
 *   - 场景文件要入库，不能写死本机的绝对路径；外部数据根给了一个稳定的、与仓库无关的命名空间；
 *   - 真实项目目录里往往混着"答案"（笔记、历史 .res、精修记录）和体积巨大的衍射帧，
 *     导入时按扩展名白名单挑文件，答案留在原处，帧永远不进来；
 *   - 原目录只读不动——导入是复制，原始数据永远有据可查。
 *
 * 纪律（与"解压/下载的文件是不可信数据"一致）：源目录只按名字读文件，不执行其中任何东西；
 * 目标目录名只允许 [a-z0-9._-]，杜绝路径穿越；已存在同名导入时拒绝覆盖（要换就显式 --force）。
 */
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { EXTERNAL_DATA_DIR } from './paths.js'
import { exists, sha256File } from './fsx.js'

/** 默认只收"文本型衍射/结构文件"；.raw/.sfrm 这类帧文件与用户笔记（.md/.txt）都不在其中。 */
export const DEFAULT_INCLUDE = ['hkl', 'ins', 'res', 'lst', 'p4p', 'prp', 'abs', 'lxt', 'cif']
const SKIP_DIRS = new Set(['node_modules', '.git'])
const MAX_DEPTH = 6

export const validateName = (name) => /^[a-z0-9][a-z0-9._-]{1,48}$/.test(name)

async function walk(dir, exts, maxBytes, recursive, depth = 0, out = []) {
  if (depth > MAX_DEPTH) return out
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { if (recursive && !SKIP_DIRS.has(e.name)) await walk(p, exts, maxBytes, recursive, depth + 1, out); continue }
    if (!e.isFile() || !exts.has(extname(e.name).slice(1).toLowerCase())) continue
    const st = await stat(p)
    out.push(st.size > maxBytes ? { path: p, skipped: `超过大小上限（${(st.size / 1048576).toFixed(1)} MB）` } : { path: p, size: st.size })
  }
  return out
}

/** 列出已导入的外部数据集（读 manifest.json）。 */
export async function listExternal() {
  if (!(await exists(EXTERNAL_DATA_DIR))) return []
  const out = []
  for (const e of await readdir(EXTERNAL_DATA_DIR, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const mf = join(EXTERNAL_DATA_DIR, e.name, 'manifest.json')
    if (!(await exists(mf))) { out.push({ name: e.name, source: null, files: 0, bytes: 0, importedAt: null }); continue }
    try {
      const m = JSON.parse(await readFile(mf, 'utf8'))
      out.push({ name: e.name, source: m.source, files: m.files.length, bytes: m.files.reduce((s, f) => s + f.bytes, 0), importedAt: m.importedAt })
    } catch { out.push({ name: e.name, source: null, files: 0, bytes: 0, importedAt: null }) }
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : 1))
}

/**
 * 导入一个目录。返回 { name, dest, files: [{rel, bytes}], skipped: [{file, reason}] }。
 * 默认只看源目录的第一层（真实项目目录里常有 history/、工作副本等子目录），--recursive 才递归。
 */
export async function importExternal(src, name, { include, recursive = false, maxMb = 16, force = false, dryRun = false } = {}) {
  if (!validateName(name)) throw new Error(`invalid dataset name "${name}"：只允许小写字母、数字、. _ -，且以字母或数字开头`)
  const root = resolve(src)
  if (!(await exists(root)) || !(await stat(root)).isDirectory()) throw new Error(`source directory not found: ${src}`)
  const exts = new Set((include ?? DEFAULT_INCLUDE).map((e) => String(e).toLowerCase().replace(/^\./, '')))
  const dest = join(EXTERNAL_DATA_DIR, name)
  const had = await exists(dest)
  if (had && !force) throw new Error(`external dataset "${name}" already exists（要替换请加 --force）`)

  const found = await walk(root, exts, maxMb * 1048576, recursive)
  const files = found.filter((f) => !f.skipped).map((f) => ({ path: f.path, rel: f.path.slice(root.length + 1), bytes: f.size }))
  const skipped = found.filter((f) => f.skipped).map((f) => ({ file: f.path.slice(root.length + 1), reason: f.skipped }))
  if (!files.length) throw new Error(`nothing to import from ${src}（扩展名白名单：${[...exts].join(', ')}${recursive ? '' : '；子目录需 --recursive'}）`)

  if (!dryRun) {
    if (had) await rm(dest, { recursive: true, force: true })
    await mkdir(dest, { recursive: true })
    const manifest = { name, source: root, importedAt: new Date().toISOString(), recursive, include: [...exts], files: [] }
    for (const f of files) {
      await mkdir(join(dest, f.rel, '..'), { recursive: true })
      await copyFile(f.path, join(dest, f.rel))
      manifest.files.push({ rel: f.rel, bytes: f.bytes, sha256: await sha256File(join(dest, f.rel)) })
    }
    await writeFile(join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  }
  return { name, dest, dryRun, files: files.map((f) => ({ rel: f.rel, bytes: f.bytes })), skipped }
}
