/**
 * fsx.js —— 测试台的小型文件工具（零依赖）。
 *
 * 快照/比对是"工作区不变量"检查的地基：
 *   - W2（MCP 设置不被运行改写）= 配置文件 sha256 前后一致；
 *   - W3（不在对话文件夹之外落盘）= 被测仓库目录树快照前后一致；
 *   - W4（原始数据不被就地改写）= 数据文件内容哈希前后一致。
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'

export async function exists(p) {
  try { await stat(p); return true } catch { return false }
}

export async function sha256File(p) {
  const h = createHash('sha256')
  for await (const chunk of createReadStream(p)) h.update(chunk)
  return h.digest('hex')
}

export function sha256Text(s) {
  return createHash('sha256').update(s).digest('hex')
}

/**
 * 配置监视点：整文件，或文件 JSON 里的一个子树（path 为键路径）。
 * harness 会不断改写自己的全局状态文件（如 ~/.claude.json 里的项目历史），整文件哈希会把
 * "harness 自己的写入"误报成"设置被改"；只盯 MCP 注册所在的子树才是准确的不变量。
 */
export function watchLabel(w) {
  return `${w.file}${w.path ? `#${w.path.join('.')}` : ''}`
}

export async function hashWatch(w) {
  if (!(await exists(w.file))) return '<absent>'
  if (!w.path) return sha256File(w.file)
  const text = await readFile(w.file, 'utf8')
  try {
    let node = JSON.parse(text)
    for (const k of w.path) node = node == null ? undefined : node[k]
    return node === undefined ? '<absent>' : sha256Text(JSON.stringify(node))
  } catch {
    // 不是合法 JSON（或读失败）：退回整文件内容哈希，保证"变化必被看见"
    return `raw:${sha256Text(text)}`
  }
}

export async function readJson(p) {
  return JSON.parse(await readFile(p, 'utf8'))
}

export async function writeJson(p, value) {
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

export async function appendJsonl(p, record) {
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, JSON.stringify(record) + '\n', { flag: 'a' })
}

/** 读 JSONL（容忍末尾不完整行——harness 被超时杀掉时常见） */
export async function readJsonl(p) {
  let text = ''
  try { text = await readFile(p, 'utf8') } catch { return [] }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try { out.push(JSON.parse(t)) } catch { /* 跳过残行 */ }
  }
  return out
}

/**
 * 递归快照一棵目录树：相对路径（POSIX 分隔符）→ { size, mtimeMs }；目录以 "/" 结尾记 { dir }。
 * ignore(relPath) 返回 true 的路径整枝跳过（用于 .git、node_modules 这类噪声）。
 */
export async function snapshotTree(root, ignore = () => false) {
  const out = new Map()
  async function walk(dir) {
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const abs = join(dir, e.name)
      const rel = relative(root, abs).split('\\').join('/')
      if (ignore(rel)) continue
      if (e.isSymbolicLink()) { out.set(rel, { link: true }); continue }
      if (e.isDirectory()) { out.set(`${rel}/`, { dir: true }); await walk(abs); continue }
      if (!e.isFile()) continue
      try {
        const st = await stat(abs)
        out.set(rel, { size: st.size, mtimeMs: Math.round(st.mtimeMs) })
      } catch { /* 竞态删除 */ }
    }
  }
  await walk(root)
  return out
}

/** 比对两份快照 → { added, removed, changed }（均为相对路径数组）。 */
export function diffSnapshots(before, after) {
  const added = []
  const removed = []
  const changed = []
  for (const [k, v] of after) {
    if (!before.has(k)) { added.push(k); continue }
    const b = before.get(k)
    if (JSON.stringify(b) !== JSON.stringify(v)) changed.push(k)
  }
  for (const k of before.keys()) if (!after.has(k)) removed.push(k)
  return { added, removed, changed }
}

/** 把 src（文件或目录）拷到 dst（目录则递归，保留相对结构）。 */
export async function copyAny(src, dst) {
  const st = await stat(src)
  if (st.isDirectory()) {
    await mkdir(dst, { recursive: true })
    for (const e of await readdir(src)) await copyAny(join(src, e), join(dst, e))
  } else {
    await mkdir(dirname(dst), { recursive: true })
    await copyFile(src, dst)
  }
}
