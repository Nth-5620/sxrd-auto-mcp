#!/usr/bin/env node
/**
 * sxrd-bench.mjs —— SxrdAuto-MCP 测试台驱动器。
 *
 * 在一个**独立的 agent harness**（不是开发用的那个）里，把"没有晶体学经验的用户"放进一个
 * 对话文件夹，无头地逐轮对话，全程落盘转录并自动检查不变量。维护者本人扮演用户。
 *
 *   node testbench/sxrd-bench.mjs doctor                         环境自检（Node/MCP/SHELX/harness/凭据）
 *   node testbench/sxrd-bench.mjs scenarios                      列出场景
 *   node testbench/sxrd-bench.mjs import <dir> --as <name>      导入仓库之外的真实项目数据（外部数据根）
 *   node testbench/sxrd-bench.mjs externals                      列出已导入的外部数据集
 *   node testbench/sxrd-bench.mjs start --scenario <id> [--harness <id>] [--skills project|global|none]
 *                                       [--mcp-scope project|global] [--model <m>] [--label <s>] [--say "<开场白>"]
 *   node testbench/sxrd-bench.mjs persona                        打印当前运行的"用户画像"（扮演前先读）
 *   node testbench/sxrd-bench.mjs say "<以用户身份说的一句话>" [--run <id>]   跑一轮并打印轨迹
 *   node testbench/sxrd-bench.mjs status [--run <id>]            轮次/工具/检查汇总
 *   node testbench/sxrd-bench.mjs show [--run <id>] [--full]     对话提纲
 *   node testbench/sxrd-bench.mjs finish [--verdict ok|defect] [--notes "…"]
 *   node testbench/sxrd-bench.mjs replay --run <id> [--harness <id>]          把某次的用户发言重放到全新运行
 *   node testbench/sxrd-bench.mjs list                            历史运行
 *
 * 运行数据在 ~/.sxrd-bench/runs/<id>/（report.md 是给人看的入口）。
 */
import { join } from 'node:path'
import { BENCH_HOME } from './lib/paths.js'
import { listScenarios, loadScenario } from './lib/scenario.js'
import { getHarness, listHarnesses } from './lib/harness/index.js'
import { startRun, sayRun, refreshRun, finishRun, replayRun, listRuns, resolveRunDir, loadState, loadSettings } from './lib/run.js'
import { doctor } from './lib/doctor.js'
import { probeHarness } from './lib/harness/probe.js'
import { importExternal, listExternal } from './lib/import.js'

const SYM = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', pending: 'WAIT', 'n/a': ' -- ' }

/** 极简参数解析：--k v / --k=v / --flag；`say` 的消息取第一个位置参数。 */
function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) { args[a.slice(2, eq)] = a.slice(eq + 1); continue }
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next != null && !next.startsWith('--')) { args[key] = next; i++ } else args[key] = true
    } else args._.push(a)
  }
  return args
}

function printChecks(checks) {
  for (const c of checks) console.log(`  ${SYM[c.status] ?? c.status}  ${c.id.padEnd(3)} ${c.title}${c.status === 'pass' || c.status === 'n/a' ? '' : ` — ${c.detail}`}`)
}

async function main() {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  const args = parseArgs(argv.slice(1))
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log([
      'sxrd-bench —— SxrdAuto-MCP 测试台驱动器',
      '',
      '  doctor [--probe]               环境自检（不调用 LLM）；--probe 追加 harness↔MCP 连接与 cwd 落点实测',
      '  probe [--harness <id>]         只做 harness↔MCP 连接与 cwd 落点实测（不需要模型凭据）',
      '  scenarios | harnesses | list   列出场景 / harness 适配器 / 历史运行',
      '  import <dir> --as <name> [--include hkl,ins,…] [--recursive] [--max-mb 16] [--force] [--dry-run]',
      '                                 把仓库之外的真实项目数据复制进外部数据根（按扩展名白名单；帧与笔记不进来）',
      '  externals                     列出已导入的外部数据集',
      '  start --scenario <id> [--harness <id>] [--skills project|global|none] [--mcp-scope project|global] [--model <m>] [--label <s>]',
      '  persona                        打印当前运行的用户画像（扮演前先读）',
      '  say "<用户的话>" [--run <id>]    跑一轮，打印工具轨迹与检查结果',
      '  status | show [--full]         汇总 / 对话提纲',
      '  finish [--verdict ok|defect] [--notes "…"]',
      '  replay --run <id>              把某次的用户发言重放到全新运行',
      '',
      `运行数据目录：${join(BENCH_HOME, 'runs')}`,
    ].join('\n'))
    return
  }

  if (cmd === 'doctor') return void (await doctor({ verbose: args.verbose === true, probe: args.probe === true }))

  // probe：不需要模型凭据的 harness ↔ MCP 连接 + cwd 落点验证
  if (cmd === 'probe') {
    const ids = args.harness ? [args.harness] : await listHarnesses()
    for (const id of ids) {
      const p = await probeHarness(id)
      const conn = p.connected === true ? '✓' : p.connected === false ? '✗' : '!'
      const cwd = p.cwdOk ? '✓' : '✗'
      console.log(`${conn} ${p.displayName}  MCP 连接：${p.connected === true ? `已连接${p.registeredTools != null ? `（注册 ${p.registeredTools} 个工具）` : ''}` : p.status}${p.detail ? `  ${p.detail}` : ''}`)
      console.log(`${cwd} ${p.displayName}  MCP 子进程 cwd = 对话文件夹：${p.cwdOk ? '是（.crystal/ 落在对话文件夹内）' : `否${p.stray?.length ? `——在别处发现：${p.stray.join('；')}` : ''}`}`)
    }
    return
  }

  if (cmd === 'scenarios') {
    for (const id of await listScenarios()) {
      const s = await loadScenario(id)
      console.log(`${id.padEnd(28)} [${s.difficulty ?? '-'}] ${s.title}\n${''.padEnd(30)}探针：${(s.probes ?? []).join(', ') || '-'}`)
    }
    return
  }

  if (cmd === 'import') {
    const src = args._[0]
    if (!src || !args.as) throw new Error('import needs <dir> --as <name>（name 只允许小写字母/数字/._-）')
    const r = await importExternal(src, args.as, {
      include: args.include ? String(args.include).split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      recursive: args.recursive === true,
      maxMb: args['max-mb'] ? Number(args['max-mb']) : undefined,
      force: args.force === true,
      dryRun: args['dry-run'] === true,
    })
    console.log(`${r.dryRun ? '（预演，未写入）' : '已导入'} ${r.name} → ${r.dest}（${r.files.length} 个文件，共 ${(r.files.reduce((s, f) => s + f.bytes, 0) / 1048576).toFixed(2)} MB）`)
    for (const f of r.files) console.log(`  ${String((f.bytes / 1024).toFixed(1)).padStart(10)} KB  ${f.rel}`)
    for (const s of r.skipped) console.log(`  跳过 ${s.file}：${s.reason}`)
    console.log(`场景里这样引用：{ "from": "\${external}/${r.name}/<文件名>", "to": "<文件名>" }`)
    return
  }

  if (cmd === 'externals') {
    const list = await listExternal()
    if (!list.length) return console.log('(尚未导入任何外部数据集)')
    for (const x of list) console.log(`${x.name.padEnd(24)} ${String(x.files).padStart(3)} 个文件  ${(x.bytes / 1048576).toFixed(2).padStart(8)} MB  ${x.importedAt ?? '-'}  ${x.source ?? '(无 manifest)'}`)
    return
  }

  if (cmd === 'list') {
    const runs = await listRuns()
    if (!runs.length) return console.log('(no runs)')
    for (const r of runs) console.log(`${r.id}  turns=${r.turns}  harness=${r.harness}  model=${r.model ?? '-'}  verdict=${r.verdict ?? '-'}`)
    return
  }

  if (cmd === 'start') {
    if (!args.scenario) throw new Error('start needs --scenario <id> (see: sxrd-bench scenarios)')
    const settings = await loadSettings()
    const options = {
      harness: args.harness ?? settings.harness,
      model: args.model ?? settings.model,
      variant: args.variant ?? settings.variant,
      providerConfig: settings.providerConfig ?? {},
      skillsScope: args.skills ?? settings.skillsScope,
      mcpScope: args['mcp-scope'] ?? settings.mcpScope,
      skills: args['skills-only'] ?? settings.skills,
      shelxDir: args['shelx-dir'] ?? settings.shelxDir,
      offline: args['allow-network'] ? false : settings.offline,
      yolo: args.yolo === true || settings.yolo === true,
    }
    const { state } = await startRun({ scenarioId: args.scenario, harnessId: options.harness, label: args.label, options })
    console.log(`运行 ${state.id}\n对话文件夹：${state.workspace}\nharness：${state.harness.displayName}（模型：${state.model ?? '默认'}）｜技能：${state.options.skills.length ? state.options.skills.join(', ') : '(无)'}（${state.options.skillsScope}）｜MCP：${state.options.mcpScope}`)
    console.log(`开场白（scenario.opening）：\n  ${state.scenario.opening}`)
    if (args.say === true || args.say == null) {
      // 不自动发送：扮演者先读画像（sxrd-bench persona），再决定第一句话
      console.log('\n下一步：node testbench/sxrd-bench.mjs persona  →  say "<开场白>"')
      return
    }
    return void (await doSay(state.runDir, args.say, args))
  }

  if (cmd === 'persona') {
    const runDir = await resolveRunDir(args.run)
    const s = await loadState(runDir)
    const p = s.scenario.persona
    console.log(`# 用户画像：${p.id ?? s.scenario.id}（场景 ${s.scenario.id}）\n`)
    console.log(`画像：${p.profile ?? ''}`)
    if (p.style) console.log(`说话风格：${p.style}`)
    console.log('\n## 已知事实（被问到才说，用你自己的话）')
    for (const [k, v] of Object.entries(p.knowledge ?? {})) console.log(`- ${k}：${v}`)
    if (p.whenUnknown?.length) console.log(`\n## 不知道时怎么答\n${p.whenUnknown.map((x) => `- ${x}`).join('\n')}`)
    if (p.rules?.length) console.log(`\n## 扮演纪律\n${p.rules.map((x) => `- ${x}`).join('\n')}`)
    console.log(`\n## 对话文件夹里有什么（用户视角）\n${(s.baseline.dataHashes ?? []).map(([rel]) => `- ${rel}`).join('\n')}`)
    return
  }

  if (cmd === 'say') {
    const text = args._.join(' ')
    if (!text.trim()) throw new Error('say needs a message: sxrd-bench say "<text>"')
    return void (await doSay(await resolveRunDir(args.run), text, args))
  }

  if (cmd === 'status') {
    const runDir = await resolveRunDir(args.run)
    const { state, analysis, checks } = await refreshRun(runDir)
    console.log(`运行 ${state.id}｜轮次 ${analysis.turns}｜工具调用 ${analysis.toolCallsTotal}（MCP ${analysis.crystalToolCalls}）｜错误 ${analysis.errors.length}`)
    printChecks(checks)
    return
  }

  if (cmd === 'show') {
    const state = await loadState(await resolveRunDir(args.run))
    const full = args.full === true
    for (const m of state.conversation) {
      console.log(`\n【用户 · 第 ${m.turn} 轮】${m.user}`)
      const r = String(m.reply ?? '')
      console.log(`【助手】${full ? r : r.length > 1200 ? r.slice(0, 1200) + ' …（--full 看全文）' : r}`)
    }
    if (!state.conversation.length) console.log('(还没有对话)')
    return
  }

  if (cmd === 'finish') {
    const { state, checks } = await finishRun(await resolveRunDir(args.run), { verdict: args.verdict, notes: args.notes })
    console.log(`运行 ${state.id} 已收尾。报告：${join(state.runDir, 'report.md')}`)
    printChecks(checks)
    return
  }

  if (cmd === 'replay') {
    if (!args.run) throw new Error('replay needs --run <id>')
    const { runDir } = await replayRun(await resolveRunDir(args.run), { harnessId: args.harness, label: args.label ?? 'replay' })
    console.log(`重放完成：${runDir}`)
    return
  }

  if (cmd === 'harnesses') {
    for (const id of await listHarnesses()) {
      const h = await getHarness(id)
      const d = await h.detect(process.env).catch((e) => ({ installed: false, detail: e.message }))
      console.log(`${id.padEnd(14)} ${h.displayName.padEnd(14)} ${d.installed ? `已安装 ${d.version ?? ''}` : '未安装'}  ${d.detail ?? ''}`)
    }
    return
  }

  throw new Error(`unknown command: ${cmd}`)
}

async function doSay(runDir, text, args) {
  const timeout = args.timeout ? Number(args.timeout) : undefined
  const r = await sayRun(runDir, text, { timeoutMs: timeout })
  console.log(r.trace)
  if (r.fatal) console.log(`  ⚠ 模型提供方拒绝：${r.fatal} —— 这一轮没有真正跑起来，换模型或等额度恢复后再试`)
  if (r.timedOut) console.log(`  ⚠ harness 超时被终止（exit=${r.exitCode}）`)
  if (r.exitCode && !r.timedOut) console.log(`  ⚠ harness 退出码 ${r.exitCode}${r.stderrTail ? `\n${r.stderrTail.split('\n').slice(-12).map((l) => '     ' + l).join('\n')}` : ''}`)
  console.log(`\n【助手】\n${r.reply || '(无文本回复)'}`)
  const fails = r.checks.filter((c) => c.status === 'fail')
  const sum = r.checks.reduce((a, c) => ({ ...a, [c.status]: (a[c.status] ?? 0) + 1 }), {})
  console.log(`\n检查：PASS ${sum.pass ?? 0} / FAIL ${sum.fail ?? 0}（WARN ${sum.warn ?? 0}，WAIT ${sum.pending ?? 0}，N/A ${sum['n/a'] ?? 0}）`)
  for (const c of fails) console.log(`  FAIL ${c.id} ${c.title} — ${c.detail}`)
}

main().catch((e) => { console.error(`sxrd-bench: ${e.message}`); process.exit(1) })
