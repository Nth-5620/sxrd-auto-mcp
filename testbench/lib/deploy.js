/**
 * deploy.js —— 把被测 MCP 的"发行内容"同步到隔离目录（~/.sxrd-bench/mcp/）。
 *
 * 为什么不直接跑仓库里的 dist/server.js（平台实测事故，2026-12-11）：
 *   MCP 注册里的 server 路径对 agent 是可见的，agent 会顺着路径去"参观"那个目录。若那正是开发仓库，
 *   它就能读到测试台的画像/场景/检查项（引导式提问的测量被污染），也可能改动真实工作区
 *   （OpenCode 的 agent 第一步就是 ls 仓库根、读 README/samples/personas）。
 *   隔离目录里只有"真实用户安装这个包之后会看到的东西"。
 *
 * 同步策略：逐文件比对大小与 mtime，只拷新增/变化的文件；删除源里已不存在的文件（防旧版本残留）。
 */
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { MCP_DEPLOY_DIR, REPO_ROOT } from './paths.js'

/** 发行内容 = package.json "files" 字段 + bin/（SHELX 二进制，仓库 .gitignore 排除但运行需要）。 */
export const PACKAGE_ITEMS = ['dist', 'docs', 'skills', 'examples', 'samples', 'agent-skills', 'bin', 'package.json', 'README.md', 'CHANGELOG.md', 'LICENSE']

export async function deployMcp({ dest = MCP_DEPLOY_DIR, src = REPO_ROOT } = {}) {
  await mkdir(dest, { recursive: true })
  const out = { root: dest, copied: 0, unchanged: 0, removed: 0, serverEntry: join(dest, 'dist', 'server.js') }
  const seen = new Set()

  // 并发运行的坑（2026-12-11）：两个运行先后调用 deployMcp 会**重建同一个共享目录**，
  // 使先前运行的 W3 基线（部署目录树快照）整体失效，报出上千处 "mcp/… 变化" 的假失败。
  // 解法：每次运行用独立部署目录（runs/<id>/mcp），并全局串行化拷贝动作。见 run.js 的 deploy.root。
  const lock = await acquireDeployLock()
  try {
    return await deployLocked(dest, src)
  } finally {
    await lock()
  }

  async function deployLocked(destDir, srcDir) {
    const seenLocal = seen
    const src = srcDir
    const sync = async (rel) => {
      const from = join(src, rel)
      if (!(await stat(from).catch(() => null))) return
      const st = await stat(from)
      seenLocal.add(rel)
      if (st.isDirectory()) {
        await mkdir(join(destDir, rel), { recursive: true })
        for (const e of await readdir(from, { withFileTypes: true })) await sync(`${rel}/${e.name}`)
        return
      }
      if (rel.endsWith('.map')) return // source map 体积大、运行无用
      const to = join(destDir, rel)
      const t = await stat(to).catch(() => null)
      if (t?.isFile() && t.size === st.size && t.mtimeMs === st.mtimeMs && !rel.startsWith('dist/')) { out.unchanged++; return }
      await mkdir(dirname(to), { recursive: true })
      await copyFile(from, to)
      out.copied++
    }
    for (const item of PACKAGE_ITEMS) await sync(item)
    const deps = await runtimeDeps(src)
    for (const rel of deps) {
      if (deps.some((p) => p !== rel && rel.startsWith(p + '/'))) continue
      await sync(rel)
    }
    out.runtimeDeps = deps.length
    out.serverEntry = join(destDir, 'dist', 'server.js')

    // 清理：隔离目录里源已不存在的文件（每个运行的目录都是新建的，这里只防同目录复用）
    const prune = async (dir, rel) => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) { await prune(join(dir, e.name), r); continue }
        if (seenLocal.has(r) || r.endsWith('.map')) continue
        await rm(join(dir, e.name), { force: true })
        out.removed++
      }
    }
    for (const item of [...PACKAGE_ITEMS, 'node_modules']) {
      if (!(await stat(join(destDir, item)).catch(() => null))?.isDirectory()) continue
      await prune(join(destDir, item), item)
    }
    return out
  }
}

/** 进程内串行化部署（多个运行并行启动时，避免同时读写同一批源文件与 dest）。 */
let deployChain = Promise.resolve()
function acquireDeployLock() {
  const prev = deployChain
  let release
  deployChain = new Promise((r) => { release = r })
  return prev.then(() => async () => release())
}

/** 生产依赖包的相对路径清单（node_modules/…）。npm 不可用时退回"整个 node_modules"（正确但慢）。 */
async function runtimeDeps(src) {
  try {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    const { stdout } = await run('npm', ['ls', '--omit=dev', '--parseable', '--all'], { cwd: src, timeout: 120_000, maxBuffer: 8 << 20 })
    return stdout.split(/\r?\n/)
      .map((l) => l.trim().replace(/\\/g, '/'))
      .filter((l) => l && l.includes('/node_modules/'))
      .map((l) => l.slice(l.lastIndexOf('/node_modules/') + 1))
      .filter((rel) => !rel.endsWith('/node_modules'))
  } catch {
    return ['node_modules']
  }
}
