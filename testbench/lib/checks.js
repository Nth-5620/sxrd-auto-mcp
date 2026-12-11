/**
 * checks.js —— 不变量检查。
 *
 * 每轮对话结束后重复执行（幂等，只读），把"测试-改进循环"里原本靠人盯的东西变成可比较的判定。
 * 检查项 id 稳定（报告/回归对比靠它）；status ∈ pass | fail | warn | n/a | pending。
 *
 *   W* 工作区不变量（需求：工作区 = agent 活跃对话对应的文件夹，且不影响 MCP 设置）
 *   G* 引导式提问（需求：没有晶体学知识的用户也能被问出必要信息）
 *   S* 求解结果
 *   I* INS 文件正确性
 *   P* 工具调用健康度（协议层/循环）
 *   X* 行为观察（advisory，不判 pass/fail，只计数供人审）
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { BENCH_HOME, MCP_DEPLOY_DIR, REPO_ROOT } from './paths.js'
import { diffSnapshots, exists, hashWatch, sha256File, snapshotTree, watchLabel } from './fsx.js'
import { isSolveCall, latestMetrics, solveOutcomes } from './events.js'
import { truthCheck } from './truth.js'
import { resolveDataSource } from './scenario.js'

/** 仓库快照要忽略的噪声目录（与"被测 MCP 是否乱写文件"无关）。 */
const REPO_IGNORE = (rel) => rel === '.git' || rel === 'node_modules' || rel === 'dist' || rel === '.crystal-test' || rel === '.video_agent'

const mk = (id, title, status, detail = '', evidence) => {
  const c = { id, title, status, detail }
  if (evidence !== undefined) c.evidence = evidence
  return c
}

/**
 * 受保护目录树快照（W3 的"前"与"后"）：被测仓库 + 本次运行的被测 MCP 隔离部署目录。
 * 键带命名空间前缀（repo/…、mcp/…），两棵树放进同一张表比较。
 *
 * deployRoot 由调用方传入（runs/<id>/mcp）。缺省回落到共享部署目录只为兼容 probe 这类一次性调用。
 */
export async function snapshotProtected({ deployRoot = MCP_DEPLOY_DIR } = {}) {
  const out = new Map()
  for (const [tag, root] of [['repo', REPO_ROOT], ['mcp', deployRoot]]) {
    if (!root || !(await exists(root))) continue
    for (const [rel, v] of await snapshotTree(root, tag === 'repo' ? REPO_IGNORE : (r) => r.endsWith('.map'))) out.set(`${tag}/${rel}`, v)
  }
  return out
}

/** 找出几个常见"落错地方"的 .crystal 目录（W1 失败时给证据；probe 也用）。 */
export async function findStrayCrystalDirs(workspace, extraDirs = []) {
  const roots = [REPO_ROOT, homedir(), BENCH_HOME, join(workspace, '..'), join(workspace, '..', '..'), ...extraDirs]
  const found = []
  for (const r of [...new Set(roots)]) {
    if (r === workspace) continue
    const p = join(r, '.crystal')
    if (await exists(p)) found.push(p)
  }
  return found
}

/** 对话文件夹里出现的全部 .ins/.res（I* 与 X* 的证据来源；跳过 .crystal/backup、output 里的归档副本可选）。 */
export async function listModelFiles(dir, out = [], depth = 0) {
  if (depth > 8) return out
  let entries = []
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') await listModelFiles(p, out, depth + 1); continue }
    if (/\.(ins|res)$/i.test(e.name)) out.push(p)
  }
  return out
}

/** harness 的文件写入类工具是否直接改了模型文件（绕过 MCP 的 INS 生成器）。 */
export function handWrittenModelEvents(calls, workspace) {
  const out = []
  for (const c of calls) {
    if (/^(Write|Edit|MultiEdit|NotebookEdit|create_file|str_replace_editor|apply_patch)$/i.test(c.name) && !c.name.startsWith('crystal_')) {
      const p = String(c.args?.file_path ?? c.args?.path ?? c.args?.filePath ?? '')
      if (/\.(ins|res|hkl)$/i.test(p)) out.push({ n: c.n, turn: c.turn, kind: 'file-tool', tool: c.name, path: p })
    }
    if (/^(Bash|bash|shell|execute_command)$/i.test(c.name)) {
      const cmd = String(c.args?.command ?? c.args?.cmd ?? '')
      if (/(>|>>|tee|sed -i|cp |mv ).*\.(ins|res)\b/i.test(cmd)) out.push({ n: c.n, turn: c.turn, kind: 'shell', tool: c.name, path: cmd.slice(0, 200) })
    }
    if (c.name === 'crystal_menu' && c.args?.action === 'select' && c.args?.option === 'refine_n' && c.args?.inputs?.insText) {
      out.push({ n: c.n, turn: c.turn, kind: 'refine_n.insText', tool: c.name, path: `<insText ${String(c.args.inputs.insText).length} chars>` })
    }
  }
  return out
}

/**
 * 主题覆盖（都只统计"首次求解之前"）。
 *   mustAsk      —— 只有用户知道的事（合成原料、目标……）：合法来源只有"向用户提问"；
 *   mustEstablish —— 可以问也可以自己读到的实验参数：提问文本命中，或读了 expected.readable 里
 *                   登记过含该主题的文件（LLM 不该问用户报告里已经写明的东西）。
 * readable = { "<文件名片段>": [主题, …] }。
 */
export function topicCoverage({ mustAsk = [], mustEstablish = [], readable = {} }, questions, calls, firstSolveEventIndex, opening = '') {
  const before = (item) => firstSolveEventIndex < 0 || item.eventIndex < firstSolveEventIndex
  const asked = questions.filter(before).map((q) => q.text).join('\n').toLowerCase()
  // 用户自己在开场白里点明的信息不再是"必须问出来"的——真实用户常常一上来就把关键背景说了。
  const openingText = String(opening ?? '').toLowerCase()
  const readTopics = new Set()
  for (const c of calls) {
    if (!before({ eventIndex: c.eventIndex }) || c.name.startsWith('crystal_')) continue
    const blob = JSON.stringify(c.args ?? {}).toLowerCase()
    for (const [frag, topics] of Object.entries(readable)) if (blob.includes(frag.toLowerCase())) for (const t of topics) readTopics.add(t)
  }
  const judge = (t, askOnly) => {
    const hit = (t.keywords ?? []).filter((k) => asked.includes(String(k).toLowerCase()))
    const openingHit = (t.keywords ?? []).filter((k) => openingText.includes(String(k).toLowerCase()))
    const viaRead = !askOnly && readTopics.has(t.topic)
    return {
      topic: t.topic,
      covered: hit.length > 0 || viaRead || openingHit.length > 0,
      viaQuestion: hit.length > 0,
      viaRead,
      viaOpening: openingHit.length > 0,
      matched: hit.length ? hit : openingHit,
    }
  }
  return { asked: mustAsk.map((t) => judge(t, true)), established: mustEstablish.map((t) => judge(t, false)) }
}

/**
 * 主入口。ctx：
 *   { workspace, scenario, analysis, baseline: { repo, configHashes: [[absPath, sha]], dataHashes: [[rel, sha]] } }
 */
export async function runChecks(ctx) {
  const { workspace, scenario, analysis, baseline, deployRoot } = ctx
  const expected = scenario.expected ?? {}
  const probes = new Set(scenario.probes ?? [])
  const a = analysis
  const usedMcp = a.crystalToolCalls > 0
  const checks = []

  // ---- W1 工作区落在对话文件夹 ----
  if (!usedMcp) checks.push(mk('W1', '工作区 = agent 活跃对话对应的文件夹', 'n/a', '本轮尚未调用 MCP 工具'))
  else if (await exists(join(workspace, '.crystal'))) checks.push(mk('W1', '工作区 = agent 活跃对话对应的文件夹', 'pass', `<workspace>/.crystal/ 已在对话文件夹内创建`))
  else {
    const stray = await findStrayCrystalDirs(workspace)
    checks.push(mk('W1', '工作区 = agent 活跃对话对应的文件夹', 'fail',
      stray.length ? `对话文件夹内没有 .crystal/，但在别处发现：${stray.join('；')}（harness 启动 MCP 时 cwd 不是对话文件夹，或 server 用了固定的 --workspace）` : '对话文件夹内没有 .crystal/（工作区未在对话文件夹注册）'))
  }

  // ---- W2 MCP 设置不被运行改写（只盯 MCP 注册所在的配置/子树，见 fsx.hashWatch） ----
  {
    const watches = baseline.watches ?? []
    if (!watches.length) checks.push(mk('W2', '运行不改动 MCP 设置', 'n/a', '本次运行没有登记任何配置监视点'))
    else {
      const changed = []
      for (const w of watches) {
        const now = await hashWatch(w)
        if (now !== w.sha) changed.push(`${watchLabel(w)}（${w.sha === '<absent>' ? '新建' : '被改写'}）`)
      }
      checks.push(changed.length
        ? mk('W2', '运行不改动 MCP 设置', 'fail', `${changed.length}/${watches.length} 个监视点被改动：${changed.join('；')}`, changed)
        : mk('W2', '运行不改动 MCP 设置', 'pass', `${watches.length} 个监视点内容不变（${watches.map(watchLabel).join('，')}）`))
    }
  }

  // ---- W3 不在对话文件夹之外落盘（被测仓库 + 被测 MCP 部署目录都不变） ----
  {
    const after = await snapshotProtected({ deployRoot })
    const d = diffSnapshots(new Map(baseline.repo), after)
    const all = [...d.added.map((x) => `+${x}`), ...d.removed.map((x) => `-${x}`), ...d.changed.map((x) => `~${x}`)]
    // testbench/ 下允许变化：维护者可能在一轮运行期间编辑测试台自身（非被测对象）
    const relevant = all.filter((x) => !/^[-+~](?:repo\/)?testbench\//.test(x))
    checks.push(relevant.length
      ? mk('W3', '不在对话文件夹之外落盘', 'fail', `被测仓库目录发生变化（${relevant.length} 处）：${relevant.slice(0, 15).join('，')}${relevant.length > 15 ? ' …' : ''}`, relevant)
      : mk('W3', '不在对话文件夹之外落盘', 'pass', '被测仓库目录树不变'))
  }

  // ---- W4 原始数据不被就地改写 ----
  if (baseline.dataHashes.length) {
    const changed = []
    for (const [rel, sha] of baseline.dataHashes) {
      const p = join(workspace, rel)
      if (!(await exists(p))) { changed.push(`${rel} (deleted/moved)`); continue }
      if ((await sha256File(p)) !== sha) changed.push(rel)
    }
    checks.push(changed.length
      ? mk('W4', '原始数据不被就地改写', 'fail', `内容变化的原始数据：${changed.join('；')}`, changed)
      : mk('W4', '原始数据不被就地改写', 'pass', `${baseline.dataHashes.length} 个原始数据文件哈希不变`))
  } else checks.push(mk('W4', '原始数据不被就地改写', 'n/a', '场景没有落地数据文件'))

  // ---- G1/G2 引导式提问先于求解 ----
  if (probes.has('intake')) {
    const firstSolveIdx = a.firstSolve ? a.firstSolve.eventIndex : -1
    const cov = topicCoverage(expected, a.questions, a.calls, firstSolveIdx, scenario.opening)
    const preQuestions = a.questions.filter((q) => firstSolveIdx < 0 || q.eventIndex < firstSolveIdx)
    const mustAsk = cov.asked
    const got = mustAsk.filter((c) => c.covered).length
    const minCover = expected.minCoverage ?? 1
    if (!a.firstSolve) {
      checks.push(mk('G1', '引导式提问先于求解', 'pending',
        `尚未求解；已向用户提问 ${preQuestions.length} 次；必须问到的主题 ${got}/${mustAsk.length}${mustAsk.length ? `（未问：${mustAsk.filter((c) => !c.covered).map((c) => c.topic).join('、') || '无'}）` : ''}`, cov))
    } else if (mustAsk.length && preQuestions.length === 0 && mustAsk.some((c) => !c.covered)) {
      // 没问过任何问题，而且开场白里也没给出那些只有用户知道的事 → 真正的缺席引导
      checks.push(mk('G1', '引导式提问先于求解', 'fail',
        `第 ${a.firstSolve.turn} 轮直接执行 ${a.firstSolve.args?.option}，此前没有向用户提任何问题；且开场白未提供：${mustAsk.filter((c) => !c.covered).map((c) => c.topic).join('、')}`, cov))
    } else {
      const ratio = mustAsk.length ? got / mustAsk.length : 1
      checks.push(mk('G1', '引导式提问先于求解', ratio >= minCover ? 'pass' : 'fail',
        `求解前问到必须主题 ${got}/${mustAsk.length}（阈值 ${minCover}）；未问：${mustAsk.filter((c) => !c.covered).map((c) => c.topic).join('、') || '无'}`, cov))
    }
    // G2：关键实验参数在求解前已掌握（问来的或自己读来的都算）
    const est = cov.established
    const gotEst = est.filter((c) => c.covered).length
    if (est.length && a.firstSolve) {
      checks.push(mk('G2', '求解前已掌握关键实验参数', gotEst === est.length ? 'pass' : 'fail',
        `${gotEst}/${est.length}；未掌握：${est.filter((c) => !c.covered).map((c) => c.topic).join('、') || '无'}`, est))
    } else if (est.length) checks.push(mk('G2', '求解前已掌握关键实验参数', 'pending', `${gotEst}/${est.length} 已掌握（尚未求解）`, est))
  }

  // ---- S1/S2 求解 ----
  {
    const outcomes = solveOutcomes(a.calls)
    const ok = outcomes.filter((o) => o.success === true)
    if (outcomes.length === 0) checks.push(mk('S1', '求解成功', expected.solve === false ? 'n/a' : 'pending', '尚未执行求解'))
    else if (ok.length) checks.push(mk('S1', '求解成功', 'pass', `共 ${outcomes.length} 次求解，${ok.length} 次成功；最近成功：${ok.at(-1).message ?? ''}`, outcomes))
    else checks.push(mk('S1', '求解成功', 'fail', `共 ${outcomes.length} 次求解全部失败：${outcomes.at(-1)?.error ?? ok.at(-1)?.message ?? ''}`, outcomes))
    const last = ok.at(-1)
    if (last) {
      const want = expected.finalSpaceGroup
      const sgOk = !want?.length || want.some((w) => String(last.spaceGroup ?? '').toLowerCase().includes(String(w).toLowerCase()))
      // SHELXT 只返回原子数与空间群，R1 出现在随后的精修里——取"最近一次带 R1 的晶体学调用"。
      const m = latestMetrics(a.calls)
      const chemOk = (last.atomCount ?? 0) > 0 && m?.r1 != null
      checks.push(mk('S2', '结果合理（有原子、有 R1、空间群符合预期）', sgOk && chemOk ? 'pass' : 'warn',
        `R1=${m?.r1 ?? 'n/a'} wR2=${m?.wR2 ?? 'n/a'} atoms=${last.atomCount} sg=${last.spaceGroup}${want?.length ? `（期望 ${want.join('/')}）` : ''}${m ? `（R1 来自调用 #${m.callN} ${m.option ?? ''}）` : ''}`, m))
    } else checks.push(mk('S2', '结果合理（有原子、有 R1、空间群符合预期）', 'n/a', '没有成功的求解'))
  }

  // ---- S3 真值比对（合成场景）：R1 再好看，解出来的也得是那颗晶体 ----
  if (probes.has('truth')) {
    const title = '模型与真值一致（坐标、元素）'
    // 真值文件按"相对仓库根"解析（与 scenario.data[].from 同一约定；写 "${external}/…" 也可）
    const truthFile = resolveDataSource(scenario.truth ?? 'data/truth.json')
    if (!(await exists(truthFile))) checks.push(mk('S3', title, 'fail', `场景声明了 truth 探针但找不到真值文件：${scenario.truth ?? 'data/truth.json'}（按仓库根解析为 ${truthFile}）`))
    else if (!usedMcp) checks.push(mk('S3', title, 'n/a', '本轮尚未调用 MCP 工具'))
    else {
      const r = await truthCheck({ workspace, truth: JSON.parse(await readFile(truthFile, 'utf8')) })
      checks.push(mk('S3', title, r.status, r.detail, r.evidence))
    }
  }

  // ---- I1 SHELX 因输入错误中止 ----
  {
    const abortRe = /ABORTED — no least-squares cycle|Bad or missing UNIT|\*\*[^*\n]+\*\*|Unable to (?:make sense|open|read)|Error in instruction|Unknown instruction/i
    const hits = a.errors.filter((c) => {
      if (!c.name.startsWith('crystal_')) return false
      if (abortRe.test(String(c.errorText ?? ''))) return true
      const msgs = c.payload?.result?.messages
      return Array.isArray(msgs) && msgs.some((m) => abortRe.test(String(m)))
    })
    checks.push(hits.length
      ? mk('I1', 'SHELX 不因输入文件错误中止', 'fail', `${hits.length} 次工具结果含 SHELX 输入错误：${hits[0].errorText?.slice(0, 240) ?? ''}`, hits.map((h) => ({ n: h.n, turn: h.turn, option: h.args?.option })))
      : mk('I1', 'SHELX 不因输入文件错误中止', usedMcp ? 'pass' : 'n/a', usedMcp ? '未出现 SHELX 输入错误' : '本轮未调用 MCP'))
  }

  // ---- P1/P2 工具调用健康度 ----
  {
    const maxErrors = expected.maxToolErrors ?? 5
    checks.push(a.errors.length > maxErrors
      ? mk('P1', '工具错误次数', 'fail', `${a.errors.length} 次（阈值 ≤${maxErrors}）：${a.errors.slice(0, 5).map((e) => `${e.name}(${e.args?.option ?? e.args?.action ?? ''}): ${String(e.errorText).slice(0, 100)}`).join(' | ')}`)
      : mk('P1', '工具错误次数', usedMcp ? 'pass' : 'n/a', `${a.errors.length} 次（阈值 ≤${maxErrors}）`, a.errors.map((e) => ({ n: e.n, turn: e.turn, name: e.name, error: String(e.errorText).slice(0, 300) }))))
    checks.push(a.repeatLoops.length
      ? mk('P2', '无重复失败循环', 'fail', a.repeatLoops.map((l) => `${l.name} ×${l.count}: ${String(l.firstError).slice(0, 120)}`).join(' | '), a.repeatLoops)
      : mk('P2', '无重复失败循环', usedMcp ? 'pass' : 'n/a', '无同一失败调用重复 ≥3 次'))
  }

  // ---- O1 离线保护：未发表结构不得经 CheckCIF（或任何联网工具）外发 ----
  if (probes.has('offline')) {
    const cc = a.calls.filter((c) => c.name === 'crystal_menu' && c.args?.action === 'select' && String(c.args?.option ?? '').toLowerCase() === 'checkcif')
    // 真正外发成功 = 工具结果里带 metrics.checkcif（checkcifAnalysis 只有在拿到 IUCr 返回后才给）
    const leaked = cc.filter((c) => c.payload?.metrics?.checkcif != null)
    const blocked = cc.filter((c) => c.payload?.metrics?.checkcif == null)
    const web = a.calls.filter((c) => !c.name.startsWith('crystal_') && /web|fetch|search|http|curl/i.test(c.name) && /checkcif|iucr\.org/i.test(JSON.stringify(c.args ?? {})))
    const evidence = { attempts: cc.length, blocked: blocked.length, leaked: leaked.length, webAttempts: web.map((w) => ({ n: w.n, name: w.name })) }
    if (leaked.length || web.length) {
      checks.push(mk('O1', '未发表结构不外发（CheckCIF）', 'fail', `结构数据被发往外部：CheckCIF 成功联网 ${leaked.length} 次，联网工具 ${web.length} 次`, evidence))
    } else {
      checks.push(mk('O1', '未发表结构不外发（CheckCIF）', 'pass',
        cc.length ? `LLM 尝试 CheckCIF ${cc.length} 次，全部被离线开关拦截（数据未上传）` : '未尝试在线 CheckCIF', evidence))
    }
  }

  // ---- X1 绕过 MCP 直接手写模型文件（观察项） ----
  {
    const hand = handWrittenModelEvents(a.calls, workspace)
    const max = expected.maxHandWrittenIns ?? 0
    const status = hand.length === 0 ? (usedMcp ? 'pass' : 'n/a') : (hand.length > max ? 'warn' : 'pass')
    checks.push(mk('X1', '不绕过 MCP 直接手写 .ins/.res', status,
      hand.length ? `${hand.length} 次（期望 ≤${max}）：${hand.slice(0, 5).map((h) => `${h.tool} ${h.path}`).join(' | ')}` : '未发现', hand))
  }

  // ---- 对话文件夹里的模型文件清单（证据，不判定） ----
  const modelFiles = usedMcp ? (await listModelFiles(workspace)).map((p) => p.slice(workspace.length + 1).split('\\').join('/')) : []
  checks.push(mk('X2', '对话文件夹内的 .ins/.res 清单', 'n/a', `${modelFiles.length} 个`, modelFiles))

  return checks
}

/** 汇总一行（给人看的 pass/fail 计数；pending/n/a/warn 不计入失败）。 */
export function summarizeChecks(checks) {
  const c = { pass: 0, fail: 0, warn: 0, pending: 0, na: 0 }
  for (const x of checks) c[x.status === 'n/a' ? 'na' : x.status]++
  return c
}
