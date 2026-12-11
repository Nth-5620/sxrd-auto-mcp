#!/usr/bin/env node
/**
 * gui-smoke.mjs —— GUI 联动端到端冒烟（原生 egui 版，不跑 SHELX，秒级完成）。
 *
 * 链路：crystal-mcp（crystal_gui configure 指向 crystal-mcp-gui 包目录）→ 首次 crystal_menu 调用
 *   → gui-link.json 落盘 → 原生 GUI 进程被唤醒（独立窗口）
 *   → hub /state 快照含 call/result/structure 事件。
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MCP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const GUI_ROOT = resolve(MCP_ROOT, '..', 'crystal-mcp-gui')
const SERVER = join(MCP_ROOT, 'dist', 'server.js')
const GUI_EXE = join(GUI_ROOT, 'target', 'release', process.platform === 'win32' ? 'crystal-mcp-gui.exe' : 'crystal-mcp-gui')
const SAMPLES = join(MCP_ROOT, 'samples')
const WS = join(MCP_ROOT, '.crystal-test', 'gui-smoke-ws')

let passed = 0
let failed = 0
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail ? ' — ' + detail : ''}`) }
}

class RpcClient {
  constructor(args) {
    this.proc = spawn(process.execPath, [SERVER, ...args], { cwd: MCP_ROOT })
    this.buf = ''
    this.pending = new Map()
    this.nextId = 1
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk
      let idx
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim()
        this.buf = this.buf.slice(idx + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id != null && this.pending.has(msg.id)) {
          const { resolve: res } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          res(msg.result)
        }
      }
    })
    this.proc.stderr.on('data', (d) => process.stderr.write(`    [mcp] ${d}`))
  }
  request(method, params) {
    const id = this.nextId++
    return new Promise((res) => {
      this.pending.set(id, { resolve: res })
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  async callTool(name, args) {
    const r = await this.request('tools/call', { name, arguments: args })
    return JSON.parse(r.content[0].text)
  }
  close() {
    this.proc.stdin.end()
    return new Promise((res) => { this.proc.kill(); this.proc.on('exit', res) })
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  rmSync(WS, { recursive: true, force: true })
  mkdirSync(WS, { recursive: true })
  for (const f of ['HNO3_auto.ins', 'HNO3_auto.hkl', 'symmlib.xld']) {
    copyFileSync(join(SAMPLES, f), join(WS, f))
  }

  check('原生 GUI 可执行文件已构建', existsSync(GUI_EXE), GUI_EXE)

  console.log('\n===== 1. crystal-mcp 首次调用 → hub/link 文件/GUI 唤醒 =====')
  const mcp = new RpcClient(['--workspace', WS, '--name', 'HNO3_auto'])

  const init = await mcp.request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'gui-smoke', version: '0.0.0' },
  })
  mcp.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  check('initialize ok', typeof init.instructions === 'string' && init.instructions.includes('crystal_menu'))

  const tools = await mcp.request('tools/list', {})
  const names = tools.tools.map((t) => t.name)
  check('tools 含 crystal_menu + crystal_gui', names.includes('crystal_menu') && names.includes('crystal_gui'), names.join(','))

  // 指向 GUI 包目录：resolveGuiEntry 应解析到 target/release 下的原生二进制
  await mcp.callTool('crystal_gui', { action: 'configure', path: GUI_ROOT })
  const status = await mcp.callTool('crystal_gui', { action: 'status' })
  check('crystal_gui configure/status', status.configured === true && !!status.entry, JSON.stringify(status))

  const show = await mcp.callTool('crystal_menu', { action: 'show' })
  check('crystal_menu show ok', typeof show.menu === 'string' && show.menu.length > 0)

  await sleep(2500)

  const linkPath = join(WS, '.crystal', 'gui-link.json')
  check('gui-link.json 落盘', existsSync(linkPath))
  const link = JSON.parse(readFileSync(linkPath, 'utf8'))
  check('link 文件含 port/token', typeof link.port === 'number' && typeof link.token === 'string')

  const hubState = await (await fetch(`http://127.0.0.1:${link.port}/state?token=${encodeURIComponent(link.token)}`)).json()
  check('hub /state connected', hubState.connected === true)
  check('hub 快照含 call 事件', Array.isArray(hubState.calls) && hubState.calls.length >= 1)
  check('hub 快照含 result 事件', Array.isArray(hubState.results) && hubState.results.length >= 1)
  check('hub 快照含 structure 事件', !!hubState.structure && typeof hubState.structure.content === 'string' && hubState.structure.content.includes('CELL'),
    hubState.structure ? hubState.structure.path : 'null')
  check('structure 指向 HNO3_auto.ins', hubState.structure?.path?.endsWith('HNO3_auto.ins'))

  console.log('\n===== 2. 原生 GUI 进程联动 =====')
  const guiProcUp = await guiProcessAlive()
  check('crystal-mcp-gui 原生进程已被 MCP 唤醒', guiProcUp)

  console.log('\n===== 3. 第二次 select 调用 → hub 事件继续累积 =====')
  await mcp.callTool('crystal_menu', { action: 'select', option: 'analysis' })
  await mcp.callTool('crystal_menu', { action: 'select', option: 'structure_overview' })
  await sleep(1500)
  const hubState2 = await (await fetch(`http://127.0.0.1:${link.port}/state?token=${encodeURIComponent(link.token)}`)).json()
  check('select 后 hub 事件继续累积', hubState2.calls.length > hubState.calls.length)

  await mcp.close()

  console.log(`\n===== 结果：${passed} passed, ${failed} failed =====`)
  process.exit(failed > 0 ? 1 : 0)
}

function guiProcessAlive() {
  return new Promise((res) => {
    const name = process.platform === 'win32' ? 'crystal-mcp-gui' : 'crystal-mcp-gui'
    const script = process.platform === 'win32'
      ? `(Get-Process -Name '${name}' -ErrorAction SilentlyContinue) -ne $null`
      : 'pgrep -c crystal-mcp-gui || true'
    const p = spawn(process.platform === 'win32' ? 'powershell' : 'bash',
      process.platform === 'win32' ? ['-NoProfile', '-Command', script] : ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    p.stdout.on('data', (d) => { out += d.toString() })
    p.on('exit', () => {
      const n = parseInt(out.trim(), 10)
      res(process.platform === 'win32' ? out.trim() === 'True' : Number.isFinite(n) && n > 0)
    })
    p.on('error', () => res(false))
  })
}

main().catch((e) => { console.error(e); process.exit(1) })
