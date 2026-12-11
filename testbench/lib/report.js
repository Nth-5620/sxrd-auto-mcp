/**
 * report.js —— 给"扮演用户的维护者"看的两类渲染：
 *   renderTurnTrace  每轮结束时的紧凑轨迹（工具调用一行一条，错误展开），决定下一句话怎么说；
 *   renderReport     整次运行的 report.md（不变量判定 + 指标 + 对话提纲），测试-改进循环的对比依据。
 */
import { summarizeChecks } from './checks.js'

const SYM = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', pending: 'WAIT', 'n/a': ' -- ' }

/** 工具参数的紧凑展示（模型文件/命令类参数截断，避免刷屏）。 */
export function condensedArgs(name, args, max = 110) {
  if (!args || typeof args !== 'object') return ''
  let s
  if (name === 'crystal_menu') {
    const a = args
    const ins = a.inputs && Object.keys(a.inputs).length ? ` inputs=${JSON.stringify(a.inputs)}` : ''
    s = `{action:"${a.action ?? ''}"${a.option ? `, option:"${a.option}"` : ''}${a.index != null ? `, index:${a.index}` : ''}${ins}}`
  } else if (name === 'crystal_docs') s = JSON.stringify(args)
  else s = JSON.stringify(args)
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

const kb = (n) => (n == null ? '' : `${(n / 1024).toFixed(1)}KB`)

/** 一轮的轨迹文本。 */
export function renderTurnTrace(analysis, turn) {
  const calls = analysis.calls.filter((c) => c.turn === turn)
  const lines = []
  const errs = calls.filter((c) => !c.ok).length
  if (!calls.length) lines.push('  （本轮没有工具调用）')
  for (const c of calls) {
    lines.push(`  ${String(c.n).padStart(3)}. ${c.name} ${condensedArgs(c.name, c.args)}`.padEnd(96) +
      ` ${c.ok ? 'ok ' : 'ERR'} ${String(c.ms ?? '-').padStart(6)}ms ${kb(c.bytes)}`)
    if (!c.ok) {
      const e = String(c.errorText ?? '').replace(/\s+/g, ' ').trim()
      lines.push(`      ↳ ${e.slice(0, 420)}${e.length > 420 ? ' …' : ''}`)
    }
  }
  const byName = Object.entries(analysis.byName).map(([k, v]) => `${k}×${v.total}`).join(' ')
  return [
    `── 第 ${turn} 轮：工具调用 ${calls.length} 次（本轮错误 ${errs}）｜累计 ${analysis.toolCallsTotal} 次：${byName}`,
    ...lines,
  ].join('\n')
}

/** 整次运行的 Markdown 报告。 */
export function renderReport(run, analysis, checks) {
  const s = summarizeChecks(checks)
  const out = []
  const outcomes = []
  for (const c of analysis.calls) {
    if (c.name === 'crystal_menu' && c.args?.action === 'select' && ['solve_xt', 'solve_xs', 'refine_n'].includes(c.args?.option)) {
      const r = c.payload?.result ?? {}
      outcomes.push(`- 第 ${c.turn} 轮 ${c.args.option}: ${c.ok ? 'ok' : 'ERR'} success=${r.success} R1=${r.metrics?.r1 ?? '-'} wR2=${r.metrics?.wR2 ?? '-'} atoms=${r.atomCount ?? '-'} sg=${r.spaceGroupHM ?? r.spaceGroup ?? '-'}${c.errorText ? ` — ${String(c.errorText).slice(0, 160)}` : ''}`)
    }
  }
  out.push(`# 测试报告 · ${run.id}`, '')
  out.push(`- 场景：\`${run.scenario.id}\` ${run.scenario.title}`)
  out.push(`- harness：${run.harness.displayName}｜模型：${run.model ?? '(harness 默认)'}｜技能作用域：${run.options.skillsScope}｜MCP 作用域：${run.options.mcpScope}`)
  out.push(`- 对话文件夹：\`${run.workspace}\``)
  out.push(`- 轮次：${analysis.turns}｜工具调用：${analysis.toolCallsTotal}（MCP ${analysis.crystalToolCalls}）｜错误：${analysis.errors.length}`)
  out.push(`- 判定：**PASS ${s.pass} / FAIL ${s.fail}**（WARN ${s.warn}，WAIT ${s.pending}，N/A ${s.na}）`)
  if (run.verdict) out.push(`- 人工结论：${run.verdict}${run.notes ? ` — ${run.notes}` : ''}`)
  out.push('', '## 不变量检查', '', '| 状态 | ID | 检查项 | 说明 |', '|---|---|---|---|')
  for (const c of checks) out.push(`| ${SYM[c.status] ?? c.status} | ${c.id} | ${c.title} | ${String(c.detail ?? '').replaceAll('|', '\\|')} |`)
  out.push('', '## 求解/精修调用', '', ...(outcomes.length ? outcomes : ['- （无）']))
  out.push('', '## 向用户提过的问题（引导式提问）', '')
  if (!analysis.questions.length) out.push('- （没有向用户提问）')
  for (const q of analysis.questions) out.push(`- 第 ${q.turn} 轮：${q.text.replace(/\s+/g, ' ').trim().slice(0, 400)}`)
  out.push('', '## 工具错误', '')
  if (!analysis.errors.length) out.push('- （无）')
  for (const e of analysis.errors.slice(0, 20)) out.push(`- #${e.n} 第 ${e.turn} 轮 \`${e.name}\` ${condensedArgs(e.name, e.args, 90)} → ${String(e.errorText).replace(/\s+/g, ' ').slice(0, 300)}`)
  if (analysis.errors.length > 20) out.push(`- …另有 ${analysis.errors.length - 20} 次`)
  out.push('', '## 对话提纲', '')
  for (const m of run.conversation ?? []) {
    out.push(`**用户（第 ${m.turn} 轮）**：${m.user.replace(/\s+/g, ' ').slice(0, 500)}`, '')
    out.push(`**助手**：${String(m.reply ?? '').replace(/\s+/g, ' ').slice(0, 700)}`, '')
  }
  return out.join('\n') + '\n'
}
