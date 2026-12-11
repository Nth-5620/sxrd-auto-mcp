#!/usr/bin/env node --experimental-strip-types
/**
 * session-driver.ts —— 完整会话记录器（测试通道）。
 *
 * 角色设定：本脚本扮演 LLM（规则化策略，仅使用程序回传的文本做决策，与真实 agent
 * 处于完全相同的信息位），通过 MCP stdio 协议驱动 dist/server.js 完成一轮真实的
 * 「原始数据 → SHELXT 求解 → 收集 → 领域分析 → 报告」会话。
 *
 * 记录内容（控制台 + transcript 文件全量双写，不截断）：
 *   ▶ 每一条 LLM → server 的 JSON-RPC 请求（工具名 + 完整参数）
 *   ◀ 每一条 server → LLM 的完整返回（菜单文本/摘要/坐标/错误，一字不落）
 *   🤖 每一个「LLM 决策点」：当时看到的依据 + 所做的决策（真实 agent 在此推理）
 *   ⏱ 每次调用的耗时
 *
 * 运行：npm run session（需先 npm run build；solve_xt 需要 bin/shelxt.exe）
 */
import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const SERVER = join(ROOT, 'dist', 'server.js')
const SAMPLES = join(ROOT, 'samples')
const WS = join(ROOT, '.crystal-test', 'session-ws')
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const TRANSCRIPT = join(ROOT, '.crystal-test', 'transcripts', `session-${stamp}.md`)

// ---------- 准备：全新 workspace（贴近真实用户起步状态） ----------
rmSync(WS, { recursive: true, force: true })
mkdirSync(WS, { recursive: true })
mkdirSync(join(ROOT, '.crystal-test', 'transcripts'), { recursive: true })
for (const f of ['HNO3_auto.ins', 'HNO3_auto.hkl', 'symmlib.xld']) {
  copyFileSync(join(SAMPLES, f), join(WS, f))
}

// ---------- 转录记录 ----------
const logLines: string[] = []
function log(s = ''): void { console.log(s); logLines.push(s) }
function logFrame(dir: string, obj: unknown, ms?: number): void {
  log('')
  log(`┌${'─'.repeat(76)}`)
  log(`│ ${dir}${ms != null ? `   ⏱ ${ms}ms` : ''}`)
  log(`└${'─'.repeat(76)}`)
  log(JSON.stringify(obj, null, 2))
}
function decision(evidence: string, action: string): void {
  log('')
  log(`🤖 ┌─ LLM 决策点 ─────────────────────────────────────────────`)
  for (const line of wrap(`依据（程序回传给我的信息）: ${evidence}`, 72)) log(`🤖 │ ${line}`)
  for (const line of wrap(`决策: ${action}`, 72)) log(`🤖 │ ${line}`)
  log(`🤖 └──────────────────────────────────────────────────────`)
}
function wrap(s: string, n: number): string[] {
  const out: string[] = []
  for (const raw of s.split('\n')) for (let i = 0; i < raw.length; i += n) out.push(raw.slice(i, i + n))
  return out
}

// ---------- 手写 JSON-RPC stdio 客户端（与真实 MCP 客户端同一线上协议） ----------
class RpcClient {
  private proc: ReturnType<typeof spawn>
  private buf = ''
  private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>()
  private nextId = 1

  constructor(args: string[]) {
    this.proc = spawn(process.execPath, [SERVER, ...args], { cwd: ROOT })
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk: string) => {
      this.buf += chunk
      let idx: number
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim()
        this.buf = this.buf.slice(idx + 1)
        if (!line) continue
        let msg: Record<string, unknown>
        try { msg = JSON.parse(line) } catch { continue }
        const id = msg.id as number | undefined
        if (id != null && this.pending.has(id)) {
          const p = this.pending.get(id)!
          this.pending.delete(id)
          // ◀ 完整记录 server → LLM 的响应帧
          logFrame(`◀ IN  server → LLM  (response to #${id})`, msg)
          msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result)
        }
      }
    })
    this.proc.stderr.on('data', (d: string) => process.stderr.write(`  [srv-stderr] ${d}`))
  }

  async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++
    const frame = { jsonrpc: '2.0', id, method, params }
    logFrame(`▶ OUT LLM → server  #${id} ${method}`, frame)
    const t0 = Date.now()
    const res = await new Promise<unknown>((res, rej) => {
      this.pending.set(id, { res, rej })
      this.proc.stdin.write(JSON.stringify(frame) + '\n')
    })
    logFrame(`◀ IN  server → LLM  (timing of #${id})`, { note: `request #${id} completed` }, Date.now() - t0)
    return res as Record<string, unknown>
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    const frame = { jsonrpc: '2.0', method, params }
    logFrame('▶ OUT LLM → server  (notification)', frame)
    this.proc.stdin.write(JSON.stringify(frame) + '\n')
  }

  /** crystal_menu 快捷调用：返回程序语义结果（content[0].text 解析后） */
  async menu(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await this.request('tools/call', { name: 'crystal_menu', arguments: args })
    const content = (r.content as { type: string; text: string }[])[0]
    return JSON.parse(content.text) as Record<string, unknown>
  }

  close(): Promise<void> {
    this.proc.stdin.end()
    return new Promise((res) => { this.proc.kill(); this.proc.on('exit', res) })
  }
}

/** 从 show.menu 文本解析当前层可见项的稳定 option id（排除 0/负数的元操作行） */
function visibleIds(menuText: string): string[] {
  return [...menuText.matchAll(/^\s*(\d+):\s*([a-z][a-z_0-9-]*)/gm)].filter((m) => Number(m[1]) > 0).map((m) => m[2])
}

async function main(): Promise<void> {
  log('# crystal-mcp 完整会话转录')
  log('')
  log(`- 时间: ${new Date().toISOString()}`)
  log(`- 传输: MCP stdio（JSON-RPC 2.0，每帧一行）`)
  log(`- server: dist/server.js --workspace <session-ws> --shelx-dir bin（基名自动探测 → HNO3_auto）`)
  log(`- 数据: HNO3_auto.ins/.hkl（Cu-BTB-DAPYZ 原始数据，真实样品）`)
  log(`- LLM 角色: 规则化策略驱动器（与真实 agent 相同信息位，仅凭程序回传文本决策）`)
  log(`- 目标: 原始数据 → SHELXT 求解 → 收集 → 领域分析 → 报告`)

  const client = new RpcClient(['--workspace', WS, '--shelx-dir', join(ROOT, 'bin')])

  // ── MCP 握手 ──
  log('')
  log('████ 0. MCP 握手与工具发现 ████')
  const initRes = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'session-driver', version: '0.1.0' },
  })
  client.notify('notifications/initialized')
  log(`🤖    （server 信息: ${JSON.stringify(initRes.serverInfo)}；instructions 已收到，长度 ${(initRes.instructions as string)?.length ?? 0} 字符）`)
  const tools = await client.request('tools/list')
  log(`🤖    （工具清单: ${(tools.tools as { name: string }[]).map((t) => t.name).join(', ')}）`)

  // ── 1. 主菜单 ──
  log('')
  log('████ 1. 展示主菜单，规划流程 ████')
  const show1 = await client.menu({ action: 'show' })
  const ids1 = visibleIds(show1.menu as string)
  decision(
    `主菜单可执行项: ${ids1.join(', ')}；菜单披露流程路线 1.prep → 2.solve → 3.refine → 4.collect（硬门禁按序）`,
    '从 prep 开始（数据已在 workspace，prep 负责拷贝到 SHELX 工作区）',
  )
  await client.menu({ action: 'select', option: 'prep' })

  // ── 2. 求解（solve_xt） ──
  log('')
  log('████ 2. SHELXT 求解（含双手解择取） ████')
  const show2 = await client.menu({ action: 'show' })
  decision(
    `prep 后可执行项: ${visibleIds(show2.menu as string).join(', ')}；solve 已解锁`,
    '进入 solve 子菜单；solve_xt 自动确定空间群且输出双手解对照表（数据更完整，便于复核），选它，hand 先用默认 auto（程序给默认值，复核后可用 inputs.hand 覆盖）',
  )
  const nav = await client.menu({ action: 'select', option: 'solve' })
  log(`🤖    （主菜单 solve 是导航项: ${JSON.stringify(nav.message)}）`)
  await client.menu({ action: 'show' })
  const xt = await client.menu({ action: 'select', option: 'solve_xt' })
  const xtr = (xt.result ?? {}) as Record<string, unknown>
  const xtMsgs = (xtr.messages as string[] | undefined)?.filter((m) => m.includes('[shelxt]')).join(' | ') ?? ''
  decision(
    `solve_xt 返回: success=${JSON.stringify(xtr.success)}, atoms=${JSON.stringify(xtr.atomCount)}, sg=${JSON.stringify(xtr.spaceGroupHM ?? xtr.spaceGroup)}；${xtMsgs}`,
    '复核双手数据：两手对照表与 Flack 标注都在回传里；两手化学式不同是化学层面信号，程序择手只是默认值 → 记录为审查点，先接受 auto 继续分析',
  )
  // 择手覆盖演示（docs/49 §6.2）：LLM 复核后可按 inputs.hand 拍板，无需改程序行为
  const xt2 = await client.menu({ action: 'select', option: 'solve_xt', inputs: { hand: 'a' } })
  const xt2r = (xt2.result ?? {}) as Record<string, unknown>
  const xt2Sel = ((xt2r.messages as string[] | undefined) ?? []).find((m) => m.includes('selected hand')) ?? ''
  log(`🤖    （择手覆盖 inputs.hand='a': ${JSON.stringify(xt2Sel).slice(0, 220)}）`)

  // ── 3. 收集 + 领域分析 ──
  log('')
  log('████ 3. 收集产物与领域分析 ████')
  await client.menu({ action: 'select', index: 0 })
  const col = await client.menu({ action: 'select', option: 'collect' })
  log(`🤖    （collect: ${JSON.stringify((col.result as Record<string, unknown>)?.products ?? col.message)}）`)
  await client.menu({ action: 'select', option: 'analysis' })
  const sum = await client.menu({ action: 'select', option: 'structure_summary' })
  decision(
    `结构摘要: ${String(sum.message).slice(0, 220)}`,
    '分析金属中心配位与成键环境 → 先查询原子列表找金属标签',
  )
  const atomsQ = await client.menu({ action: 'select', option: 'structure_query', inputs: { field: 'atoms' } })
  const atomsText = String((atomsQ.result as Record<string, unknown> | undefined)?.detail ?? atomsQ.message ?? '')
  const cuHit = /\b(?:Cu|CU)\d*\b/.exec(atomsText)?.[0]
  decision(
    `原子列表（节选）: ${atomsText.slice(0, 220)}`,
    `金属标签 = ${cuHit ?? '(未匹配，回退尝试 Cu1/CU1)'} → 对金属焦点做对称展开配位球分析`,
  )
  let focus: Record<string, unknown> | null = null
  for (const cand of [cuHit, 'Cu1', 'CU1', 'Cu2', 'CU2'].filter(Boolean) as string[]) {
    const r = await client.menu({ action: 'select', option: 'structure_focus', inputs: { atom: cand } })
    if (!r.error) { focus = r; break }
    log(`🤖    （焦点候选 ${cand} 被程序拒绝: ${JSON.stringify(r.error).slice(0, 120)}）`)
  }
  if (focus) {
    const fv = (focus.verdict ?? {}) as Record<string, unknown>
    const flags = JSON.stringify((fv.reliability as Record<string, unknown> | undefined)?.flags ?? []).slice(0, 200)
    decision(
      `焦点数据（message 节选）: ${String(focus.message).slice(0, 200)}；verdict.reliability.flags: ${flags}`,
      '坐标/距离在 result（data 通道），规则分类在 verdict 通道且带 rule+threshold——按数据自行判断金属环境完整性与 Q 峰归属，verdict 仅作参考',
    )
  }
  const dis = await client.menu({ action: 'select', option: 'disorder_merge' })
  log(`🤖    （无序归并: ${JSON.stringify(dis.message)}）`)
  const tpl = await client.menu({ action: 'select', option: 'template_match' })
  const tplData = (tpl.result ?? {}) as Record<string, unknown>
  log(`🤖    （模板匹配: ${JSON.stringify(tpl.message)}）`)
  log(`🤖    （模板库披露: ${JSON.stringify((tplData.data as Record<string, unknown> | undefined)?.library ?? null).slice(0, 220)}）`)
  const hkl = await client.menu({ action: 'select', option: 'hkl_health' })
  decision(`数据体检: ${JSON.stringify(hkl.message)}`, '反射完整性/统计正常 → 记录基线，待精修后复查 R 值')
  // 周期性全局数据块（docs/49 §6.3）：HM 空间群/对称操作/每胞成分/不对称单元标注
  const ov = await client.menu({ action: 'select', option: 'structure_overview', inputs: { formula: 'C41 N4 O11 Cu2' } })
  log(`🤖    （周期性概要:\n${String(ov.message).split('\n').map((l) => `        ${l}`).join('\n')}）`)

  // ── 4. 报告与收尾 ──
  log('')
  log('████ 4. 报告、审计与退出 ████')
  await client.menu({ action: 'select', index: 0 })
  await client.menu({ action: 'select', option: 'report' })
  const rep = await client.menu({ action: 'select', option: 'report_summary' })
  decision(
    `报告（message 节选）: ${String(rep.message).split('\n').slice(0, 6).join(' ⏎ ').slice(0, 320)}`,
    '当前为初解（未精修，R1=n/a）：报告头部已给 HM 空间群/不对称单元/每胞成分；下一步真实流程应 promote 模型进 refine 循环（能力待补，见 docs/48 §3.2）',
  )
  await client.menu({ action: 'log' })
  decision('会话目标已完成：初解 + 领域体检 + 审计日志', '执行元操作 -2 结束会话')
  await client.menu({ action: 'select', index: -2 })
  await client.close()

  log('')
  log('████ 会话结束 ████')
  log('')
  log(`📄 完整转录已保存: ${TRANSCRIPT}`)
  logLines.push('', `_transcript saved ${new Date().toISOString()}_`)
  const { writeFileSync } = await import('node:fs')
  writeFileSync(TRANSCRIPT, logLines.join('\n'), 'utf-8')
  console.log(`\n(转录文件已写入: ${TRANSCRIPT})`)
}

main().catch(async (e) => {
  console.error('SESSION FATAL:', e)
  process.exitCode = 1
})
