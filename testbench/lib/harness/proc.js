/**
 * proc.js —— 跑一个 harness CLI 一轮（适配器共用）。
 *
 *   - stdout 原样落盘到 rawFile（转录的一手材料），同时按行回调给适配器解析；
 *   - stderr 只留尾部环形缓冲（报错时看）；
 *   - 超时整组杀掉（POSIX 下新建进程组：harness 会再拉起 MCP server 等子进程，
 *     只杀 harness 本身会留下孤儿——SHELX 子进程会继续写盘）。
 */
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

const SIGKILL_GRACE_MS = 8000

/**
 * @returns {Promise<{ exitCode:number|null, timedOut:boolean, stderrTail:string, lines:string[] }>}
 */
export function runCli({ cmd, args, cwd, env, timeoutMs, rawFile, onLine = () => {}, input }) {
  return new Promise((resolveP) => {
    if (rawFile) mkdir(dirname(rawFile), { recursive: true }).catch(() => {})
    const out = rawFile ? createWriteStream(rawFile, { encoding: 'utf8' }) : null
    const detached = process.platform !== 'win32'
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached, windowsHide: true })
    const lines = []
    let buf = ''
    let stderrTail = ''
    let timedOut = false
    let settled = false

    const killGroup = (sig) => {
      try {
        if (detached) process.kill(-child.pid, sig)
        else child.kill(sig)
      } catch { /* 已退出 */ }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      setTimeout(() => killGroup('SIGKILL'), SIGKILL_GRACE_MS).unref()
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      out?.write(chunk)
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        lines.push(line)
        try { onLine(line) } catch { /* 解析错误不中断采集 */ }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-8192) })

    child.on('error', (e) => { stderrTail += `\n[bench] spawn error: ${e.message}` })
    child.on('close', (code, sig) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (buf.trim()) { lines.push(buf); try { onLine(buf) } catch { /* ignore */ } }
      out?.end()
      // Windows 下没有进程组：尽力清理子进程
      if (timedOut && !detached) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
      resolveP({ exitCode: code, signal: sig, timedOut, stderrTail: stderrTail.trim(), lines })
    })
    // stdin：提示词一律走参数，stdin 关掉，避免 harness/interop 子进程吞掉管道
    child.stdin.end(input ?? '')
  })
}

/** 命令存在性与版本（detect 用）：跑 `<cmd> --version`，超时 20s。 */
export async function probeVersion(cmd, env, args = ['--version']) {
  const r = await runCli({ cmd, args, env, timeoutMs: 20_000 })
  const text = (r.lines.join('\n') || r.stderrTail).trim()
  return { exitCode: r.exitCode, timedOut: r.timedOut, text: text.split('\n')[0] || '' }
}
