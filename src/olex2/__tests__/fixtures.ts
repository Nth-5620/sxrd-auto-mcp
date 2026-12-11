/**
 * fixtures.ts —— 真实衍射数据夹具的可选加载。
 *
 * 背景：仓库里曾内置真实样品的 .hkl/.ins/.res/.lst 作为测试夹具（约 2.3 MB）。这些数据
 * 不应随源码公开，因此移到仓库外（`fixtures-private/`，已 gitignore）。
 *
 * 纪律：
 *   - 夹具存在 → 正常跑（覆盖真实数据的回归）
 *   - 夹具缺失 → **跳过**，不是失败。全新 clone 的人没有这些文件是常态，
 *     `npm test` 必须仍然全绿。
 *
 * 需要恢复真实数据回归时：把文件放回 `fixtures-private/<原相对路径>`（见仓库根 README 或
 * `fixtures-private/README.md`）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根（本文件在 src/olex2/__tests__/ 下）。 */
export const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** 私有夹具根（仓库外内容，gitignore）。 */
export const PRIVATE_FIXTURES = join(PKG_ROOT, 'fixtures-private')

/**
 * 解析一个夹具路径。`rel` 是它在旧仓库里的相对路径（如 `shelx-test/e2e/sample_pmmm.res`）。
 * 返回绝对路径，或 null（缺失）。
 */
export function fixture(rel: string): string | null {
  const p = join(PRIVATE_FIXTURES, rel)
  return existsSync(p) ? p : null
}

/** 同 fixture，但缺失时抛出可读错误（用于"这条断言没有夹具就没有意义"的场合）。 */
export function requireFixture(rel: string): string {
  const p = fixture(rel)
  if (!p) {
    throw new Error(
      `missing fixture: ${rel}\n` +
      `这些是真实样品的衍射数据，不随源码公开。要跑这条测试，请把文件放到：\n  ${join(PRIVATE_FIXTURES, rel)}`
    )
  }
  return p
}

/** 读夹具文本；缺失返回 null。 */
export function readFixture(rel: string): string | null {
  const p = fixture(rel)
  return p ? readFileSync(p, 'utf-8') : null
}

/** 该夹具是否可用（供 test 里 `t.skip()` 判断）。 */
export const hasFixture = (rel: string): boolean => fixture(rel) !== null
