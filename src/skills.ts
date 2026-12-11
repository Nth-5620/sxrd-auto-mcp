/**
 * skills.ts —— 把随包分发的 Agent Skills 安装进 agent harness 的全局技能目录。
 *
 * 为什么需要：MCP 只负责"工具"，但 LLM 需要知道**什么时候、按什么顺序**用这些工具（引导式提问、
 * INS 约束、常见陷阱）。Anthropic Agent Skills 规范（<scope>/skills/<name>/SKILL.md）是各家 harness
 * 共同支持的载体：Claude Code 读 ~/.claude/skills，OpenCode 读 ~/.config/opencode/skills。
 * 于是"MCP 加载 → 技能同时暴露给 LLM"这件事，落地为一次性的安装动作。
 *
 * 分发位置：包根下的 agent-skills/<name>/SKILL.md（随 npm package files 一起发布）。
 * dist/server.js 在 <pkg>/dist/ 下，所以包根 = dist 的上一级；也兼容从仓库根直接运行。
 */
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

/** 包根（含 agent-skills/）；从 dist/ 或 src/ 运行时都取上一级。 */
export function packageRoot(moduleUrl = import.meta.url): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), '..')
}

/** 随包分发的技能目录。 */
export function bundledSkillsDir(root = packageRoot()): string {
  return join(root, 'agent-skills')
}

/** 列出随包技能（只认含 SKILL.md 的子目录）。 */
export async function listBundledSkills(root = packageRoot()): Promise<{ name: string; dir: string }[]> {
  const base = bundledSkillsDir(root)
  let entries: string[] = []
  try { entries = await readdir(base) } catch { return [] }
  const out: { name: string; dir: string }[] = []
  for (const name of entries) {
    const dir = join(base, name)
    try { if ((await stat(dir)).isDirectory() && (await stat(join(dir, 'SKILL.md'))).isFile()) out.push({ name, dir }) } catch { /* 跳过 */ }
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : 1))
}

/** 已知 harness 的全局技能目录（只返回父目录存在的，避免在用户机器上乱建目录树）。 */
export async function detectSkillDirs(home = homedir()): Promise<{ harness: string; dir: string }[]> {
  const candidates = [
    { harness: 'Claude Code', dir: join(home, '.claude', 'skills') },
    { harness: 'OpenCode', dir: join(home, '.config', 'opencode', 'skills') },
    { harness: 'Codex', dir: join(home, '.codex', 'skills') },
  ]
  const out: { harness: string; dir: string }[] = []
  for (const c of candidates) {
    try { if ((await stat(dirname(c.dir))).isDirectory()) out.push(c) } catch { /* 未安装 */ }
  }
  return out
}

/**
 * 安装技能到目标目录。返回逐技能的安装结果。
 * 只覆盖同名技能自己的 SKILL.md（以及同目录下的附属文件），绝不动目标目录里的其它技能。
 */
export async function installSkills(destDirs: string[], root = packageRoot()): Promise<{
  installed: { name: string; to: string[] }[]
  skipped: string[]
}> {
  const skills = await listBundledSkills(root)
  if (!skills.length) throw new Error(`no bundled skills found under ${bundledSkillsDir(root)}（每个技能 = 一个含 SKILL.md 的子目录）`)
  const installed: { name: string; to: string[] }[] = []
  for (const s of skills) {
    const to: string[] = []
    for (const dest of destDirs) {
      const target = join(dest, s.name)
      await mkdir(target, { recursive: true })
      // 技能目录通常只有一个文件；有附加文件时一并复制（保持相对路径）
      const walk = async (rel: string) => {
        const from = rel ? join(s.dir, rel) : s.dir
        for (const e of await readdir(from, { withFileTypes: true })) {
          const r = rel ? `${rel}/${e.name}` : e.name
          if (e.isDirectory()) { await mkdir(join(target, r), { recursive: true }); await walk(r); continue }
          await copyFile(join(s.dir, r), join(target, r))
        }
      }
      await walk('')
      to.push(target)
    }
    installed.push({ name: s.name, to })
  }
  return { installed, skipped: [] }
}
