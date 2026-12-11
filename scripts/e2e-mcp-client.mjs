#!/usr/bin/env node
/**
 * e2e-mcp-client.mjs —— 手写 JSON-RPC over stdio 客户端，对 dist/server.js 做协议级端到端验证。
 *
 * 不依赖 SDK 客户端（独立验证线上协议）。覆盖：
 *   实例 A（--name cu-btb-chem47）：initialize → tools/list → show → perceive → analysis
 *     → structure_focus(CU1A) → structure_extend(C007) → 硬门禁拦截 → 返回上级
 *   实例 B（自动探测基名 HNO3_auto）：show → solve 仅导航 → solve_xs（真实 SHELXS 求解）
 *     → hkl_health → log 审计 → 验证 .res 产物落盘
 *
 * 运行：npm run e2e:mcp（需先 npm run build；solve 需 bin/shelxs.exe）
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = join(ROOT, 'dist', 'server.js')
const SAMPLES = join(ROOT, 'fixtures-private')
// 真实衍射数据夹具不随源码公开（见 src/olex2/__tests__/fixtures.ts）。
// 实例 B 专门验证"真实数据求解"（断言 2 非Q原子 / 60 Q峰 / 15184 反射，都是数据本身的属性），
// 夹具缺失时跳过该实例并说明原因，其余 45+ 项仍然照跑。
const HAS_REAL_DATA = existsSync(join(SAMPLES, 'cu-btb-chem47.res'))
const E2E_WS = join(ROOT, '.crystal-test', 'e2e-ws')

let passed = 0
let failed = 0
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail ? ' — ' + detail : ''}`) }
}

/** 一个连到 server 进程的 JSON-RPC stdio 客户端 */
class RpcClient {
  constructor(args) {
    this.proc = spawn(process.execPath, [SERVER, ...args], { cwd: ROOT })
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
          const { resolve: res, reject: rej } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)
        }
      }
    })
    this.proc.stderr.on('data', (d) => process.stderr.write(`    [srv] ${d}`))
  }
  request(method, params) {
    const id = this.nextId++
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }
  async callTool(args) {
    const r = await this.request('tools/call', { name: 'crystal_menu', arguments: args })
    return JSON.parse(r.content[0].text)
  }
  /** 任意工具调用（crystal_health / crystal_config / crystal_workspace / crystal_docs / crystal_gui） */
  async callNamed(name, args = {}) {
    const r = await this.request('tools/call', { name, arguments: args })
    return JSON.parse(r.content[0].text)
  }
  close() {
    this.proc.stdin.end()
    return new Promise((res) => { this.proc.kill(); this.proc.on('exit', res) })
  }
}

async function init(client) {
  const r = await client.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e-client', version: '0.0.0' },
  })
  client.notify('notifications/initialized')
  return r
}

async function main() {
  let skipped = 0
  // 准备 e2e 工作区（把样本数据放进 workspace 根，验证沙箱布局）
  rmSync(E2E_WS, { recursive: true, force: true })
  mkdirSync(E2E_WS, { recursive: true })
  const sampleFiles = ['cu-btb-chem47.res', 'HNO3_auto.ins', 'HNO3_auto.hkl']
  if (HAS_REAL_DATA) {
    for (const f of sampleFiles) copyFileSync(join(SAMPLES, f), join(E2E_WS, f))
    copyFileSync(join(ROOT, 'samples', 'symmlib.xld'), join(E2E_WS, 'symmlib.xld'))
  } else {
    console.log('\n[skip] 真实衍射数据夹具缺失（fixtures-private/）：跳过依赖它的实例。')
    console.log('       其余协议层检查照常执行。要跑完整 E2E，把 cu-btb-chem47.res / HNO3_auto.* 放回该目录。')
  }

  if (!HAS_REAL_DATA) {
    // 实例 A/B 都建立在真实数据上，缺失时跳过；证书部分（initialize/tools/list）前已覆盖
    console.log('\n===== 实例 A/B 跳过（无真实数据夹具） =====')
  }
  // ---------- 实例 A：领域分析会话（显式 --name） ----------
  console.log('\n===== 实例 A：领域分析会话 =====')
  const a = new RpcClient(['--workspace', E2E_WS, '--name', 'cu-btb-chem47', '--shelx-dir', join(ROOT, 'bin')])
  const initA = await init(a)
  check('initialize 返回 sxrd-auto-mcp', initA.serverInfo?.name === 'sxrd-auto-mcp', JSON.stringify(initA.serverInfo))
  check('initialize 带使用说明', typeof initA.instructions === 'string' && initA.instructions.includes('crystal_menu'))

  const tools = await a.request('tools/list')
  const t = tools.tools.find((x) => x.name === 'crystal_menu')
  check('tools/list 含 crystal_menu', !!t)
  check('inputSchema 为 JSON Schema（含 action enum）', JSON.stringify(t?.inputSchema).includes('"show"'))
  for (const name of ['crystal_health', 'crystal_config', 'crystal_workspace', 'crystal_docs', 'crystal_gui', 'crystal_debug']) {
    check(`tools/list 含 ${name}`, tools.tools.some((x) => x.name === name))
  }

  // ---------- 首调用自检注入（需求 #1）+ 文档/工作区/配置工具 ----------
  const show0 = await a.callTool({ action: 'show' })
  check('首调用注入 startup 自检（READY + binaries 全命中）', show0.startup?.ok === true && typeof show0.startup.summary === 'string'
    && /shelxt:ok/.test(show0.startup.summary) && Array.isArray(show0.startup.binaries) && show0.startup.binaries.length >= 5, JSON.stringify(show0.startup?.summary ?? '(no startup)'))
  check('startup 携带文档三层披露指针（manual/skills/examples + whenToRead）', !!show0.startup?.docs?.tiers?.manual && !!show0.startup.docs.whenToRead)
  const show1 = await a.callTool({ action: 'show' })
  check('startup 只注入一次（第二次调用不再携带）', show1.startup === undefined)

  const docsList = await a.callNamed('crystal_docs', { action: 'list' })
  const docPaths = (docsList.docs ?? []).map((d) => d.path)
  check('crystal_docs list 覆盖三层（wiki/skills/examples）', docPaths.includes('docs/wiki/00_index.md') && docPaths.includes('skills/00_index.md') && docPaths.includes('examples/README.md'), JSON.stringify(docPaths))
  const docRead = await a.callNamed('crystal_docs', { action: 'read', path: 'skills/00_index.md' })
  check('crystal_docs read 返回文档正文', typeof docRead.content === 'string' && docRead.content.length > 100)
  const docBad = await a.callNamed('crystal_docs', { action: 'read', path: '../package.json' })
  check('crystal_docs 越界路径被拒', typeof docBad.error === 'string')

  const wsStatus = await a.callNamed('crystal_workspace', { action: 'status' })
  const layout = wsStatus.layout ?? {}
  check('crystal_workspace status：布局齐备（origindata/cache/output/backup/logs/projects + README/config）',
    !!layout.origindata && !!layout.cache && !!layout.output && !!layout.backup && !!layout.logs && !!layout.projects && !!layout.readme && !!layout.config)
  check('README.md 已生成且含双区标记 + 拓扑', existsSync(layout.readme) && readFileSync(layout.readme, 'utf-8').includes('crystal-mcp:auto:begin') && readFileSync(layout.readme, 'utf-8').includes('origindata'))
  check('会话日志已落盘（logs/ 下有 JSONL）', readdirSync(join(E2E_WS, '.crystal', 'logs'), { recursive: true }).some((f) => String(f).endsWith('.jsonl')))

  const cfgGet = await a.callNamed('crystal_config', { action: 'get' })
  check('crystal_config get：生效设置 + 优先级说明', cfgGet.effective?.workspace && typeof cfgGet.precedence === 'string')
  const cfgSet = await a.callNamed('crystal_config', { action: 'set', dataDir: E2E_WS })
  check('crystal_config set：写入 config.json 即刻生效', cfgSet.config?.dataDir?.toLowerCase() === E2E_WS.toLowerCase() && existsSync(layout.config))

  const health = await a.callNamed('crystal_health', {})
  check('crystal_health：完整报告（binaries/workspace/configPath）', health.report?.ok === true && Array.isArray(health.report.binaries) && !!health.report.configPath)
  check('crystal_health 不缺件时不做扫描（无 discoveredDirs）', health.discoveredDirs === undefined)

  // ---------- debug 模式（默认关 → 开 → 问题捕获+LLM 评估 → 关后无痕） ----------
  const dbg0 = await a.callNamed('crystal_debug', { action: 'status' })
  check('crystal_debug 默认关闭（零开销零落盘）', dbg0.enabled === false && dbg0.problemCountThisProcess === 0)
  await a.callNamed('crystal_debug', { action: 'enable' })
  const dbgS = await a.callNamed('crystal_debug', { action: 'status' })
  check('enable 后状态 on(session 级)', dbgS.enabled === true && dbgS.source === 'session')
  const gate2 = await a.callTool({ action: 'select', option: 'nonexistent_option_for_debug' })
  check('debug 下问题响应带 LLM 评估请求（problemId + note 指引）', typeof gate2.debug?.problemId === 'string' && /crystal_debug/.test(gate2.debug.assessmentRequest ?? ''), JSON.stringify(gate2.debug ?? '(no debug)'))
  await a.callNamed('crystal_debug', { action: 'note', body: '评估：故意传入无效 option 触发门禁；属预期行为，下一步改用合法 option id。' })
  const dbgRep = await a.callNamed('crystal_debug', { action: 'report' })
  const dbgKinds = (dbgRep.entries ?? []).map((e) => e.kind)
  check('debug report 读回 问题+LLM评估 两类条目', dbgKinds.includes('problem') && dbgKinds.includes('llm-note'), JSON.stringify(dbgKinds))
  check('debug 工件只落 <ws>/.crystal/logs/debug/', existsSync(join(E2E_WS, '.crystal', 'logs', 'debug')))
  await a.callNamed('crystal_debug', { action: 'disable' })
  const dbg1 = await a.callTool({ action: 'select', option: 'still_bad_option' })
  check('disable 后问题响应不再带 debug 字段（无痕）', dbg1.debug === undefined && typeof dbg1.error === 'string')

  const show2 = await a.callTool({ action: 'show' })
  check('show 返回主菜单（menu 文本含流程与 solve 项）', typeof show2.menu === 'string' && show2.menu.includes('solve') && show2.menu.includes('Flow route'))

  const per = await a.callTool({ action: 'perceive' })
  check('perceive 返回当前层披露文本', typeof per.perceive === 'string' && per.perceive.length > 50)

  await a.callTool({ action: 'select', option: 'analysis' })
  const summary = await a.callTool({ action: 'select', option: 'structure_summary' })
  // docs/49 §4.2：chem47 为 LATT 2 + Im-3 操作组 → 摘要应给 HM 名（不再裸露 "LATT 2" 编码）
  if (HAS_REAL_DATA) {
    check('structure_summary 给出结构摘要（HM 名 Im-3 #204）', JSON.stringify(summary).includes('Im-3 (#204'))
  } else {
    skipped += 1
  }

  await a.callTool({ action: 'select', option: 'analysis' })
  const focus = await a.callTool({ action: 'select', option: 'structure_focus', inputs: { atom: 'CU1A' } })
  if (HAS_REAL_DATA) check('structure_focus CU1A 给出桨轮簇证据（CU2A 2.65Å）', JSON.stringify(focus).includes('2.65')); else skipped += 1
  const gate = await a.callTool({ action: 'select', option: 'structure_focus' })
  check('缺必填参数被硬门禁拦截', typeof gate.error === 'string' && gate.error.includes('atom'))
  const ext = await a.callTool({ action: 'select', option: 'structure_extend', inputs: { atom: 'C007', bondKind: 'covalent' } })
  if (HAS_REAL_DATA) check('structure_extend C007 识别苯环（CSoM≈0.0117）', JSON.stringify(ext).includes('benzene-ring')); else skipped += 1
  const back = await a.callTool({ action: 'select', index: 0 })
  check('index 0 返回上级', JSON.stringify(back).includes('main'))
  await a.close()

  if (HAS_REAL_DATA) {
    // ---------- 实例 B：真实求解会话（先立项再求解——回归"任务作用域丢 shelxDir"事故） ----------
    console.log('\n===== 实例 B：真实 SHELXS 求解会话 =====')
    const b = new RpcClient(['--workspace', E2E_WS, '--shelx-dir', join(ROOT, 'bin')])
    await init(b)
    const showB = await b.callTool({ action: 'show' })
    check('新连接首调用同样注入 startup（每连接一次）', showB.startup?.ok === true && typeof showB.startup.summary === 'string')
    check('自动探测基名后 prep/solve 可见', typeof showB.menu === 'string' && showB.menu.includes('solve'))
    // 立项（真实事故顺序：先 project_new 进入任务作用域，再 solve）
    await b.callTool({ action: 'select', option: 'project' })
    const pnB = await b.callTool({ action: 'select', option: 'project_new', inputs: { crystalName: 'HNO3_auto', baseName: 'HNO3_auto' } })
    check('project_new 切入任务作用域', !pnB.error, JSON.stringify(pnB.error ?? ''))
    await b.callTool({ action: 'select', index: 0 }) // 回主菜单再走流程

    const nav = await b.callTool({ action: 'select', option: 'solve' })
    check('main.solve 仅导航不执行且 success:true（导航不是失败——debug 误报回归）', JSON.stringify(nav).includes('Navigation only') && (nav.result?.success === true))

    await b.callTool({ action: 'select', option: 'solve' })
    const xt = await b.callTool({ action: 'select', option: 'solve_xt' })
    const xtr = xt.result ?? {}
    check('solve_xt 在任务作用域成功（shelxDir 注入任务 ctx——Bug A 回归）', xtr.success === true && (xtr.atomCount ?? 0) > 0, JSON.stringify({ success: xtr.success, atomCount: xtr.atomCount, error: xt.error }))
    const xtMsgs = JSON.stringify([xtr.messages, xt.message])
    check('solve_xt 披露双手对照与择手理由', xtMsgs.includes('[shelxt]') && xtMsgs.includes('selected hand'))
    const solve = await b.callTool({ action: 'select', option: 'solve_xs' })
    const rr = solve.result ?? {}
    // docs/49 §3.4：atomCount 统一为 parseIns 口径（非 Q 峰原子）；Q 峰单独披露在 qpeakCount
    const solveOk = rr.success === true && rr.atomCount === 2 && (rr.qpeakCount ?? 0) === 60
    check('solve_xs 真实求解成功（2 非Q原子 + 60 Q峰, LATT -2）', solveOk, JSON.stringify({ success: rr.success, atomCount: rr.atomCount, qpeaks: rr.qpeakCount, sg: rr.spaceGroupHM ?? rr.spaceGroup }))
    // 任务作用域产物落任务目录（cache/conn-* 只是无任务时的回退），递归找
    const findRes = (dir) => {
      try {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const p = join(dir, e.name)
          if (e.isDirectory()) { const r = findRes(p); if (r) return r }
          else if (e.name === 'HNO3_auto.res') return p
        }
      } catch { /* ignore */ }
      return null
    }
    const taskRes = findRes(join(E2E_WS, '.crystal', 'projects'))
    check('求解产物 .res 落盘在任务目录内（任务作用域）', taskRes != null, taskRes ?? '(not found)')

    await b.callTool({ action: 'select', index: 0 })
    await b.callTool({ action: 'select', option: 'analysis' })
    const hkl = await b.callTool({ action: 'select', option: 'hkl_health' })
    check('hkl_health：15184 反射 100% observed', JSON.stringify(hkl).includes('15184'))
    const log = await b.callTool({ action: 'log' })
    check('log 审计可查', JSON.stringify(log).includes('solve_xs'))

    // ---------- 工作区联动：backup / task_finish→README+output 归档 / import_data ----------
    const bk = await b.callNamed('crystal_workspace', { action: 'backup', label: 'e2e' })
    check('crystal_workspace backup：任务产物快照落 backup/e2e-*', bk.dir?.includes('backup') && (bk.copied ?? []).some((p) => p.endsWith('.res')), JSON.stringify(bk.message))
    await b.callTool({ action: 'select', index: 0 })      // analysis → main
    await b.callTool({ action: 'select', option: 'project' }) // main → project 子菜单
    const tf = await b.callTool({ action: 'select', option: 'task_finish', inputs: { notes: 'e2e final check', status: 'converged' } })
    check('task_finish 完成任务无错误（活动任务作用域内）', !tf.error, JSON.stringify(tf.error ?? ''))
    const readmeText = readFileSync(join(E2E_WS, '.crystal', 'README.md'), 'utf-8')
    check('task_finish 后 README 自动区记录项目进度（HNO3_auto/converged）', readmeText.includes('HNO3_auto') && readmeText.includes('converged'))
    check('task_finish 自动归档交付到 output/', existsSync(join(E2E_WS, '.crystal', 'output')) && readdirSync(join(E2E_WS, '.crystal', 'output')).some((d) => d.startsWith('task_finish')))
    const imp = await b.callNamed('crystal_workspace', { action: 'import_data' })
    check('import_data：根目录数据拷入 origindata 并切换 dataDir', (imp.copied ?? []).includes('HNO3_auto.ins') && imp.effective?.dataDir?.endsWith('origindata'), JSON.stringify(imp.message))
    await b.close()


  } else {
    console.log('[skip] 实例 B（真实 SHELXS 求解）与工作区联动：缺真实数据夹具')
  }
  console.log(`\n===== 结果：${passed} pass / ${failed} fail${skipped ? ` / ${skipped} skipped（缺真实数据夹具）` : ''} =====`)
  if (failed > 0) process.exitCode = 1
}

main().catch((e) => { console.error('E2E FATAL:', e); process.exit(1) })
