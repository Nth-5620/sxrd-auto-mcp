import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadOrGenerateCif, checkCifStructure } from '../checkcif.ts'
import type { Kctx } from '../runcore.ts'

const MOCK_HTML = `<html><body><table>
<tr><td>PLAT041</td><td>Alert level A</td><td>too long</td></tr>
</table></body></html>`

test('loadOrGenerateCif：读写已有 .cif（不生成）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cif-'))
  await writeFile(join(dir, 'x.cif'), 'data_x\n_cell_length_a 10.0\n')
  const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'x' }
  const r = await loadOrGenerateCif(ctx)
  assert.ok(r.cif.includes('data_x'), '应读出 .cif 内容')
  assert.equal(r.generated, false, '已有 .cif 不生成')
})

test('loadOrGenerateCif：无 .cif 且无模型产出时返回可操作错误', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'no-model-'))
  const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'x' }
  const r = await loadOrGenerateCif(ctx)
  assert.ok(r.error, '无模型时应返回错误')
  assert.ok(r.error!.includes('No .cif'), '错误应提示需先 ACTA')
})

test('checkCifStructure：mock fetch 校验后返回告警摘要', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mc-'))
  await writeFile(join(dir, 'x.cif'), 'data_x\n_cell_length_a 10.0\n')
  const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'x' }
  const d = { fetch: async () => ({ ok: true, status: 200, text: async () => MOCK_HTML } as unknown as Response) }
  const r = await checkCifStructure(ctx, d)
  assert.ok(r.ok)
  assert.equal(r.summary.A, 1)
  assert.equal(r.summary.total, 1)
})

test('checkCifStructure：网络失败返回 error 不抛', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nf-'))
  await writeFile(join(dir, 'x.cif'), 'data_x\n')
  const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'x' }
  const d = { fetch: async () => { throw new Error('ECONNREFUSED') } }
  const r = await checkCifStructure(ctx, d)
  assert.equal(r.ok, false)
  assert.ok(r.error, '应有错误')
})

test('checkCifStructure：离线模式零副作用——不读/不生成 .cif、不联网', async () => {
  // 目录里没有 .cif、没有可解析模型：若离线开关没在最前面生效，loadOrGenerateCif 会去跑 SHELXL/收集产物
  const dir = await mkdtemp(join(tmpdir(), 'offline-'))
  const ctx: Kctx = { tempDir: dir, dataDir: dir, name: 'x' }
  let called = 0
  const r = await checkCifStructure(ctx, { fetch: async () => { called++; return { ok: true, status: 200, text: async () => MOCK_HTML } as unknown as Response }, offline: true })
  assert.equal(called, 0, '离线时不得联网')
  assert.equal(r.ok, false)
  assert.ok(r.error?.includes('NOT uploaded'), '应说明数据未被上传')
  const leftover = (await import('node:fs/promises')).readdir(dir)
  assert.deepEqual(await leftover, [], '离线时不应在任务目录产生任何文件')
})
