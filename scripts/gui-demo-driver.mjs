#!/usr/bin/env node
/**
 * gui-demo-driver.mjs —— 持久演示驱动：spawn crystal-mcp（--gui 指向 GUI 包），
 * 走一段真实 LLM 动作（configure → show → analysis → structure_overview → focus），
 * 然后保持进程存活，让人类可以从容打开 GUI 观察。Ctrl+C 退出并清理。
 */
import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MCP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const GUI_ROOT = resolve(MCP_ROOT, '..', 'crystal-mcp-gui')
const SERVER = join(MCP_ROOT, 'dist', 'server.js')
const WS = join(MCP_ROOT, '.crystal-test', 'gui-demo-ws')
rmSync(WS, { recursive: true, force: true })
mkdirSync(WS, { recursive: true })
for (const f of ['HNO3_auto.ins', 'HNO3_auto.hkl', 'symmlib.xld']) {
  copyFileSync(join(MCP_ROOT, 'samples', f), join(WS, f))
}

const proc = spawn(process.execPath, [SERVER, '--workspace', WS, '--name', 'HNO3_auto'], { cwd: MCP_ROOT })
proc.stdout.setEncoding('utf8')
proc.stderr.on('data', (d) => process.stderr.write(`[mcp] ${d}`))

let buf = ''
let nextId = 1
const pending = new Map()
proc.stdout.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve: res } = pending.get(msg.id)
      pending.delete(msg.id)
      res(msg.result)
    }
  }
})
function request(method, params) {
  const id = nextId++
  return new Promise((res) => {
    pending.set(id, { resolve: res })
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}
async function call(name, args) {
  const r = await request('tools/call', { name, arguments: args })
  return JSON.parse(r.content[0].text)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gui-demo', version: '0' } })
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  console.log('initialized, tools:', init.instructions ? 'ok' : '?')

  await call('crystal_gui', { action: 'configure', path: GUI_ROOT })
  console.log('gui configured — window should pop up on first solve step')
  await call('crystal_menu', { action: 'show' })
  console.log('show done')
  await sleep(1500)
  await call('crystal_menu', { action: 'select', option: 'analysis' })
  console.log('analysis menu entered')
  await sleep(800)
  await call('crystal_menu', { action: 'select', option: 'structure_overview' })
  console.log('structure_overview done')
  await sleep(800)
  await call('crystal_menu', { action: 'select', option: 'structure_summary' })
  console.log('structure_summary done')
  await sleep(800)
  await call('crystal_menu', { action: 'select', option: 'structure_focus', inputs: { atom: 'N1', mode: 'initial' } })
  console.log('structure_focus done — demo session alive; Ctrl+C to stop')

  // 保活（人类观察窗口）；Ctrl+C 清理
  setInterval(() => {}, 1 << 30)
  process.on('SIGINT', () => { try { proc.kill() } catch {} ; process.exit(0) })
}

main().catch((e) => { console.error(e); try { proc.kill() } catch {} ; process.exit(1) })
