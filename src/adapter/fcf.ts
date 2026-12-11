/**
 * adapter/fcf.ts —— SHELXL `.fcf`（ACTA/LIST 生成的反射文件）解析。
 *
 * SHELXL 用 `ACTA` 指令生成 `.fcf`（结构因子文件），含权威的 F(000) 与逐反射
 * Fc²/Fo²/σ。这是「复用 SHELXL 结果、避免 TS 从零重算 F_calc」的关键——
 * SHELXL 精修内部已算好 F_calc（R1 即来自它），无需插件用 TS 复刻其引擎。
 *
 * 头部格式：
 *   _exptl_crystal_F_000   5174.40      ← 晶胞总电子（框架，不含未建溶剂）
 *   _shelx_F_calc_maximum  679.75
 * loop_ 反射：`h k l Fc² Fo² sigma status(o)`
 */

/** 一条反射（Fc/Fo 取振幅 = sqrt(F²)） */
export interface FcfReflection {
  h: number
  k: number
  l: number
  /** SHELXL 计算结构因子 |Fc|（已含各向异性/占率/异常散射） */
  Fc: number
  /** 观测结构因子 |Fo| */
  Fo: number
  sigma: number
  /** 观测标记：o=观测, 其它(如')=弱/未用 */
  observed: boolean
}

export interface FcfData {
  /** 晶胞总电子（SHELXL 权威 F(000)，= 框架原子，不含未建溶剂） */
  f000?: number
  /** 最大 Fc */
  fCalcMax?: number
  reflections: FcfReflection[]
}

/** 解析 .fcf 文本 → 权威 F(000) + 反射表 */
export function parseFcf(text: string): FcfData {
  const f000 = num(text.match(/_exptl_crystal_F_000\s+([0-9.]+)/i)?.[1])
  const fCalcMax = num(text.match(/_shelx_F_calc_maximum\s+([0-9.]+)/i)?.[1])
  const reflections: FcfReflection[] = []
  let inRefl = false
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (/^_refln_index_h/.test(t)) { inRefl = true; continue }  // 列头开始
    if (!inRefl) continue
    if (/^_/.test(t)) continue  // 跳过其它列头
    const p = t.split(/\s+/)
    // 数据：h k l Fc² Fo² σ [status|phase]。FCF 仅列出精修用反射，默认均为观测反射。
    // 第 7 列可能是 status('o'/其它字母) 或 phase(数字)，不影响观测判定。
    if (p.length >= 6 && p.slice(0, 6).every((x) => !isNaN(Number(x)))) {
      const status7 = p[6]
      reflections.push({
        h: Number(p[0]), k: Number(p[1]), l: Number(p[2]),
        Fc: Math.sqrt(Math.max(0, Number(p[3]))),   // sqrt(Fc²)
        Fo: Math.sqrt(Math.max(0, Number(p[4]))),
        sigma: Number(p[5]),
        observed: status7 === undefined || status7 === 'o' || !isNaN(Number(status7)),
      })
    }
  }
  return { f000, fCalcMax, reflections }
}

function num(s?: string): number | undefined {
  if (s == null) return undefined
  const n = parseFloat(s)
  return Number.isFinite(n) ? n : undefined
}
