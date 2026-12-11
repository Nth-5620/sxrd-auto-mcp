/**
 * doctor.js —— 测试台环境自检（**不调用 LLM**，所以不需要模型凭据也能跑）。
 *
 * 逐项验证"一次真实运行"所依赖的每一环，任何一环缺失都会给出该修哪里：
 *   Node → MCP 入口与构建新鲜度 → SHELX 二进制 → SHELX 真实启动 → MCP 握手 + cwd→工作区 →
 *   Agent Skills 源 → harness 适配器与安装 → 模型凭据（只报变量名，不读值）。
 */
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SHELX_DIR, MCP_SERVER_ENTRY, REPO_ROOT, SECRETS_FILE, SKILLS_SRC_DIR } from './paths.js'
import { exists, readJson } from './fsx.js'
import { listSkills, loadSecrets, loadSettings } from './run.js'
import { getHarness, listHarnesses } from './harness/index.js'
import { probeMcp } from './mcp-probe.js'
import { runCli } from './harness/proc.js'

const SHELX_PROGRAMS = ['shelxt', 'shelxl', 'shelxs', 'shelxd', 'platon']

function findBin(dir, program) {
  const names = process.platform === 'win32' ? [`${program}.exe`, program] : [program, `${program}.exe`]
  return names.map((n) => join(dir, n)).find((p) => existsSync(p)) ?? null
}

/** 递归取目录下最新的 mtime（判断 dist 是否比 src 旧）。 */
async function newestMtime(dir, depth = 0) {
  let newest = 0
  if (depth > 6) return newest
  let entries = []
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return newest }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) newest = Math.max(newest, await newestMtime(p, depth + 1))
    else { try { newest = Math.max(newest, (await stat(p)).mtimeMs) } catch { /* ignore */ } }
  }
  return newest
}

export async function doctor({ verbose = false, probe = false } = {}) {
  const lines = []
  let bad = 0
  const say = (mark, label, detail = '') => { lines.push({ mark, label, detail }); console.log(`${mark} ${label}${detail ? `  ${detail}` : ''}`) }
  const ok = (l, d) => say('✓', l, d)
  const fail = (l, d) => { bad++; say('✗', l, d) }
  const warn = (l, d) => say('!', l, d)

  // 1) Node
  const nodeMajor = Number(process.versions.node.split('.')[0])
  if (nodeMajor >= 22) ok(`node ${process.version}`, process.execPath)
  else fail(`node ${process.version}`, '需要 ≥ 22.7（被测 MCP 用 --experimental-strip-types）')

  // 2) MCP 入口 + 构建新鲜度
  const pkg = await readJson(join(REPO_ROOT, 'package.json')).catch(() => ({ name: '?', version: '?' }))
  if (!(await exists(MCP_SERVER_ENTRY))) {
    fail(`MCP 入口 ${MCP_SERVER_ENTRY}`, '不存在 — 在仓库根执行 npm run build')
  } else {
    const built = (await stat(MCP_SERVER_ENTRY)).mtimeMs
    const src = await newestMtime(join(REPO_ROOT, 'src'))
    if (src > built + 1000) fail(`MCP ${pkg.name}@${pkg.version}（dist/server.js）`, `比 src/ 旧 ${(Math.round((src - built) / 1000))}s — 先 npm run build，否则测的是旧代码`)
    else ok(`MCP ${pkg.name}@${pkg.version}（dist/server.js）`, `构建于 ${new Date(built).toISOString()}`)
  }

  // 3) SHELX
  const settings = await loadSettings()
  const shelxDir = process.env.SHELX_DIR ?? settings.shelxDir ?? DEFAULT_SHELX_DIR
  const found = Object.fromEntries(SHELX_PROGRAMS.map((p) => [p, findBin(shelxDir, p)]))
  const missingReq = ['shelxt', 'shelxl'].filter((p) => !found[p])
  if (missingReq.length) fail(`SHELX 目录 ${shelxDir}`, `缺必需程序：${missingReq.join(', ')}`)
  else ok(`SHELX 目录 ${shelxDir}`, SHELX_PROGRAMS.map((p) => `${p}:${found[p] ? 'ok' : '-'}`).join(' '))

  // 4) SHELX 真实启动（interop / 权限 / 动态库问题在这一步暴露）
  const tmp = await mkdtemp(join(tmpdir(), 'sxrd-bench-doctor-'))
  try {
    if (found.shelxt) {
      const r = await runCli({ cmd: found.shelxt, args: [], cwd: tmp, env: process.env, timeoutMs: 30_000 })
      const text = r.lines.join('\n')
      if (r.timedOut) fail('SHELXT 启动', '超时（无参运行应打印横幅后立即退出）')
      else if (/SHELXT/i.test(text) || r.exitCode === 0) ok('SHELXT 启动', `exit=${r.exitCode}；${r.stderrTail ? `stderr: ${r.stderrTail.split('\n')[0]}` : '横幅正常'}`)
      else fail('SHELXT 启动', `exit=${r.exitCode} ${r.stderrTail.split('\n')[0] ?? ''}`)
    } else warn('SHELXT 启动', '跳过（未找到可执行文件）')

    // 5) MCP 握手 + cwd → 工作区
    if (await exists(MCP_SERVER_ENTRY)) {
      const p = await probeMcp({
        entry: MCP_SERVER_ENTRY, cwd: tmp, env: { ...process.env, SHELX_DIR: shelxDir },
        call: { name: 'crystal_config', arguments: { action: 'get' } },
      })
      if (!p.ok) fail('MCP 握手', `${p.error}${p.stderr ? `\n    ${p.stderr.trim().split('\n').slice(-3).join('\n    ')}` : ''}`)
      else {
        ok(`MCP 握手 ${p.serverInfo?.name}@${p.serverInfo?.version}`, `${p.tools.length} 个工具：${p.tools.join(', ')}`)
        const text = p.callResult?.content?.[0]?.text
        let ws = null
        try { ws = JSON.parse(text).effective?.workspace } catch { /* ignore */ }
        const same = ws && join(ws).replace(/[\\/]+$/, '').toLowerCase() === join(tmp).replace(/[\\/]+$/, '').toLowerCase()
        if (same) ok('cwd → 工作区', `以 ${tmp} 为 cwd 启动，server 认定 workspace=${ws}`)
        else fail('cwd → 工作区', `期望 ${tmp}，实际 ${ws ?? '(读取失败)'} — server 没有把 cwd 当工作区`)
        if (verbose && p.instructions) console.log(`\n[instructions]\n${p.instructions}\n`)
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }

  // 6) Agent Skills 源
  const skills = await listSkills()
  if (!skills.length) warn(`Agent Skills 源 ${SKILLS_SRC_DIR}`, '未发现技能（每个子目录需含 SKILL.md）')
  else ok(`Agent Skills 源 ${SKILLS_SRC_DIR}`, skills.map((s) => s.name).join(', '))

  // 7) harness
  const secrets = await loadSecrets()
  for (const id of await listHarnesses()) {
    const h = await getHarness(id)
    let d
    try { d = await h.detect(process.env) } catch (e) { d = { installed: false, detail: e.message } }
    if (!d.installed) { warn(`harness ${id}`, `未安装 — ${d.installHint ?? d.detail ?? ''}`); continue }
    let auth = { ok: true, missing: [] }
    try { auth = (await h.authRequirements?.(secrets)) ?? auth } catch (e) { auth = { ok: false, missing: [e.message] } }
    if (!auth.ok) warn(`harness ${h.displayName} ${d.version ?? ''}`, `已安装；缺模型凭据：${auth.missing.join('、')}（写入 ${SECRETS_FILE}）${auth.hint ? `；${auth.hint}` : ''}`)
    else ok(`harness ${h.displayName} ${d.version ?? ''}`, `已安装，可运行${auth.hint ? `；${auth.hint}` : ''}${d.detail ? `；${d.detail}` : ''}`)
  }

  // 8) 凭据文件
  if (!(await exists(SECRETS_FILE))) warn(`凭据文件 ${SECRETS_FILE}`, '不存在 — 只有接入外部模型 provider 时才必须；OpenCode 内置免费模型可直接跑')
  else {
    const names = Object.keys(secrets)
    ok(`凭据文件 ${SECRETS_FILE}`, names.length ? `含变量：${names.join(', ')}` : '存在但为空')
  }

  // 9) 可选：harness ↔ MCP 连接 + cwd 落点实测（每个 harness 建一个一次性运行，不需要模型凭据）
  if (probe) {
    console.log('\n—— harness ↔ MCP 连接与工作区落点（--probe）——')
    const { probeHarness } = await import('./harness/probe.js')
    for (const id of await listHarnesses()) {
      const d = (await getHarness(id)).displayName
      let p
      try { p = await probeHarness(id) } catch (e) { p = { connected: false, status: `probe 失败：${e.message}`, cwdOk: false, stray: [] } }
      if (p.connected) ok(`${d} 连接 MCP`, `已连接${p.registeredTools != null ? `，注册 ${p.registeredTools} 个工具` : ''}`)
      else fail(`${d} 连接 MCP`, String(p.status ?? '未连接'))
      if (p.cwdOk) ok(`${d} 工作区落点`, 'MCP 子进程 cwd = 对话文件夹（.crystal/ 落在对话文件夹内）')
      else fail(`${d} 工作区落点`, `.crystal/ 没有落在对话文件夹${p.stray?.length ? `；在别处发现：${p.stray.join('；')}` : ''}`)
    }
    bad = lines.filter((l) => l.mark === '✗').length
  }

  console.log(bad ? `\n自检未通过：${bad} 项失败。` : '\n自检通过（不调用 LLM 的部分全部就绪）。')
  return { ok: bad === 0, bad, lines }
}
