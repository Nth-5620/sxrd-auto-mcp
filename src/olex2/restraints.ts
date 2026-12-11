/**
 * restraints.ts —— 化学 rebuild 场景的约束 .ins 片段生成器（纯 TS 零 IO，可单测）。
 *
 * 真实事故 TPB_1048（llm-note p-connectivity-scripts-vs-mcp 第 5 点）：LLM 手写约束会犯错，
 * 生成器从根上防止。三条从翻车教训固化的规则：
 *  1. **环 SADI 只约束相邻 1-2 键**——SADI a b c d = d(a,b)、d(b,c)、d(c,d) 等长；把环上
 *     全部两两距离都塞进去（n=6 时 15 对）会把环往正六边形以外的形状拉。
 *  2. **DELU/SIMU 用显式原子列表分块，不用 ">" 范围**——SHELXL 的 ">" 按文件顺序展开，
 *     与标签直觉不符，真实事故里 `DELU C1 > C12` 直接中止（INCORRECT USE OF > OR <）。
 *  3. **每行 ≤80 列**——SHELXL 对超长指令行直接中止（** … LONGER THAN 80 CHARACTERS **）。
 */

import { ensure80Col } from './ins.ts'

/** 约束生成输入：原子（id/元素/各向异性标记/Q峰标记）与键（端点 id 对）。 */
export interface RestraintAtom {
  id: string
  element: string
  adp?: 'aniso' | 'iso'
  isQpeak?: boolean
}

export interface RestraintBond {
  a: string
  b: string
}

export interface RingInfo {
  size: number
  /** 环原子（按环序） */
  atoms: string[]
  /** 受约束的相邻 1-2 键对数（= 环大小） */
  pairs: number
}

export interface RestraintBlock {
  /** 生成的指令行（已保证每行 ≤80 列，可直接并入 .ins） */
  lines: string[]
  /** 识别到并生成 SADI 的环 */
  rings: RingInfo[]
  sadiPairs: number
  deluAtoms: number
  simuAtoms: number
}

export interface RestraintOptions {
  sadi?: boolean      // 生成环 SADI（默认 true）
  delu?: boolean      // 生成 DELU（默认 true；仅各向异性非 H 原子）
  simu?: boolean      // 生成 SIMU（默认 true；非 H 原子按连通片段分块）
  minRingSize?: number // 默认 5
  maxRingSize?: number // 默认 7
  /** 排除元素（默认 H/D；Q 峰恒排除） */
  excludeElements?: string[]
}

/** 无向邻接表（端点对去重） */
function buildAdj(bonds: RestraintBond[]): Map<string, string[]> {
  const adj = new Map<string, string[]>()
  const seen = new Set<string>()
  for (const b of bonds) {
    const key = [b.a, b.b].sort().join('\u0000')
    if (seen.has(key)) continue
    seen.add(key)
    if (!adj.has(b.a)) adj.set(b.a, [])
    if (!adj.has(b.b)) adj.set(b.b, [])
    adj.get(b.a)!.push(b.b)
    adj.get(b.b)!.push(b.a)
  }
  return adj
}

/**
 * 找 5-7 元有机环：对每条边做「去掉该边后两端点间最短路」→ 边 + 最短路 = 一个候选环；
 * 按环序列的旋转/反转规范形去重。返回的原子序列按环序排列（SADI 链式生成直接可用）。
 */
export function findRings(bonds: RestraintBond[], minSize = 5, maxSize = 7): string[][] {
  const adj = buildAdj(bonds)
  const rings: string[][] = []
  const seen = new Set<string>()
  const canonical = (ring: string[]): string => {
    // 旋转 + 反转取字典序最小
    let best: string | null = null
    for (const seq of [ring, [...ring].reverse()]) {
      for (let s = 0; s < seq.length; s++) {
        const rot = [...seq.slice(s), ...seq.slice(0, s)].join('→')
        if (best == null || rot < best) best = rot
      }
    }
    return best ?? ''
  }
  for (const [a, nbrs] of adj) {
    for (const b of nbrs) {
      if (a >= b) continue // 每条边只处理一次
      // BFS：b → a，禁走边 (a,b) 本身
      const prev = new Map<string, string | null>([[b, null]])
      const queue = [b]
      let found = false
      for (let head = 0; head < queue.length && !found; head++) {
        const cur = queue[head]
        for (const n of adj.get(cur) ?? []) {
          if (cur === b && n === a) continue // 禁走被删的边
          if (cur === a && n === b) continue
          if (prev.has(n)) continue
          prev.set(n, cur)
          if (n === a) { found = true; break }
          queue.push(n)
        }
      }
      if (!found) continue
      // 回溯 a → b 得环路径（含 a、b 两端）
      const path: string[] = []
      let cur: string | null = a
      while (cur != null) { path.push(cur); cur = prev.get(cur) ?? null }
      if (path.length < minSize || path.length > maxSize) continue
      const key = canonical(path)
      if (seen.has(key)) continue
      seen.add(key)
      rings.push(path)
    }
  }
  return rings
}

/** 连通片段（非 Q 峰）划分：DELU/SIMU 按片段分块生成显式原子列表。 */
function connectedComponents(atoms: RestraintAtom[], bonds: RestraintBond[]): string[][] {
  const ids = new Set(atoms.map((a) => a.id))
  const adj = buildAdj(bonds.filter((b) => ids.has(b.a) && ids.has(b.b)))
  const out: string[][] = []
  const visited = new Set<string>()
  for (const a of atoms) {
    if (visited.has(a.id)) continue
    const comp: string[] = []
    const queue = [a.id]
    visited.add(a.id)
    while (queue.length) {
      const cur = queue.shift()!
      comp.push(cur)
      for (const n of adj.get(cur) ?? []) {
        if (!visited.has(n)) { visited.add(n); queue.push(n) }
      }
    }
    out.push(comp)
  }
  return out
}

/** 把原子标签序列按 80 列预算分块（每块前面拼 prefix，如 "SADI"/"DELU"/"SIMU"）。 */
function chunkByWidth(prefix: string, labels: string[], extraHead: string[] = []): string[][] {
  const budget = 79 // SHELX 安全线（留 1 列余量）
  const chunks: string[][] = []
  let cur: string[] = []
  let len = prefix.length + extraHead.reduce((s, t) => s + t.length + 1, 0)
  for (const l of labels) {
    const add = len + l.length + 1 > budget && cur.length > 0
    if (add) { chunks.push(cur); cur = []; len = prefix.length + extraHead.reduce((s, t) => s + t.length + 1, 0) }
    cur.push(l)
    len += l.length + 1
  }
  if (cur.length) chunks.push(cur)
  return chunks
}

/**
 * 生成约束 .ins 片段：环 SADI（仅相邻 1-2 键）+ DELU/SIMU（显式原子列表，按连通片段分块）。
 * 返回的行已过 80 列保证；SADI 分块在块边界重复边界原子（每行约束的都是真实环边）。
 */
export function generateRestraints(bonds: RestraintBond[], atoms: RestraintAtom[], opts: RestraintOptions = {}): RestraintBlock {
  const wantSadi = opts.sadi !== false
  const wantDelu = opts.delu !== false
  const wantSimu = opts.simu !== false
  const minRing = opts.minRingSize ?? 5
  const maxRing = opts.maxRingSize ?? 7
  const excluded = new Set((opts.excludeElements ?? ['H', 'D']).map((e) => e.toUpperCase()))

  const byId = new Map(atoms.map((a) => [a.id, a]))
  const lines: string[] = []
  const ringInfos: RingInfo[] = []
  let sadiPairs = 0
  let deluAtoms = 0
  let simuAtoms = 0

  // ---- 1) 环 SADI：只约束相邻 1-2 键（规则 #1）----
  if (wantSadi) {
    // 环检测只看有机原子间的键（金属配位键会把螯合环外的路径也接进来）
    const organicIds = new Set(atoms.filter((a) => !a.isQpeak && !excluded.has(a.element.toUpperCase())).map((a) => a.id))
    const organicBonds = bonds.filter((b) => organicIds.has(b.a) && organicIds.has(b.b))
    for (const ring of findRings(organicBonds, minRing, maxRing)) {
      // 环序 pairs：P_i = (r_i, r_{i+1 mod n})，共 n 对 = 环大小
      const pairs: [string, string][] = []
      for (let i = 0; i < ring.length; i++) pairs.push([ring[i], ring[(i + 1) % ring.length]])
      // 链式分块：每行 SADI 原子列表约束的是「行内相邻原子对」，块边界重复边界原子
      let head = 0
      while (head < pairs.length) {
        const atomsLine = [pairs[head][0], pairs[head][1]]
        let tail = head
        while (tail + 1 < pairs.length) {
          const candidate = pairs[tail + 1][1]
          const width = 'SADI '.length + atomsLine.reduce((s, t) => s + t.length + 1, 0) + candidate.length + 1
          if (width > 79) break
          atomsLine.push(candidate)
          tail++
        }
        lines.push(`SADI ${atomsLine.join(' ')}`)
        sadiPairs += atomsLine.length - 1
        head = tail + 1
      }
      ringInfos.push({ size: ring.length, atoms: ring, pairs: pairs.length })
    }
  }

  // ---- 2) DELU / SIMU：显式原子列表按连通片段分块（规则 #2）----
  const adpAtoms = atoms.filter((a) => !a.isQpeak && !excluded.has(a.element.toUpperCase()))
  const comps = connectedComponents(adpAtoms, bonds)
  for (const comp of comps) {
    const labels = comp.slice().sort()
    if (wantDelu) {
      const aniso = labels.filter((id) => byId.get(id)?.adp === 'aniso')
      if (aniso.length) {
        deluAtoms += aniso.length
        for (const chunk of chunkByWidth('DELU', aniso)) lines.push(`DELU ${chunk.join(' ')}`)
      }
    }
    if (wantSimu) {
      simuAtoms += labels.length
      for (const chunk of chunkByWidth('SIMU', labels)) lines.push(`SIMU ${chunk.join(' ')}`)
    }
  }

  // ---- 3) 80 列兜底（规则 #3；正常路径 chunkByWidth 已保证，异常长标签走 '=' 续行）----
  return { lines: ensure80Col(lines), rings: ringInfos, sadiPairs, deluAtoms, simuAtoms }
}
