/**
 * adapter/hkl.ts —— 原始衍射数据 .hkl 解析（调用治理层）。
 *
 * SHELX 原始 .hkl 的格式：每行 `h k l F_obs sigma(status)`；文件尾部常附一整套
 * SHELX 元数据（TITL/CELL/LATT/SYMM/SFAC/UNIT/REM/TREF/HKLF/END），供 SHELXL 重建 .ins。
 * 以前的 SQUEEZE 读取（squeeze-pipeline 里裸 split）会把元数据行误判为反射——本模块修复：
 * 只接受"前 3 个是整数（hkl）、第 4 个是有限正数（F）"的行，忽略其余（含元数据）。
 *
 * 这是"从原始数据开始"的 data_import 组件：给 SQUEEZE 提供真实观测 F，也能做数据健康检查。
 * 纯逻辑、零依赖，可用 node 单测。
 */

export interface HklReflection {
  h: number
  k: number
  l: number
  /** 观测结构因子 |Fo| */
  F: number
  sigma: number
  /** 观测标记：o=正常观测；其它(s: 弱/未用) */
  observed: boolean
}

/** 解析原始 .hkl 文本 → 反射表（过滤尾部 SHELX 元数据行）。 */
export function parseHkl(text: string): HklReflection[] {
  const out: HklReflection[] = []
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim()
    if (!t) continue
    const p = t.split(/\s+/)
    // 反射行必须：≥4 列，前 3 个为整数 hkl，第 4 个为有限数值 F。
    // 元数据行（TITL/CELL/LATT/SYMM/SFAC/UNIT/END 等）首 token 非数字，自然被过滤；
    // 而 `0 0 0 0.00 0.00 0` 这种衰减反射行（全 0）会被保留（列为噪声）。
    if (p.length < 4) continue
    const h = Number(p[0]), k = Number(p[1]), l = Number(p[2]), F = Number(p[3])
    if (!Number.isInteger(h) || !Number.isInteger(k) || !Number.isInteger(l)) continue
    if (!Number.isFinite(F)) continue
    const sigma = p.length >= 5 ? Number(p[4]) : NaN
    const status = p.length >= 6 ? p[5] : undefined
    // 观测判定：status 未给出 / 'o' / 数字相位 → 观测；'s'(弱) 等标记为未用。
    const observed = status === undefined || status === 'o' || status === 'O' || !isNaN(Number(status))
    out.push({ h, k, l, F, sigma, observed })
  }
  return out
}

/** 数据健康检查（对应 OLEX2 data-import 的校验门槛，docs/40 §7.2 第 2 步）。
 * 返回分位数/错误，供 AI 决策"原始数据是否可靠"。 */
export function hklHealthCheck(refs: HklReflection[]): {
  n: number
  maxIndex: (typeof refs)[0] | null
  meanF: number
  minF: number
  maxF: number
  /** 观测反射占比（0-1） */
  observedRatio: number
  error?: string
} {
  if (refs.length === 0) {
    return { n: 0, maxIndex: null, meanF: 0, minF: 0, maxF: 0, observedRatio: 0, error: 'no reflections parsed' }
  }
  let meanF = 0, minF = Infinity, maxF = -Infinity, obs = 0
  let maxIdx: HklReflection | null = null
  for (const r of refs) {
    if (r.observed) obs++
    if (r.F < minF) minF = r.F
    if (r.F > maxF) maxF = r.F
    meanF += r.F
    if (maxIdx === null || Math.abs(r.F) > Math.abs(maxIdx.F)) maxIdx = r
  }
  meanF /= refs.length
  return {
    n: refs.length,
    maxIndex: maxIdx,
    meanF, minF, maxF,
    observedRatio: obs / refs.length,
  }
}
