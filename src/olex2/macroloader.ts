/**
 * macro.xld 解析器 —— 从 OLEX2 官方宏菜单定义文件程序化提取功能。（纯自动，非手写）
 *
 * 为什么这样做（回应「不接受概念映射+手写」）：
 *   OLEX2 的「功能→菜单」定义**不在二进制里**，而在开放的文本文件 macro.xld
 *   （1565 行，114 个宏节点，纯文本 XML 风格）。本模块写一个**面向行的解析器**
 *   把每个宏的真名/帮助/参数/命令提取出来，自动生成菜单树，取代手写的 menu.ts。
 *
 * 结构（已勘察确认）：
 *   <macroName help="...">
 *     <body
 *       <args
 *         <arg1 name="..." def="...">
 *         <arg2 name="..." def="...">
 *       >
 *       <cmd
 *         <cmd1 "command string">
 *         <cmd2 "command string">
 *       >
 *     >
 *   >
 *
 * 注意 .xld 不是严格 XML（属性缺引号、> 紧贴、cmdN 内容带引号），故用面向行解析。
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MenuTree, MenuNode, MenuOption, ParamSpec } from './menu.ts'

/** 从 macro.xld 解析出的一个宏 */
export interface MacroSpec {
  name: string
  help: string
  args: { name: string; def: string }[]
  cmds: string[]
  /** 是否有 onabort（错误处理分支） */
  hasOnAbort: boolean
}

/** 面向行解析 macro.xld（顶层宏节点间的逐块扫描） */
export function parseMacroXld(text: string): MacroSpec[] {
  const lines = text.split(/\r?\n/)
  const macros: MacroSpec[] = []
  // 当前宏的累积状态
  let cur: { name: string; help: string; args: { name: string; def: string }[]; cmds: string[]; hasOnAbort: boolean } | null = null
  let inArgs = false
  let inCmd = false

  const flush = () => {
    if (cur) macros.push(cur)
    cur = null
    inArgs = false
    inCmd = false
  }

  for (const raw of lines) {
    const trimmed = raw.trim()
    const indent = raw.length - raw.trimStart().length
    // 顶层宏起始：无缩进 + <名字 （排除 body/args/cmd/闭合/根）
    const macroMatch = trimmed.match(/^<([A-Za-z0-9_]+)\s*(help\s*=\s*"([^"]*)")?/)
    const isTopMacro =
      indent === 0 && macroMatch && !['xl_macro', 'body', 'args', 'cmd', 'onabort'].includes(macroMatch[1]) && !trimmed.startsWith('</')

    if (isTopMacro) {
      flush()  // 结束上一个宏
      const name = macroMatch[1]
      const help = macroMatch[3] ?? ''
      cur = { name, help, args: [], cmds: [], hasOnAbort: false }
      continue
    }

    if (!cur) continue  // 根 xl_macro 前的头部忽略

    // body 结构标记
    if (trimmed === '<body') continue
    if (trimmed === '<args') { inArgs = true; inCmd = false; continue }
    if (/^<cmd[0-9a-zA-Z]*$/.test(trimmed) || trimmed === '<cmd') { inCmd = true; inArgs = false; continue }
    if (trimmed === '>') { inArgs = false; inCmd = false; continue }
    if (trimmed.startsWith('<onabort')) { cur.hasOnAbort = true; inArgs = false; inCmd = false; continue }
    if (trimmed.startsWith('</')) continue

    // arg 行（inArgs 内）：<argN name=".." def=".."> （name 可含空格如 "file name"）
    const argM = trimmed.match(/^<arg\d+\s+name\s*=\s*"([^"]*)"\s*def\s*=\s*"([^"]*)"/)
    if (argM && inArgs) { cur.args.push({ name: argM[1], def: argM[2].trim() }); continue }
    // 单引号或无引号兜底
    const argMq = trimmed.match(/^<arg\d+\s+name\s*=\s*'([^']*)'\s*def\s*=\s*'([^']*)'/)
    if (argMq && inArgs) { cur.args.push({ name: argMq[1], def: argMq[2].trim() }); continue }

    // cmd 行（inCmd 内）：<cmdN "command"> 或 <cmdN cmd="command"> 或 <cmdN>内容
    const cmdM = trimmed.match(/^<cmd[0-9a-zA-Z]*\s+["']([^"']*)["']/)
    const cmdMAttr = trimmed.match(/^<cmd[0-9a-zA-Z]*\s+cmd\s*=\s*["']([^"']*)["']/)
    if (cmdM && inCmd) { cur.cmds.push(cmdM[1]); continue }
    if (cmdMAttr && inCmd) { cur.cmds.push(cmdMAttr[1]); continue }
    // cmd 无引号包裹（命令文本直接跟在 cmdN 后）——兜底
    const cmdBare = trimmed.match(/^<cmd[0-9a-zA-Z]*\s+(.{2,})/)
    if (cmdBare && inCmd) { cur.cmds.push(cmdBare[1]); continue }
  }
  flush()
  return macros
}

/** 把 args 转成 MenuOption 的 params schema（name→ParamSpec） */
function argsToParams(args: { name: string; def: string }[]): Record<string, ParamSpec> {
  const params: Record<string, ParamSpec> = {}
  for (const a of args) {
    // def 含数字 → number，含 true/false → boolean，否则 string
    let type: ParamSpec['type'] = 'string'
    if (/^-?[0-9.]+$/.test(a.def.trim())) type = 'number'
    else if (/^(true|false)$/i.test(a.def.trim())) type = 'boolean'
    params[a.name] = { type, required: false }
  }
  return params
}

/** 把 MacroSpec[] 转成 MenuTree（每个宏 = root 节点的一个 MenuOption） */
export function buildMenuTree(macros: MacroSpec[]): MenuTree {
  // root 节点把所有宏作为可用选项（MultiWFN 主菜单）
  const rootOptions: MenuOption[] = macros.map((m) => ({
    id: m.name,
    label: m.help ? `${m.name} — ${m.help.slice(0, 80)}` : m.name,
    params: Object.keys(argsToParams(m.args)).length ? argsToParams(m.args) : undefined,
    effect: m.cmds[0] ?? m.name,      // 主命令（首个 cmd），无命令则用宏名
    returns: undefined,
  }))
  return {
    root: { id: 'root', title: 'All OLEX2 macros (extracted from macro.xld)', options: rootOptions },
  }
}

/** 便捷：加载 samples/macro.xld 并解析 */
export function loadMacroXld(path?: string): MacroSpec[] {
  const p = path ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'samples', 'macro.xld')
  return parseMacroXld(readFileSync(p, 'utf-8'))
}
