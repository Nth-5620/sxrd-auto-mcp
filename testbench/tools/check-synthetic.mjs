#!/usr/bin/env node
/**
 * check-synthetic.mjs —— 合成数据集的自洽性检查（独立于生成器的实现）。
 *
 * 只读场景目录里的 truth.json 与 .hkl，用**另一套写法**重算每个反射的结构因子：
 *   - 分辨率用三斜晶胞 1/d² 的闭式公式（生成器用的是倒易矢量点积）；
 *   - 坐标直接用 truth.json 里四舍五入后的值（也就是检查器实际拿到的值）。
 * 再与文件里的 F² 比较。噪声模型是计数统计 σ(I) = sqrt(P·I + B0)（参数在 truth.json 里），强反射 I/σ ≈ 300。
 *
 * 这个检查能抓住生成器内部的几何/公式错误，但**抓不住与 SHELX 约定不一致的错误**——2026-12-11 的教训：
 * HKLF 4 的第 4、5 列是 F² 和 σ(F²)，生成器和当时这个脚本都按 F 理解，互相"印证"了四五轮，
 * 真值模型在 SHELXL 里精修 R1 仍有 0.165。所以数据自洽 ≠ SHELX 能用：
 * 改完生成器后必须再用真实 SHELXT 解一遍、并把真值模型放进 SHELXL 看是否 R1 ≈ 噪声水平。
 * 这里至少把文件格式按 SHELX 的固定列宽 (3I4,2F8.2,I4) 校验一遍。
 *
 * 用法：node testbench/tools/check-synthetic.mjs [场景目录名，默认 synthetic-p1]
 * 退出码：0 = 自洽；1 = 不自洽。
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const name = process.argv[2] ?? 'synthetic-p1'
const dataDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'scenarios', name, 'data')

// 与生成器同一套公开常数（ITC 9 系数），但各自保存一份——抄错一处会在这里暴露
const SCATTER = {
  H: [0.49300, 10.9106, 0.22291, 26.3389, 0.19020, 3.23930, 0.09150, 1.05080, 0.00230],
  C: [2.31000, 20.8439, 1.02000, 10.2075, 1.58860, 0.56870, 0.86500, 51.6512, 0.21560],
  O: [3.04850, 13.2771, 2.28680, 5.70110, 1.54630, 0.32390, 0.86700, 32.9089, 0.25080],
  Br: [17.1789, 2.17230, 5.23580, 16.5796, 5.63770, 0.26090, 3.98510, 41.4328, 2.95570],
}
const f0 = (el, s) => {
  const [a1, b1, a2, b2, a3, b3, a4, b4, c] = SCATTER[el]
  return a1 * Math.exp(-b1 * s * s) + a2 * Math.exp(-b2 * s * s) + a3 * Math.exp(-b3 * s * s) + a4 * Math.exp(-b4 * s * s) + c
}

const truth = JSON.parse(await readFile(join(dataDir, 'truth.json'), 'utf8'))
const SCALE = truth.hkl?.intensityScale
if (!Number.isFinite(SCALE)) throw new Error('truth.json 缺少 hkl.intensityScale（文件里的 F² 相对电子单位的缩放）')
const lines = (await readFile(join(dataDir, process.argv[3] ?? 'SYNTH_A.hkl'), 'utf8')).split(/\r?\n/).filter((l) => l.trim())

// 晶胞体积（行列式展开，闭式）与 1/d²（三斜公式）
const { a, b, c, alpha, beta, gamma } = truth.cell
const r = (d) => (d * Math.PI) / 180
const ca = Math.cos(r(alpha)), cb = Math.cos(r(beta)), cg = Math.cos(r(gamma))
const V = a * b * c * Math.sqrt(1 - ca * ca - cb * cb - cg * cg + 2 * ca * cb * cg)
const invD2 = (h, k, l) =>
  (h * h * b * b * c * c * (1 - ca * ca) + k * k * a * a * c * c * (1 - cb * cb) + l * l * a * a * b * b * (1 - cg * cg)
    + 2 * h * k * a * b * c * c * (ca * cb - cg) + 2 * k * l * a * a * b * c * (cb * cg - ca) + 2 * h * l * a * b * b * c * (cg * ca - cb)) / (V * V)

let sumNum = 0, sumDen = 0, nNeg = 0, nObs = 0, sMaxSeen = 0, badWidth = 0, maxRel = 0
const relDeltas = []
for (const line of lines) {
  if (line.length !== 32) badWidth++
  const p = line.trim().split(/\s+/) // 固定列宽靠前导空格对齐，不 trim 会多出一个空 token（整列错位）
  if (p.length !== 6) { badWidth++; continue }
  const [h, k, l, I, sI] = [Number(p[0]), Number(p[1]), Number(p[2]), Number(p[3]), Number(p[4])]
  if (p[3].length > 7 || p[4].length > 7) badWidth++
  if (p[5] === '1') nObs++
  if (I < 0) nNeg++
  const s = Math.sqrt(invD2(h, k, l)) / 2 // sinθ/λ = 1/(2d)
  if (s > sMaxSeen) sMaxSeen = s
  let F = 0
  for (const at of truth.atoms) {
    const B = at.el === 'H' ? 5.5 : 3.0
    F += f0(at.el, s) * Math.exp(-B * s * s) * Math.cos(2 * Math.PI * (h * at.x + k * at.y + l * at.z))
  }
  const Ic = SCALE * 4 * F * F // P-1：反演像贡献相同
  const d = Math.abs(I - Ic)
  sumNum += d; sumDen += I
  // 相对误差只统计"信噪比足够"的反射：弱反射的舍入（0.01）与 σ 下限会淹没 1% 的噪声
  if (Ic > 20 * sI) { const rel = d / Ic; relDeltas.push(rel); if (rel > maxRel) maxRel = rel } // 信噪比足够时才看相对误差（弱反射被 σ 地板淹没）
}
relDeltas.sort((x, y) => x - y)
const q = (p) => relDeltas[Math.min(relDeltas.length - 1, Math.floor(p * relDeltas.length))]
const RF2 = sumNum / sumDen
const report = {
  dataset: name, reflections: lines.length, volume: +V.toFixed(2),
  volumeMatchesTruth: Math.abs(V - truth.volume) < 0.05,
  sMaxSeen: +sMaxSeen.toFixed(3), declaredSMax: truth.sMax,
  negativeIntensity: nNeg, observedFraction: +(nObs / lines.length).toFixed(3), badWidthLines: badWidth,
  RF2: +RF2.toFixed(4), relativeErrorMedian: +q(0.5).toFixed(4), relativeErrorP99: +q(0.99).toFixed(4), maxRelativeError: +maxRel.toFixed(4),
  strongReflectionsUsed: relDeltas.length,
  // 负强度是计数噪声的正常产物（最弱的反射），只要求它占比很小
  selfConsistent: RF2 < 0.04 && nNeg < lines.length * 0.05 && badWidth === 0 && relDeltas.length > lines.length * 0.25,
}
console.log(JSON.stringify(report, null, 2))
process.exit(report.selfConsistent ? 0 : 1)
