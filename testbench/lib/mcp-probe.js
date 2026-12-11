/**
 * mcp-probe.js —— 不依赖 SDK 的最小 MCP stdio 探针（手写 JSON-RPC）。
 *
 * doctor 用它验证两件事：
 *   1) 被测 server 能在本环境启动并完成握手、列出工具；
 *   2) **以目录 D 为 cwd 启动时，server 认定的工作区就是 D**（W1 契约在"MCP 侧"的直接验证——
 *      harness 侧是否真的用对话文件夹当 cwd，由各 harness 适配器另测）。
 */
import { spawn } from 'node:child_process'

/** 跑一次握手 + tools/list + 可选的一次工具调用。返回 { ok, serverInfo, tools, call, stderr, cwdEcho }。 */
export function probeMcp({ entry, cwd, env, call = null, timeoutMs = 30_000 }) {
  return new Promise((resolveP) => {
    const childEnv = { ...env }
    delete childEnv.CRYSTAL_WORKSPACE // 探针只测"cwd → 工作区"，显式工作区变量会掩盖结论
    const child = spawn(process.execPath, [entry], { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    const pending = new Map()
    let buf = ''
    let stderr = ''
    let nextId = 1
    let done = false
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); child.kill(); resolveP(r) }
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout', stderr }), timeoutMs)
    const request = (method, params) => new Promise((res, rej) => {
      const id = nextId++
      pending.set(id, { res, rej })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        const p = pending.get(msg.id)
        if (!p) continue
        pending.delete(msg.id)
        if (msg.error) p.rej(new Error(JSON.stringify(msg.error))); else p.res(msg.result)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4096) })
    child.on('error', (e) => finish({ ok: false, error: `spawn: ${e.message}`, stderr }))
    child.on('exit', (code) => { if (!done) finish({ ok: false, error: `server exited early (code ${code})`, stderr }) })

    ;(async () => {
      try {
        const init = await request('initialize', {
          protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sxrd-bench-probe', version: '0' },
        })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
        const list = await request('tools/list')
        let callResult = null
        if (call) callResult = await request('tools/call', { name: call.name, arguments: call.arguments ?? {} })
        finish({ ok: true, serverInfo: init.serverInfo, instructions: init.instructions, tools: (list.tools ?? []).map((t) => t.name), callResult, stderr })
      } catch (e) {
        finish({ ok: false, error: e.message, stderr })
      }
    })()
  })
}
