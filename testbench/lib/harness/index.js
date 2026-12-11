/**
 * harness/index.js —— harness 适配器注册表。
 *
 * 适配器 = 把"某个 harness 的差异"关在一个文件里，对上层只暴露统一契约：
 *
 *   id, displayName
 *   detect(env)                                      → { installed, version?, detail?, installHint? }   环境自检
 *   authRequirements(secrets)                        → { ok, missing: string[], hint? }（可选）         模型凭据是否齐备
 *   writeProjectConfig(workspace, { mcp, skills })   → { files: string[], watches: Watch[] }              对话文件夹内的项目级配置
 *   registerGlobalMcp(mcp)                           → { files, watches }（可选）                          用户级 MCP 注册
 *   installGlobalSkills(skills)                      → string[]（可选）                                   用户级 skills
 *   globalWatches(mcpName)                           → { files, watches }（可选）                          既有的全局配置监视点
 *   runTurn({ workspace, prompt, sessionId, env, model, mcpName, yolo, timeoutMs, rawFile })
 *                                                    → { sessionId, events, timedOut?, exitCode?, stderrTail? }
 *
 * Watch = { file, path?: string[] }：整文件或其 JSON 子树（fsx.hashWatch）。
 * skills = [{ name, srcDir }]（agent-skills/ 下的技能目录）。
 * events 为 lib/events.js 的规范事件（不含 seq/turn，由 run.js 统一补）。
 *
 * 权限纪律：yolo=false（默认）时只放行"MCP 工具 + 只读工具"——这是需求"LLM 只是调用 MCP 做输入输出"
 * 的强制版本；被拒绝的写入仍会出现在转录里（X1 检查项据此统计"绕过 MCP 手写文件"的意图）。
 */
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ADAPTERS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'adapters')
const cache = new Map()

export async function listHarnesses() {
  const ids = []
  for (const e of await readdir(ADAPTERS_DIR, { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith('.js')) ids.push(e.name.slice(0, -3))
  }
  return ids.sort()
}

export async function getHarness(id) {
  if (!id) throw new Error(`harness id required (available: ${(await listHarnesses()).join(', ')})`)
  if (!cache.has(id)) {
    const file = join(ADAPTERS_DIR, `${id}.js`)
    let mod
    try { mod = await import(pathToFileURL(file).href) } catch (e) {
      throw new Error(`harness "${id}" 加载失败：${e.message}${existsSync(file) ? '' : `（${file} 不存在；available: ${(await listHarnesses()).join(', ')}）`}`)
    }
    const h = mod.default
    if (h.id !== id) throw new Error(`harness adapter ${file}: "id" (${h.id}) must match file name (${id})`)
    cache.set(id, h)
  }
  return cache.get(id)
}
