/**
 * scenario.js —— 场景（scenario）与用户画像（persona）的加载与落地。
 *
 * 一次测试运行 = 一个"对话文件夹"（harness 的 cwd，模拟用户的项目目录）+ 一份场景：
 *   场景决定对话文件夹里** initially 有什么**（数据文件、仪器报告……）与用户**第一句话**；
 *   画像决定"扮演用户的人"（通常是维护者本人）**知道什么、怎么回答**。
 *
 * 场景目录 testbench/scenarios/<id>/：
 *   scenario.json   元数据 + 数据清单 + 期望
 *   fixtures/       原样拷进对话文件夹的小文件（仪器报告、笔记……），保持相对路径
 * 大文件（.hkl）不复制进场景目录，直接引用仓库里已有的真实数据（samples/、shelx-test/）。
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { EXTERNAL_DATA_DIR, REPO_ROOT, TESTBENCH_DIR } from './paths.js'
import { copyAny, exists } from './fsx.js'

const SCENARIOS_DIR = join(TESTBENCH_DIR, 'scenarios')
const PERSONAS_DIR = join(TESTBENCH_DIR, 'personas')

/**
 * data[].from 的三种写法：
 *   "${external}/<name>/<rel>"  外部数据根（~/.sxrd-bench/external，sxrd-bench import 导入的真实项目数据）
 *   绝对路径                    同上，适合一次性的本机数据
 *   其余                        相对仓库根（samples/、shelx-test/ 等仓库自带数据）
 * 外部数据根不允许用 .. 逃出目录。
 */
const EXTERNAL_REF = /^\$\{external\}\/?/i
export function resolveDataSource(from) {
  const f = String(from).replace(/\\/g, '/')
  if (EXTERNAL_REF.test(f)) {
    const p = resolve(join(EXTERNAL_DATA_DIR, f.replace(EXTERNAL_REF, '')))
    const root = resolve(EXTERNAL_DATA_DIR)
    if (p !== root && !(p + sep).startsWith(root + sep)) throw new Error(`data source escapes the external data root: ${from}`)
    return p
  }
  return isAbsolute(from) ? from : join(REPO_ROOT, from)
}

/** 列出全部场景 id（含 scenario.json 的子目录）。 */
export async function listScenarios() {
  const out = []
  for (const e of await readdir(SCENARIOS_DIR, { withFileTypes: true })) {
    if (e.isDirectory() && (await exists(join(SCENARIOS_DIR, e.name, 'scenario.json')))) out.push(e.name)
  }
  return out.sort()
}

export async function loadPersona(id) {
  const file = join(PERSONAS_DIR, `${id}.json`)
  if (!(await exists(file))) {
    const have = (await readdir(PERSONAS_DIR)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))
    throw new Error(`persona not found: ${id} (available: ${have.join(', ')})`)
  }
  return JSON.parse(await readFile(file, 'utf8'))
}

/** 加载场景（含画像）。persona 可写成 id（引用 personas/<id>.json）或内联对象。 */
export async function loadScenario(id) {
  const dir = join(SCENARIOS_DIR, id)
  const file = join(dir, 'scenario.json')
  if (!(await exists(file))) throw new Error(`scenario not found: ${id} (available: ${(await listScenarios()).join(', ')})`)
  const s = JSON.parse(await readFile(file, 'utf8'))
  for (const k of ['id', 'title', 'opening', 'persona']) {
    if (s[k] == null || s[k] === '') throw new Error(`scenario ${id}: missing required field "${k}"`)
  }
  if (s.id !== id) throw new Error(`scenario ${id}: "id" field (${s.id}) must match directory name`)
  const persona = typeof s.persona === 'string' ? await loadPersona(s.persona) : s.persona
  return { ...s, dir, persona }
}

/**
 * 把场景落地进对话文件夹：
 *   1) data[]：从仓库拷入真实数据（from 相对仓库根，to 相对对话文件夹，默认同名）；
 *   2) fixtures/：场景自带的小文件（仪器报告、笔记……）整目录拷入，保持相对路径。
 * 返回落地文件清单（相对路径），供 W4"原始数据未被改写"比对。
 */
export async function materializeScenario(scenario, workspace) {
  const placed = []
  for (const d of scenario.data ?? []) {
    const src = resolveDataSource(d.from)
    if (!(await exists(src))) {
      const isExternal = EXTERNAL_REF.test(String(d.from)) || isAbsolute(d.from)
      throw new Error(`scenario ${scenario.id}: data source missing: ${d.from}${isExternal ? '（外部数据未导入？见 sxrd-bench import）' : ''}`)
    }
    if (!(await stat(src)).isFile()) throw new Error(`scenario ${scenario.id}: data source is not a file: ${d.from}`)
    const dst = join(workspace, d.to ?? d.from.split('/').pop())
    await copyAny(src, dst)
    placed.push(d.to ?? d.from.split('/').pop())
  }
  const fixturesDir = join(scenario.dir, 'fixtures')
  if (await exists(fixturesDir)) {
    const walk = async (rel) => {
      for (const e of await readdir(join(fixturesDir, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) { await walk(r); continue }
        await copyAny(join(fixturesDir, r), join(workspace, r))
        placed.push(r)
      }
    }
    await walk('')
  }
  return placed.sort()
}
