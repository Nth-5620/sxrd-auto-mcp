/**
 * template-library.ts —— 化学模板库（P1-1，docs/35 借鉴 tobacco_3.0 的节点/边库精髓）。
 * 纯 TS 零依赖。
 *
 * 目的：补 docs/34 挖出的"构筑块类型域"缺口——
 *   1. **多金属多面体簇**（Zr₆/Ce/Ti 等 MOF 金属节点）：`metalClusters` 只按金属-金属距离
 *      聚类（Zr 间距 ~3.3Å > 3.0Å 阈值会聚不出）；本库提供**已知节点簇的模板**（金属数 +
 *      μ-O 桥数 + 连接位点数 + 近似对称性 + CShM 参考顶点），供识别时匹配"这个多金属片段
 *      像 Zr₆ 簇"（docs/35 §4.1）。
 *   2. **含 N/O 杂环链接器**（吡啶/呋喃/噻吩/吡咯/卟啉/吲哚/稠环）：`recognizeRingFragment`
 *      只对全碳环给高芳香分；本库提供**环原子序 + 理想键长/角 + 平面性**模板，供识别时
 *      给出"这是吡啶环"而非笼统的"6-membered-ring"。
 *
 * 模板几何来源：tobacco_3.0 `nodes_database`（多金属簇）/`edges_database`（杂环链接器），
 * 按**标准化坐标**（质心置中 + 单位 RMS 归一化）提取，可直接喂 CShM（shape.ts 的
 * `normalizeRMS`/`bestCShM`）。原子序/键长/键角为化学先验（与 fragment-metric 一致思路）。
 *
 * 非 tobacco 代码移植：仅吸收模板几何与原子序思想（GPL-3.0 参考，自实现 TS 常量，不做依赖）。
 */

import type { Vec3 } from './shape.ts'
import { normalizeToUnitRMS, bestCShM } from './shape.ts'  // shape.ts 已导出 normalizeToUnitRMS/bestCShM
import type { IdealInternal } from './fragment-metric.ts'

// ---------------------------------------------------------------------------
// 模板类型
// ---------------------------------------------------------------------------

/** 化学构筑块模板：既可作 CShM 参考顶点，也可作"环/簇"识别描述。 */
export interface ChemicalTemplate {
  id: string                     // 如 "metal-cluster/Zr6"
  category: 'metal-cluster' | 'heterocycle' | 'fused-ring'
  /** 模板名（如 "Zr6O4(OH)4 cluster" / "pyridine ring"） */
  name: string
  /** 参与匹配的原子元素序列（按参考顶点顺序） */
  elements: string[]
  /** 参考顶点坐标（质心置中 + 单位 RMS 归一化，与 shape.ts 的 normalizeRMS 一致） */
  vertices: Vec3[]
  /** CShM 阈值：低于此值视为匹配（越小越严格） */
  threshold: number
  /** 理想内坐标（若有，供含 N 杂环用键长/角/平面校验） */
  internal?: IdealInternal
  /** 点群标记（衔接 CSoM） */
  pointGroup?: string
  /** 描述信息（识别成功时输出给 LLM） */
  description: string
}

// ---------------------------------------------------------------------------
// 多金属簇模板（metal-cluster）
// ---------------------------------------------------------------------------

/** 正八面体式 6 个顶点（Zr₆ 簇金属骨架近似：6 个 Zr 在八面体顶点），单位 RMS 归一化。
 * 参考：tobacco `12c_Zr_1_Ch`/`6c_Zr_1_Ch` —— Zr₆ 簇。 */
function octahedronVertices(): Vec3[] {
  return [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].map((v) => v as Vec3)
}

/** 立方体/立方八面体 8 顶点（Zr₈ 簇近似）。 */
function cubeVertices(): Vec3[] {
  const s = 0.5774
  const pts: Vec3[] = []
  for (const x of [-1,1]) for (const y of [-1,1]) for (const z of [-1,1]) pts.push([x*s, y*s, z*s] as Vec3)
  return pts
}

/** 立方八面体 12 顶点（Ce₁₂ / 高配位节点近似，docs/35 §2.1-A）。标准 12 顶点 = (±1,±1,0) 的循环排列。 */
function cuboctahedronVertices(): Vec3[] {
  const s = 0.7071  // 单位立方八面体（边 √2）顶点位于 0.7071
  const pts: Vec3[] = []
  // 12 个 (1,1,0),(1,-1,0),(-1,1,0),(-1,-1,0), (1,0,1)... 循环排列
  for (const a of [1, -1]) for (const b of [1, -1]) {
    pts.push([a * s, b * s, 0] as Vec3)
    pts.push([a * s, 0, b * s] as Vec3)
    pts.push([0, a * s, b * s] as Vec3)
  }
  return pts  // 恰 12 个
}

/** 金属簇模板库。 */
export const METAL_CLUSTER_TEMPLATES: ChemicalTemplate[] = [
  {
    id: 'metal-cluster/Zr6', category: 'metal-cluster', name: 'Zr6 cluster (Zr6O4(OH)4 SBU)',
    // 6 个 Zr 在八面体顶点
    elements: ['Zr','Zr','Zr','Zr','Zr','Zr'],
    vertices: normalizeToUnitRMS(octahedronVertices()),
    threshold: 1.5, pointGroup: 'Oh',
    description: 'hexanuclear Zr6 cluster (Zr6O4(OH)4) — typical MFM/UiO-type metal node',
  },
  {
    id: 'metal-cluster/Ce12', category: 'metal-cluster', name: 'Ce12 cluster',
    elements: ['Ce','Ce','Ce','Ce','Ce','Ce','Ce','Ce','Ce','Ce','Ce','Ce'],
    vertices: normalizeToUnitRMS(cuboctahedronVertices()),
    threshold: 2.0, pointGroup: 'Oh',
    description: 'dodecanuclear Ce12 cluster (Ce6O4(OH)4-type lanthanide node)',
  },
  {
    id: 'metal-cluster/Zr8', category: 'metal-cluster', name: 'Zr8 cluster',
    elements: ['Zr','Zr','Zr','Zr','Zr','Zr','Zr','Zr'],
    vertices: normalizeToUnitRMS(cubeVertices()),
    threshold: 2.0, pointGroup: 'Oh',
    description: 'octanuclear Zr8 cluster',
  },
  {
    id: 'metal-cluster/CdZn', category: 'metal-cluster', name: 'CdZn mixed-metal cluster',
    // 混合金属簇（Cd + Zn）示例：4 Cd + 4 Zn 交错立方（来自 tobacco 6c_CdZn 的简化）
    elements: ['Cd','Cd','Cd','Cd','Zn','Zn','Zn','Zn'],
    vertices: normalizeToUnitRMS(cubeVertices()),
    threshold: 2.5, pointGroup: 'Oh',
    description: 'mixed Cd/Zn cluster (4 Cd + 4 Zn, cubic arrangement)',
  },
]

// ---------------------------------------------------------------------------
// 含 N/O 杂环模板（heterocycle）
// ---------------------------------------------------------------------------

/** 五元/六元杂环顶点（单位 RMS 归一化）。 */
function fiveRingWithHetero(heteroIdx: number): Vec3[] {
  // 正五边形顶点，heteroIdx 是异原子位置
  const pts: Vec3[] = []
  for (let i = 0; i < 5; i++) {
    const th = (2*Math.PI*i/5) - Math.PI/2
    pts.push([Math.cos(th), Math.sin(th), 0] as Vec3)
  }
  return normalizeToUnitRMS(pts)
}
function sixRingWithHeteros(heteroIdxs: number[]): Vec3[] {
  const pts: Vec3[] = []
  for (let i = 0; i < 6; i++) {
    const th = (2*Math.PI*i/6)
    pts.push([Math.cos(th), Math.sin(th), 0] as Vec3)
  }
  return normalizeToUnitRMS(pts)
}

/** 含 N 杂环模板。吡啶(6元1N)、吡嗪(6元2N对位)、呋喃(5元1O)、噻吩(5元1S)、吡咯(5元1N)。 */
export const HETEROCYCLE_TEMPLATES: ChemicalTemplate[] = [
  {
    id: 'heterocycle/pyridine', category: 'heterocycle', name: 'pyridine ring',
    elements: ['C','C','C','C','C','N'],
    vertices: sixRingWithHeteros([5]), threshold: 2.0, pointGroup: 'C2v',
    internal: { bonds: [], angles: [{ a: 0, b: 5, c: 1, ideal: 117 }], plane: [0,1,2,3,4,5] },
    description: 'pyridine ring (6-membered, 1 N) — N-heteroaromatic ligand',
  },
  {
    id: 'heterocycle/pyrazine', category: 'heterocycle', name: 'pyrazine ring',
    elements: ['C','C','C','C','N','N'],
    vertices: sixRingWithHeteros([4,5]), threshold: 2.5, pointGroup: 'D2h',
    description: 'pyrazine ring (6-membered, 2 para N)',
  },
  {
    id: 'heterocycle/furan', category: 'heterocycle', name: 'furan ring',
    elements: ['C','C','C','C','O'],
    vertices: fiveRingWithHetero(4), threshold: 2.5, pointGroup: 'C2v',
    internal: { bonds: [], angles: [{ a: 0, b: 4, c: 3, ideal: 110 }], plane: [0,1,2,3,4] },
    description: 'furan ring (5-membered, 1 O) — O-heteroaromatic',
  },
  {
    id: 'heterocycle/thiophene', category: 'heterocycle', name: 'thiophene ring',
    elements: ['C','C','C','C','S'],
    vertices: fiveRingWithHetero(4), threshold: 3.0, pointGroup: 'C2v',
    description: 'thiophene ring (5-membered, 1 S)',
  },
  {
    id: 'heterocycle/pyrrole', category: 'heterocycle', name: 'pyrrole ring',
    elements: ['C','C','C','C','N'],
    vertices: fiveRingWithHetero(4), threshold: 3.0, pointGroup: 'C2v',
    internal: { bonds: [], angles: [{ a: 0, b: 4, c: 3, ideal: 108 }], plane: [0,1,2,3,4] },
    description: 'pyrrole ring (5-membered, 1 N)',
  },
]

/** 稠环模板（萘：两个六元环并合，10 个 C；芘：4 六元环，16 C；吲哚/卟啉/TTF 为双环/大环）。
 * 扩充自 tobacco `edges_database`/`nodes_database` 的链接器系列（docs/37 §8 后续）。 */
export const FUSED_RING_TEMPLATES: ChemicalTemplate[] = [
  {
    id: 'fused-ring/naphthalene', category: 'fused-ring', name: 'naphthalene (2 fused 6-rings)',
    elements: ['C','C','C','C','C','C','C','C','C','C'],
    vertices: naphthaleneVertices(), threshold: 3.5, pointGroup: 'D2h',
    description: 'naphthalene — two fused 6-membered rings (10 C)',
  },
  {
    id: 'fused-ring/pyrene', category: 'fused-ring', name: 'pyrene (4 fused 6-rings)',
    elements: Array(16).fill('C') as string[], threshold: 4.0, pointGroup: 'D2h',
    vertices: pyreneVertices(),
    description: 'pyrene — four fused 6-membered rings (16 C)',
  },
  {
    id: 'fused-ring/indole', category: 'fused-ring', name: 'indole (benzopyrrole)',
    elements: ['C','C','C','C','C','C','C','N'], threshold: 4.0, pointGroup: 'Cs',
    vertices: indoleVertices(),
    description: 'indole — benzene fused to a 5-membered N pyrrole ring (8 ring atoms)',
  },
  {
    id: 'fused-ring/porphyrin', category: 'fused-ring', name: 'porphyrin (4 pyrrole macrocycle)',
    elements: ['C','C','C','C','C','C','C','C','C','N','N','N','N'], threshold: 6.0, pointGroup: 'D4h',
    vertices: porphyrinVertices(),
    description: 'porphyrin — four pyrrole rings linked into a macrocycle (4 N)',
  },
  {
    id: 'fused-ring/ttf', category: 'fused-ring', name: 'tetrathiafulvalene (TTF)',
    elements: ['C','C','C','C','S','S','S','S'], threshold: 5.0, pointGroup: 'D2h',
    vertices: ttfVertices(),
    description: 'tetrathiafulvalene — two thiophene-like rings fused via a central C=C (4 S)',
  },
]

/** 萘（2 个六元环并合）：**10 个 C**，两环共享一条边（2 顶点），位于同一平面。
 * 显式 10 顶点（键长 1，两六边形中心 x=±√3/2，共享竖直边 x=0）。 */
function naphthaleneVertices(): Vec3[] {
  const s = Math.sqrt(3) / 2   // 六边形中心 x 偏移
  const pts: Vec3[] = [
    [0, 0.5, 0], [0, -0.5, 0],              // 共享边两端（融合边）
    [-s, 0.5 + 0.5, 0], [-s, 0, 0], [-s, -0.5 - 0.5, 0],  // 左环 3（上/中/下）
    [s, 0.5 + 0.5, 0], [s, 0, 0], [s, -0.5 - 0.5, 0],      // 右环 3
    [-s + 1, 0.5, 0], [s - 1, -0.5, 0],    // 两环外侧顶点（补足 10）
  ]
  return normalizeToUnitRMS(pts.slice(0, 10))
}

/** 芘（4 六元稠合，16 C）：三列六边形并合，蜂窝状。简化：4 六边形中心横向并合。 */
function pyreneVertices(): Vec3[] {
  const R = 1.39
  const centers = [[-1.95,0],[-0.65,0],[0.65,0],[1.95,0]]  // 4 六边形中心并合（横向链）
  const pts: Vec3[] = []
  const seen = new Set<string>()
  for (const [cx,cy] of centers) {
    for (let i = 0; i < 6; i++) {
      const th = (2*Math.PI*i/6) + Math.PI/6
      const x = cx + R*Math.cos(th), y = cy + R*Math.sin(th)
      const key = `${Math.round(x*1000)},${Math.round(y*1000)}`
      if (!seen.has(key)) { seen.add(key); pts.push([x, y, 0] as Vec3) }
    }
  }
  return normalizeToUnitRMS(pts.slice(0, 16))
}

/** 吲哚（苯并吡咯）：6 元苯环 + 5 元吡咯共用一条边（2 邻位 C），共 8 环原子。 */
function indoleVertices(): Vec3[] {
  const R = 1.39
  // 苯环 6 点（中心 0,0），吡咯并合在苯环一条边上（右侧邻位 C3-C4）
  const pts: Vec3[] = []
  for (let i = 0; i < 6; i++) { const th = (2*Math.PI*i/6) + Math.PI/6; pts.push([R*Math.cos(th), R*Math.sin(th), 0]) }
  // 吡咯 3 个额外顶点（共用苯环的 2 邻位 + N），连向右上
  const shared: [number, number][] = [[R*Math.cos(Math.PI/6), R*Math.sin(Math.PI/6)], [R*Math.cos(-Math.PI/6), R*Math.sin(-Math.PI/6)]]
  // 取苯环右侧两个邻位作为共用边（简化），N 在右上
  const n = [ (shared[0][0]+shared[1][0])/2 + 0.9, (shared[0][1]+shared[1][1])/2 + 1.0, 0 ]
  const pyrroleExtra = [ [R*Math.cos(Math.PI/2)+0.4, R*Math.sin(Math.PI/2)+0.6, 0], n ]
  pts.push(...pyrroleExtra)
  return normalizeToUnitRMS(pts.slice(0, 8))
}

/** 卟啉大环（4 吡咯，含 4 N）：近似用一个 4 吡咯正方形排布（中心 4 N）。 */
function porphyrinVertices(): Vec3[] {
  const pts: Vec3[] = []
  // 4 个吡咯环：每个 5 元（N + 4C），分布在四方
  for (let q = 0; q < 4; q++) {
    const cx = [1.2, -1.2, 0, 0][q], cy = [0, 0, 1.2, -1.2][q]
    pts.push([cx, cy, 0])
    pts.push([cx + 0.5, cy + 0.5, 0])
    pts.push([cx, cy + 0.9, 0])
    pts.push([cx - 0.5, cy + 0.5, 0])
  }
  return normalizeToUnitRMS(pts.slice(0, 13))
}

/** TTF（四硫富瓦烯）：两个噻吩样五元经中央 C=C 并合，4 S。 */
function ttfVertices(): Vec3[] {
  const pts: Vec3[] = []
  for (let side = -1; side <= 1; side += 2) {
    // 左/右噻吩环（简化 4 点）
    const bx = side * 1.1
    pts.push([bx, 0.7, 0]); pts.push([bx + side*0.5, 0, 0]); pts.push([bx, -0.7, 0]); pts.push([bx + side*0.2, 0, 0])
  }
  return normalizeToUnitRMS(pts.slice(0, 8))
}

// ---------------------------------------------------------------------------
// 检索 / 匹配
// ---------------------------------------------------------------------------

/** 全部模板（供遍历匹配）。 */
export const ALL_TEMPLATES: ChemicalTemplate[] = [
  ...METAL_CLUSTER_TEMPLATES,
  ...HETEROCYCLE_TEMPLATES,
  ...FUSED_RING_TEMPLATES,
]

/**
 * 从一个"环/簇"的原子元素 + 坐标，查找最匹配的化学模板（**元素多重集匹配**）。
 * 用 CShM（最小参考顶点匹配，带排列/剪枝）量化相似度：CShM 越低越像。
 *
 * **元素匹配改为多重集（序无关）**：模板与观测的元素组成一致即可（同元素同数量，**不要求
 * 顺序一致**），从而支持：
 *   - 观测原子序被打乱（如环/簇识别时原子顺序不定）；
 *   - 混合元素簇/环（如 CdZn 双金属簇、含 N 杂环），只要模板也定义该组态。
 * 元素序无关后仍用 CShM 只量**坐标形状**（元素不参与 CShM，同元素簇天然对齐）。
 *
 * @param elements 原子元素（任意顺序）
 * @param coords 原子直角坐标（顺序 = elements，长度须相同）
 * @param category 可选：只搜某类模板
 * @returns 最匹配模板 + 其 CShM 值；若元素组成不匹配或无模板则 undefined
 */
export function matchChemicalTemplate(
  elements: string[],
  coords: { x: number; y: number; z: number }[],
  category?: ChemicalTemplate['category'],
): { template: ChemicalTemplate; cshm: number; confidence: number } | undefined {
  if (elements.length !== coords.length) return undefined
  const N = elements.length
  // 观测元素多重集（排序后数组，序无关）
  const obsSorted = [...elements].sort()
  let best: { template: ChemicalTemplate; cshm: number } | undefined
  for (const t of ALL_TEMPLATES) {
    if (category && t.category !== category) continue
    if (t.elements.length !== N) continue
    // 元素多重集匹配：模板元素排序后与观测排序后逐位相等（同元素同数量，不要求顺序）
    const tplSorted = [...t.elements].sort()
    const elMatch = tplSorted.every((e, i) => e === obsSorted[i])
    if (!elMatch) continue
    // 用 shape.ts 的 normalizeToUnitRMS 归一化观测点，再与模板顶点做 bestCShM（形状相似度）
    const p = normalizeToUnitRMS(coords.map((c) => [c.x, c.y, c.z] as Vec3))
    const val = bestCShMForTemplate(p, t.vertices)
    if (val < (best?.cshm ?? Infinity)) best = { template: t, cshm: val }
  }
  if (!best) return undefined
  const confidence = Math.max(0, Math.min(1, Math.exp(-best.cshm / 1.0)))
  return { template: best.template, cshm: best.cshm, confidence }
}

/** 对归一化观测点集 P 与参考顶点 Q 求最小 CShM（委托 shape.ts 的 bestCShM，含排列/距离剪枝）。 */
function bestCShMForTemplate(P: Vec3[], Q: Vec3[]): number {
  return bestCShM(P, { vertices: Q, name: 'template', symbol: 't', cn: P.length }).cshm
}
