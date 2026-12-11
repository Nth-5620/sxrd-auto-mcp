#!/usr/bin/env node
/**
 * gui-acceptance.mjs —— GUI「解单晶步骤自动刷新 3D」人工验收驱动（审核报告 §7.1）。
 *
 * 场景：真实 solve_xs（SHELXS）前 .res 不存在（只有无原子的 .ins），解出后 .res 带
 * 2 原子 + 60 Q 峰。bridge 在结构文件变化后自动推 structure 事件——若 GUI 的
 * Mesh.version 修复有效，3D 视图会在不进行任何窗口交互的情况下自动从空/晶胞
 * 变成「分子 + 60 个黄色 Q 峰球」；若仍是冻结缺陷则停在首帧。
 *
 * 用法：node scripts/gui-acceptance.mjs   （保持窗口可见，配合屏幕截图/肉眼验收）
 * 阶段标记：[stage:1-before-solve] / [stage:2-after-solve] / [done]
 */
import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MCP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const GUI_ROOT = resolve(MCP_ROOT, '..', 'crystal-mcp-gui')
const SERVER = join(MCP_ROOT, 'dist', 'server.js')
const WS = join(MCP_ROOT, '.crystal-test', 'gui-accept-ws')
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
    const line = buf.slice(0, idx + 1)
    buf = buf.slice(idx + 1)
    if (!line.trim()) continue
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
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gui-acceptance', version: '0' } })
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

  await call('crystal_gui', { action: 'configure', path: GUI_ROOT })
  console.log('[setup] gui configured — window should pop up on first call')
  await call('crystal_menu', { action: 'show' })
  console.log('[stage:1-before-solve] first structure push (.ins, 无原子) — 等待 12s 供 GUI 首帧渲染')
  await sleep(12000)

  await call('crystal_menu', { action: 'select', option: 'solve' })
  console.log('[run] solve menu entered')
  const r = await call('crystal_menu', { action: 'select', option: 'solve_xs' })
  console.log(`[run] solve_xs success=${r?.result?.success ?? r?.success ?? '?'} atomCount=${r?.result?.atomCount ?? r?.atomCount ?? '?'} qpeaks=${r?.result?.qpeakCount ?? r?.qpeakCount ?? '?'}`)

  console.log('[stage:2-after-solve] .res 已生成（2 原子 + 60 Q 峰）— bridge 应自动推 structure，等 12s 观察 3D 是否自动刷新')
  await sleep(12000)
  // 再补一次显式结构调用（双保险触发 push）
  await call('crystal_menu', { action: 'select', option: 'analysis' }).catch(() => {})
  await call('crystal_menu', { action: 'select', option: 'structure_summary' }).catch(() => {})
  console.log('[done] 验收窗口保持 60s…请对比两阶段截图/肉眼观察')
  await sleep(60000)
  proc.kill()
  process.exit(0)
}

main().catch((e) => { console.error('ACCEPTANCE FATAL:', e); proc.kill(); process.exit(1) })
