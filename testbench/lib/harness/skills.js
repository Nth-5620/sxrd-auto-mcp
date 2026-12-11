/**
 * skills.js —— 把 Agent Skills 源目录（agent-skills/<name>/SKILL.md）装进某个 harness 的技能目录。
 *
 * 始终"整目录替换"而不是软链：技能要能在 git 仓库之外独立生效，且 Windows/WSL 跨文件系统软链不可靠。
 */
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

export async function pathExists(p) {
  try { await stat(p); return true } catch { return false }
}

/** 安装一批技能到 skillsDir；返回写入的技能目录绝对路径。 */
export async function installSkills(skills, skillsDir) {
  const written = []
  await mkdir(skillsDir, { recursive: true })
  for (const s of skills) {
    const dst = join(skillsDir, s.name)
    await rm(dst, { recursive: true, force: true })
    await cp(s.srcDir, dst, { recursive: true })
    written.push(dst)
  }
  return written
}

/** 某目录下已安装的技能名（doctor 用）。 */
export async function installedSkillNames(skillsDir) {
  if (!(await pathExists(skillsDir))) return []
  const out = []
  for (const e of await readdir(skillsDir, { withFileTypes: true })) {
    if (e.isDirectory() && (await pathExists(join(skillsDir, e.name, 'SKILL.md')))) out.push(e.name)
  }
  return out
}
