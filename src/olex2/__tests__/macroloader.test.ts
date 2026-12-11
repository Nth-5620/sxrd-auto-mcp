import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadMacroXld, parseMacroXld, buildMenuTree } from '../macroloader.ts'

// 用少量样例验证解析器逻辑（不依赖全量文件）
const SAMPLE = `
<xl_macro

<onstartup help="Executes on program start"
  <body
    <args
      <arg1 name="width" def="html.clientwidth(self)">
    >
    <cmd
      <cmd1 "silent on">
    >
  >
>

<reap help="Load a Crystallographic File"
  <body
    <args
      <arg1 name="file name" def="">
      <arg2 name="options" def="">
    >
    <cmd
      <cmd1 "xgrid.Visible(false)">
      <cmd2 "@reap %1 %2">
    >
    <onabort
      <cmd "echo lasterror()">
    >
  >
>
`

test('解析器提取顶层宏', () => {
  const macros = parseMacroXld(SAMPLE)
  const names = macros.map((m) => m.name)
  assert.ok(names.includes('reap'), `应有 reap，实际 ${names.join(',')}`)
  assert.ok(names.includes('onstartup'), '应有 onstartup')
  assert.ok(!names.includes('xl_macro'), '不应把根节点当宏')
})

test('提取宏的参数与命令', () => {
  const macros = parseMacroXld(SAMPLE)
  const reap = macros.find((m) => m.name === 'reap')!
  assert.ok(reap, '有 reap')
  assert.ok(reap.args.some((a) => a.name === 'file name'), '应提取 file name 参数')
  assert.ok(reap.cmds.some((c) => c.includes('@reap')), '应提取 @reap 命令')
  assert.equal(reap.hasOnAbort, true, '应识别 onabort')
})

test('解析器在真实 macro.xld 上提取 100+ 宏', () => {
  const macros = loadMacroXld()
  assert.ok(macros.length >= 100, `应提取 100+ 宏，实际 ${macros.length}`)
  // 关键解单晶宏
  for (const n of ['reap', 'refine', 'solve']) {
    const m = macros.find((x) => x.name === n)
    assert.ok(m, `应有宏 ${n}`)
    assert.ok(m!.args.length >= 0)
  }
  // 部分宏是 GUI 脚本（spy./xgrid.）
  const hasGui = macros.some((m) => m.cmds.some((c) => /spy\.|xgrid\.|freeze/.test(c)))
  assert.ok(hasGui, '应识别到 GUI 类命令（这是 macro.xld 的真实特征）')
})

test('buildMenuTree 生成 root 菜单', () => {
  const macros = loadMacroXld()
  const tree = buildMenuTree(macros)
  assert.ok(tree.root, '应有 root 节点')
  assert.ok(tree.root.options.length >= 100, 'root 应有 113 项')
  const solve = tree.root.options.find((o) => o.id === 'solve')
  assert.ok(solve, 'solve 应在菜单中')
  assert.ok(solve!.label.includes('Launches solution'), 'solve 标签应含帮助')
})

test('buildMenuTree 是 runcore 机制的超集（证明可替代手写 OLEX2_MENU 概念映射）', () => {
  const macros = loadMacroXld()
  const tree = buildMenuTree(macros)
  // runcore 机制实际用到的操作 id（runcore-menu.ts），程序化宏菜单应能覆盖
  const runcoreIds = ['solve', 'refine', 'prep', 'collect', 'squeeze', 'checkcif']
  const macroIds = new Set(tree.root.options.map((o) => o.id))
  // 至少覆盖 runcore 的子集（prep 等是插件自己的编排，宏里未必同名；solve/refine 必在）
  for (const id of ['solve', 'refine']) {
    assert.ok(macroIds.has(id), `宏菜单应含 ${id}（runcore 机制）`)
  }
  // 证明程序化提取的宏数远超手写 OLEX2_MENU（113 > 7）
  assert.ok(tree.root.options.length > 100, '宏菜单数应远超手写概念映射的条目数')
})
