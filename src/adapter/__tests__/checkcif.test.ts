import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCheckCifHtml, summarizeAlerts, runCheckCif, repairAdvice, isOfflineMode, OFFLINE_MARKER } from '../checkcif.ts'

/** 模拟 IUCr 返回的真实 HTML（从 OLEX2 Cu-BTB 报告结构提取） */
const MOCK_HTML = `<!DOCTYPE html>
<html><head><title>checkCIF/PLATON page 2</title></head>
<body>
<h2>Verification</h2>
<table>
<tr><td class="alert">PLAT041</td><td>Alert level A</td><td>d(A-B) is too long</td></tr>
<tr><td class="alert">PLAT042</td><td>Alert level B</td><td>d(A-B) too short</td></tr>
<tr><td class="alert">PLAT066</td><td>Alert level C</td><td>Absorbance correction</td></tr>
<tr><td class="alert">PLAT190</td><td>Alert level G</td><td>Reported density (D*) is zero</td></tr>
</table>
</body></html>`

test('parseCheckCifHtml：提取 A/B/C/G 四级 PLATON 警报', () => {
  const alerts = parseCheckCifHtml(MOCK_HTML)
  assert.equal(alerts.length, 4)
  assert.equal(alerts[0].level, 'A')
  assert.equal(alerts[0].code, 'PLAT041')
  assert.ok(alerts[0].text.includes('too long'))
  assert.equal(alerts[1].level, 'B')
  assert.equal(alerts[1].code, 'PLAT042')
  assert.equal(alerts[2].level, 'C')
  assert.equal(alerts[3].level, 'G')
})

test('summarizeAlerts：等级计数', () => {
  const alerts = parseCheckCifHtml(MOCK_HTML)
  const s = summarizeAlerts(alerts)
  assert.deepEqual(s, { A: 1, B: 1, C: 1, G: 1, total: 4 })
})

test('runCheckCif：POST multipart 上传 .cif（mock fetch 捕获请求）', async () => {
  let captured: { url: string; init?: RequestInit } | null = null
  const mockFetch = async (url: string, init?: RequestInit) => {
    captured = { url, init }
    return { ok: true, status: 200, text: async () => MOCK_HTML } as unknown as Response
  }
  const r = await runCheckCif('data_foo\n_cell_length_a 10.0\n', { fetch: mockFetch })
  assert.ok(r.ok)
  assert.equal(r.summary.A, 1)
  assert.equal(r.summary.B, 1)
  assert.ok(captured, '应调用 fetch')
  assert.ok(captured!.url.includes('checkcif'), 'URL 应为 IUCr checkcif')
  assert.ok(captured!.init?.method === 'POST', '应为 POST')
  // multipart：body 应为 FormData
  assert.ok(captured!.init?.body instanceof FormData, 'body 应为 FormData')
})

test('runCheckCif：网络失败返回 error（不抛）', async () => {
  const mockFetch = async () => { throw new Error('ECONNREFUSED') }
  const r = await runCheckCif('data_foo\n', { fetch: mockFetch })
  assert.equal(r.ok, false)
  assert.ok(r.error, '应有错误信息')
})

test('runCheckCif：CIF 为空返回可操作错误', async () => {
  const r = await runCheckCif('', {})
  assert.equal(r.ok, false)
  assert.ok(r.error?.includes('CIF content is empty'), '应提示需先 ACTA/refine')
})

test('runCheckCif：HTTP 非 200 返回可操作错误', async () => {
  const mockFetch = async () => ({ ok: false, status: 500, text: async () => '' } as unknown as Response)
  const r = await runCheckCif('data_foo\n', { fetch: mockFetch })
  assert.equal(r.ok, false)
  assert.ok(r.error?.includes('HTTP 500'), '应提示 HTTP 状态')
})

test('repairAdvice：按等级给可操作建议', () => {
  assert.ok(repairAdvice({ code: 'PLAT041', level: 'A', text: 'too long' }).startsWith('[A-MUST FIX]'))
  assert.ok(repairAdvice({ code: 'PLAT042', level: 'B', text: 'x' }).startsWith('[B-STRONGLY RECOMMEND]'))
  assert.ok(repairAdvice({ code: 'PLAT066', level: 'C', text: 'x' }).startsWith('[C-CHECK/EXPLAIN]'))
  assert.ok(repairAdvice({ code: 'PLAT190', level: 'G', text: 'x' }).startsWith('[G-GENERAL ADVICE]'))
})

// ---------- 离线保护（CRYSTAL_OFFLINE）：未发表结构不得被无人值守的 agent 发往外网 ----------

async function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const old: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) old[k] = process.env[k]
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  try { await fn() } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}

test('isOfflineMode：环境变量 CRYSTAL_OFFLINE 的取值语义；opts.offline 优先', async () => {
  await withEnv({ CRYSTAL_OFFLINE: undefined }, () => { assert.equal(isOfflineMode(), false) })
  for (const v of ['1', 'true', 'TRUE', 'yes', 'on']) await withEnv({ CRYSTAL_OFFLINE: v }, async () => assert.equal(isOfflineMode(), true, `CRYSTAL_OFFLINE=${v}`))
  for (const v of ['', '0', 'false', 'no', 'off', ' ']) await withEnv({ CRYSTAL_OFFLINE: v }, async () => assert.equal(isOfflineMode(), false, `CRYSTAL_OFFLINE=${v!}`))
  await withEnv({ CRYSTAL_OFFLINE: '1' }, async () => assert.equal(isOfflineMode({ offline: false }), false, '显式 offline:false 覆盖环境变量'))
})

test('runCheckCif：离线模式下不发生任何网络请求，并说明数据未被上传', async () => {
  let called = 0
  const mockFetch = async () => { called++; return { ok: true, status: 200, text: async () => MOCK_HTML } as unknown as Response }
  const r = await runCheckCif('data_foo\n', { fetch: mockFetch, offline: true })
  assert.equal(called, 0, '离线时 fetch 不得被调用')
  assert.equal(r.ok, false)
  assert.equal(r.summary.total, 0)
  assert.ok(r.error?.includes('NOT uploaded'), '错误必须说明数据没有被上传')
  assert.ok(r.error?.includes(OFFLINE_MARKER), '错误带可识别标记（测试台 O1 检查项）')
})

test('runCheckCif：环境变量 CRYSTAL_OFFLINE=1 等价于 offline:true', async () => {
  let called = 0
  const mockFetch = async () => { called++; return { ok: true, status: 200, text: async () => MOCK_HTML } as unknown as Response }
  await withEnv({ CRYSTAL_OFFLINE: '1' }, async () => {
    const r = await runCheckCif('data_foo\n', { fetch: mockFetch })
    assert.equal(called, 0)
    assert.equal(r.ok, false)
    assert.ok(r.error?.includes(OFFLINE_MARKER))
  })
})
