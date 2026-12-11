import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  crystalLayout, ensureLayout, loadConfig, saveConfig,
  regenerateReadme, renderReadmeAutoZone, collectWorkspaceState,
  importOriginData, archiveProducts, appendSessionLog,
  README_AUTO_BEGIN, README_AUTO_END,
} from '../workspace.ts'
import { saveIndex } from '../olex2/projectStore.ts'
import { findOrCreateProject, findOrCreateTask, createEmptyIndex } from '../olex2/project.ts'

async function tmpRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'ws-'))
}

test('ensureLayout：origindata/cache/output/backup/logs/projects 全部就位', async () => {
  const ws = await tmpRoot()
  const l = await ensureLayout(ws)
  for (const d of [l.root, l.origindata, l.cache, l.output, l.backup, l.logs, l.projects]) {
    assert.ok(existsSync(d), `${d} 应存在`)
  }
})

test('config：save→load 往返 + 合并 patch + updatedAt', async () => {
  const ws = await tmpRoot()
  await saveConfig(ws, { shelxDir: 'D:/OLEX2/olex2' })
  await saveConfig(ws, { name: 'HNO3_auto' })
  const cfg = await loadConfig(ws)
  assert.equal(cfg.shelxDir, 'D:/OLEX2/olex2')
  assert.equal(cfg.name, 'HNO3_auto')
  assert.ok(cfg.updatedAt)
  // 缺文件 → 空配置（含 version）
  const empty = await loadConfig(await tmpRoot())
  assert.ok(empty.version)
  assert.equal(empty.shelxDir, undefined)
})

test('README 双区：首生成带脚手架；自由区内容跨刷新保留', async () => {
  const ws = await tmpRoot()
  const state1 = await collectWorkspaceState(ws, { dataDir: ws, name: 'x', binaries: [{ program: 'shelxt', status: 'ok' }] })
  await regenerateReadme(ws, state1)
  let text = await readFile(crystalLayout(ws).readme, 'utf-8')
  assert.ok(text.includes(README_AUTO_BEGIN) && text.includes(README_AUTO_END))
  assert.ok(text.includes('自由区'), '首生成应带自由区脚手架')
  assert.ok(text.includes('origindata'), '拓扑应描述 origindata')

  // LLM 在自由区追加内容
  await writeFile(crystalLayout(ws).readme, text + '\n## 我的经验\n- Q 峰别急着当 O\n', 'utf-8')

  // 刷新自动区（新状态：进度变化）
  const idx = createEmptyIndex()
  const p = findOrCreateProject(idx, 'HNO3_auto')
  findOrCreateTask(idx, p.project.id, 'try1', { dataDir: ws })
  await saveIndex(ws, idx)
  const state2 = await collectWorkspaceState(ws, { dataDir: ws, name: 'x', binaries: [] })
  await regenerateReadme(ws, state2)
  text = await readFile(crystalLayout(ws).readme, 'utf-8')
  assert.ok(text.includes('## 我的经验\n- Q 峰别急着当 O'), '自由区应原样保留')
  assert.ok(text.includes('HNO3_auto'), '自动区应反映新进度')
  assert.ok(text.indexOf(README_AUTO_BEGIN) < text.indexOf('try1'), '进度应在自动区内')
  assert.equal((text.match(new RegExp(README_AUTO_BEGIN.replace(/[()]/g, '\\$&'), 'g')) ?? []).length, 1, '自动区标记应只有一对')
  // 多次刷新不累积标题（回归：曾每次刷新重复一份 header）
  await regenerateReadme(ws, state2)
  await regenerateReadme(ws, state2)
  text = await readFile(crystalLayout(ws).readme, 'utf-8')
  assert.equal((text.match(/^# crystal-mcp 项目工作区/gm) ?? []).length, 1, '标题应只出现一次')
})

test('renderReadmeAutoZone：空项目给引导；状态缺失给 placeholder', () => {
  const z = renderReadmeAutoZone({
    workspace: 'W', version: '0.0.0', dataDir: 'D', name: 'n',
    binaries: [{ program: 'shelxt', status: 'missing' }],
    projects: [], updatedAt: 0,
  })
  assert.ok(z.includes('暂无项目'))
  assert.ok(z.includes('shelxt=missing'))
})

test('importOriginData：拷 ins/hkl/res/xld；suggestedName；非数据文件跳过', async () => {
  const ws = await tmpRoot()
  await ensureLayout(ws)
  await writeFile(join(ws, 'HNO3_auto.ins'), 'TITL\n')
  await writeFile(join(ws, 'HNO3_auto.hkl'), '1 2 3 4\n')
  await writeFile(join(ws, 'symmlib.xld'), 'x')
  await writeFile(join(ws, 'notes.txt'), 'skip me')
  const r = await importOriginData(ws)
  assert.deepEqual(r.copied.sort(), ['HNO3_auto.hkl', 'HNO3_auto.ins', 'symmlib.xld'])
  assert.equal(r.suggestedName, 'HNO3_auto')
  const copied = await readdir(r.dir)
  assert.ok(!copied.includes('notes.txt'))
})

test('archiveProducts：backup/output 落位 label-ts 目录；missing 如实报告', async () => {
  const ws = await tmpRoot()
  await ensureLayout(ws)
  const f1 = join(ws, 'x.res')
  await writeFile(f1, 'RES')
  const r1 = await archiveProducts(ws, 'backup', [f1, join(ws, 'nope.lst')], 'after-refine')
  assert.equal(r1.kind, 'backup')
  assert.equal(r1.copied.length, 1)
  assert.equal(r1.missing.length, 1)
  assert.ok(r1.dir.includes('after-refine'))
  const r2 = await archiveProducts(ws, 'output', [f1], 'final')
  assert.ok(r2.dir.includes('final'))
  assert.ok(existsSync(join(r2.dir, 'x.res')))
})

test('appendSessionLog：JSONL 落盘 + 长入参截断', async () => {
  const ws = await tmpRoot()
  await appendSessionLog(ws, 'conn-t', { ts: Date.now(), tool: 'crystal_menu', action: 'select', option: 'prep', ok: true, ms: 3 })
  await appendSessionLog(ws, 'conn-t', { ts: Date.now(), tool: 'crystal_menu', ok: false, ms: 9, error: 'boom', args: 'x'.repeat(4096) })
  const l = crystalLayout(ws)
  const dayDir = (await readdir(l.logs))[0]
  const lines = (await readFile(join(l.logs, dayDir, 'session-conn-t.jsonl'), 'utf-8')).trim().split('\n')
  assert.equal(lines.length, 2)
  const rec = JSON.parse(lines[1])
  assert.equal(rec.ok, false)
  assert.ok((rec.args as string).endsWith('…(truncated)'))
  assert.ok(rec.args.length < 4096)
})

test('collectWorkspaceState：索引进度映射（status/lastResult/hasNotes）', async () => {
  const ws = await tmpRoot()
  const idx = createEmptyIndex()
  const p = findOrCreateProject(idx, 'Cu-BTB')
  const { task: t } = findOrCreateTask(idx, p.project.id, 't1', { dataDir: ws })
  t.status = 'converged'
  t.lastResult = { r1: 0.04, wR2: 0.09, spaceGroupHM: 'I23 (#197)' }
  t.notes = 'done'
  await saveIndex(ws, idx)
  const st = await collectWorkspaceState(ws, { dataDir: ws, name: 'x', binaries: [] })
  assert.equal(st.projects.length, 1)
  assert.equal(st.projects[0].tasks[0].id, 't1')
  assert.equal(st.projects[0].tasks[0].status, 'converged')
  assert.equal(st.projects[0].tasks[0].r1, 0.04)
  assert.equal(st.projects[0].tasks[0].hasNotes, true)
})
