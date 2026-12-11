/**
 * solve-real.ts —— 用本包 runcore.solve 从真实原始数据（HNO3_auto.ins/.hkl）驱动 SHELXS 端到端求解。
 *
 * 依赖 bin/shelxs.exe（git-ignored，用户自备）。运行：pnpm solve:real
 * 期望：success=true，atomCount=2（非Q原子；另有 60 个 Q 峰在 qpeakCount），spaceGroup=LATT -2，.res/.lst 生成。
 * 注：solve_xt（SHELXT）存在产物收集缺陷（见 crystal-plugin docs/48 HIGH-1），当前验证走 solve_xs。
 */
import { solve } from '../src/olex2/runcore.ts'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const tempDir = resolve(ROOT, '.crystal-test', 'tmp')
mkdirSync(tempDir, { recursive: true })

const ctx = {
  tempDir,
  dataDir: resolve(ROOT, 'samples'),
  name: 'HNO3_auto',
  shelxDir: resolve(ROOT, 'bin'),
  outDir: tempDir,
}

const res = await solve(ctx as never)
console.log('solve success:', res.success)
console.log('atomCount:', res.atomCount, '| spaceGroup:', res.spaceGroup)
console.log('products:')
for (const p of res.products) console.log('  ', p)
console.log('messages:', res.messages)
if (!res.success) process.exitCode = 1
