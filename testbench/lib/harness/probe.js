/**
 * probe.js —— **不需要模型凭据**的 harness ↔ MCP 连接验证。
 *
 * 回答两个问题（这是"工作区 = agent 活跃对话对应的文件夹"这条契约在 harness 侧的全部内容）：
 *   1) 该 harness 能否按对话文件夹里的项目级配置连上被测 MCP？
 *   2) 它启动 MCP server 时用的 cwd 是不是对话文件夹？（server 启动即在自己认定的
 *      workspace 下建 .crystal/，所以 .crystal/ 落在哪，cwd 就在哪。）
 *
 * 做法与真实运行完全一致：用 startRun 建一个一次性运行（同样的配置写入路径），再调 harness
 * 自己的"列出 MCP/发 init 事件"能力，然后删掉这个一次性运行。
 */
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { exists } from '../fsx.js'
import { startRun } from '../run.js'
import { getHarness, listHarnesses } from './index.js'
import { findStrayCrystalDirs } from '../checks.js'

/** 默认用最轻的"纯分析"场景建一次性运行（只拷数据，不涉及提问）。 */
const PROBE_SCENARIO = 'mof-audit-cu-btb'

export async function probeHarness(harnessId) {
  const harness = await getHarness(harnessId)
  const { state } = await startRun({
    scenarioId: PROBE_SCENARIO, harnessId, label: 'probe',
    options: { harness: harnessId, skillsScope: 'none', mcpScope: 'project' }, noCurrent: true,
  })
  const out = { harness: harness.id, displayName: harness.displayName, workspace: state.workspace, connected: null, status: '(适配器未实现 probeMcp)', cwdOk: false, stray: [], detail: '' }
  try {
    if (harness.probeMcp) {
      // PWD 对齐对话文件夹（OpenCode 以 PWD 判定项目目录，见 run.js harnessEnv 的事故说明）
      const env = { ...process.env, PWD: state.workspace }
      delete env.OLDPWD
      const r = await harness.probeMcp({ workspace: state.workspace, mcpName: state.options.mcpName, env })
      out.connected = r.connected
      out.status = r.status
      out.detail = r.detail ?? ''
      if (r.registeredTools != null) out.registeredTools = r.registeredTools
    }
    out.cwdOk = await exists(join(state.workspace, '.crystal'))
    if (!out.cwdOk) out.stray = await findStrayCrystalDirs(state.workspace)
  } finally {
    await rm(state.runDir, { recursive: true, force: true })
  }
  return out
}

export async function probeAll() {
  const out = []
  for (const id of await listHarnesses()) {
    try { out.push(await probeHarness(id)) } catch (e) { out.push({ harness: id, connected: false, status: `probe failed: ${e.message}`, cwdOk: false, stray: [] }) }
  }
  return out
}
