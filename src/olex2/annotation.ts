/**
 * annotation.ts —— 结构语义化的「建议分档 + AI 标注账本 + 统计面板」（纯 TS 零依赖，可单测）。
 *
 * 回应"全局解析过度概括"（docs/45：Cu-BTB 把真苯环误报成 boat/chair）+ 用户要求：
 *   - **全局层不再枚举/识别片段**（消除 boat/chair 噪声），改由**统计面板**报告——
 *     哪些片段/焦点被采信、被标记疑似、片段间链接原子/独立片段、被采信原子占总原子比例、
 *     重复标记/待确认分支、无序情况。
 *   - **采信/疑似/不采信由 AI 在焦点层分析后决策标记**（decision 可覆盖程序建议 suggested），
 *     并经 `project.ts`/`projectStore.ts` **持久化**到任务目录的 `annotation-ledger.json`。
 *   - **程序先算置信分档作为建议**（suggestStatus），AI 在这些候选上确认/改写（docs/28 §3.5）。
 *
 * 哲学（docs/28 GR3D + docs/34 §2.3）：程序给"建议档位 + 依据"，AI 拍板；诚实暴露不确定性
 * （Q 峰/无序/截断），而非二值武断否定。运行时文本全英文；源码注释中文。
 *
 * 坐标证据（docs/46）：`LedgerEntry.coords` 复用 `focusCoordinateList`（PBC 最近镜像）——
 * AI 标记某片段/焦点时把这组坐标一并存进账本，后续复查无需重算。
 */

// ---------------------------------------------------------------------------
// 状态机（程序建议 + AI 决策）
// ---------------------------------------------------------------------------

/** 结构语义的采信状态。 */
export type Status = 'accepted' | 'probable' | 'suspected' | 'rejected' | 'pending' | 'unknown'

/** 档位排序权重（用于统计面板 Status summary 计数） */
export const STATUS_ORDER: Record<Status, number> = {
  accepted: 0, probable: 1, suspected: 2, pending: 3, rejected: 4, unknown: 5,
}

// ---------------------------------------------------------------------------
// 建议分档（程序先算，AI 再拍板）
// ---------------------------------------------------------------------------

/** 输入 `suggestStatus` 的结构化证据（来自结构解析器的原始信号）。 */
export interface StatusEvidence {
  /** 片段/配位/簇识别置信度 [0,1]（docs/28 §3.5 软匹配置信度） */
  confidence: number
  /** 拓扑连接语义（reliability.connectivity）：ring / pendant / bridging */
  connectivity?: 'ring' | 'pendant' | 'bridging'
  /** 抗噪风险标签（reliability.flags.kind） */
  flags?: string[]
  /** 该片段是否含 Q 峰（未标定原子/残余密度） */
  isQpeak?: boolean
  /** 是否被 maxDepth 截断（可能继续延伸 = 待确认分支） */
  truncated?: boolean
  /** 是否存在无序隐患（split / flip / conformation） */
  disorder?: boolean
  /** 是否键长异常且几何不符（错指认候选） */
  anomaly?: boolean
}

/** 阈值（docs/28 §3.5 软匹配置信度分档） */
export const CONF_ACCEPTED = 0.85
export const CONF_PROBABLE = 0.6
export const CONF_SUSPECTED = 0.4

/**
 * 程序建议档位：把原始证据融合成"建议 + 依据"。**只给建议，AI 最终用 `decision` 拍板**。
 * 分档逻辑（越靠前越采信）：
 *   - Q 峰/未标定原子 → 不采信为真实片段，标 `pending`（待标定）并给依据。
 *   - 键长异常 + 几何不符（anomaly）→ 建议 `rejected`（错指认候选）。
 *   - confidence 高（≥0.85）且无 warn/severe flag → `accepted`。
 *   - confidence 中（0.6-0.85）→ `probable`（似 X，可扭曲）。
 *   - confidence 低（0.4-0.6）或有 incomplete-ligand / conformation-disorder flag → `suspected`。
 *   - confidence <0.4 → `unknown`（未识别，诚实"不认识"）。
 *   - truncated 或有 pending 风险 → 并入 `pending`（待确认分支）。
 */
export function suggestStatus(ev: StatusEvidence): { status: Status; reasons: string[] } {
  const reasons: string[] = []
  const conf = ev.confidence ?? 0

  // 1) Q 峰/未标定 → 待标定
  if (ev.isQpeak) {
    reasons.push('contains unassigned Q-peak(s) — treat as candidate missing atom, not a confirmed site')
    return { status: 'pending', reasons }
  }
  // 2) 键长异常 + 几何不符 → 错指认候选（建议不采信）
  if (ev.anomaly) {
    reasons.push('bond anomaly with geometric mismatch — possible atom misassignment')
    return { status: 'rejected', reasons }
  }
  // 3) 高置信 + 无风险 → accepted
  if (conf >= CONF_ACCEPTED && !hasRiskFlag(ev.flags)) {
    reasons.push(`confidence ${conf.toFixed(2)} >= ${CONF_ACCEPTED}, no risk flag`)
    return { status: 'accepted', reasons }
  }
  // 4) truncated（待确认分支）
  if (ev.truncated) {
    reasons.push('fragment truncated — may continue beyond model boundary')
    return { status: 'pending', reasons }
  }
  // 5) 中置信 → probable
  if (conf >= CONF_PROBABLE) {
    reasons.push(`confidence ${conf.toFixed(2)} in [${CONF_PROBABLE},${CONF_ACCEPTED}) — probable, may be distorted`)
    return { status: 'probable', reasons }
  }
  // 6) 低置信带风险 → suspected
  if (conf >= CONF_SUSPECTED || hasRiskFlag(ev.flags)) {
    reasons.push(`confidence ${conf.toFixed(2)} in [${CONF_SUSPECTED},${CONF_PROBABLE}) or risk flag present — treat as suspected`)
    return { status: 'suspected', reasons }
  }
  // 7) <0.4 → unknown（未识别）
  reasons.push(`confidence ${conf.toFixed(2)} < ${CONF_SUSPECTED} — not recognized`)
  return { status: 'unknown', reasons }
}

function hasRiskFlag(flags?: string[]): boolean {
  if (!flags) return false
  return flags.some((f) => ['incomplete-ligand', 'conformation-disorder', 'severe'].some((k) => f.includes(k)))
}

// ---------------------------------------------------------------------------
// 标注账本（AI 采信/疑似/不采信 + 证据级持久化）
// ---------------------------------------------------------------------------

/** 一条标注：程序建议 + AI 决策（可覆盖）+ 证据（含坐标，docs/46）。 */
export interface AnnotationEntry {
  /** 稳定 id（如 "frag:benzene@C007" / "focus:CU1A" / "linker:C006" / "disorder:CU1A"） */
  id: string
  /** 条目类别 */
  kind: 'fragment' | 'focus' | 'linker' | 'disorder'
  /** 英文短标签（运行时文本英文化）。 */
  label: string
  /** 该标注覆盖的原子 id（来自焦点/延拓片段） */
  atoms: string[]
  /** 焦点原子（若来自焦点层结构Focus/structureExtend） */
  focusedOn?: string
  /** 程序建议档位 */
  suggested: Status
  /** 程序建议依据（英文） */
  suggestedEvidence: string[]
  /** AI 最终拍板档位（与 suggested 可不同） */
  decision: Status
  /** AI 决策依据（可选） */
  decisionEvidence?: string
  /** 建议时的置信度 */
  confidence: number
  /** 链接到其它片段/原子的连接（桥连端 externalBonds） */
  links?: { to: string; externalBonds: number }[]
  /** 坐标证据（PBC 最近镜像，docs/46）——AI 标记时一并持久化，复查无需重算 */
  coords?: { id: string; element: string; frac: { x: number; y: number; z: number }; cart: { x: number; y: number; z: number } }[]
  /** 无序情况（split / flip / conformation） */
  disorder?: { kind: 'split' | 'flip' | 'conformation'; note: string }
  /** 重复标记 / 待确认分支候选（与前缀可共享原子的条目 / 未展开边界） */
  unresolved?: string[]
  ts: number
}

/** 标注账本。`coverage` 在 `finalize` 后由程序重算。 */
export interface AnnotationLedger {
  /** 条目列表（按 ts 升序） */
  entries: AnnotationEntry[]
  /** 被采信（decision==='accepted'）条目原子数 / 当前非 Q 总原子数 */
  coverage: { acceptedAtoms: number; totalAtoms: number; ratio: number }
}

/** 创建空账本。 */
export function createEmptyLedger(): AnnotationLedger {
  return { entries: [], coverage: { acceptedAtoms: 0, totalAtoms: 0, ratio: 0 } }
}

/** 把 AI 决策写入账本（新增或覆盖同 id 条目）。返回新账本。 */
export function upsertEntry(ledger: AnnotationLedger, entry: AnnotationEntry): AnnotationLedger {
  const i = ledger.entries.findIndex((e) => e.id === entry.id)
  if (i >= 0) ledger.entries[i] = entry
  else ledger.entries.push(entry)
  return ledger
}

/** 重算 coverage：被采信（decision accepted）条目覆盖的原子数 / 非 Q 总原子数。
 *  按"条目被采信且原子不重复"统计（同一原子被多个采信条目覆盖只计一次）。 */
export function finalizeCoverage(ledger: AnnotationLedger, totalAtoms: number): AnnotationLedger {
  const acceptedAtoms = new Set<string>()
  for (const e of ledger.entries) {
    if (e.decision !== 'accepted') continue
    for (const a of e.atoms) acceptedAtoms.add(a)
  }
  const ratio = totalAtoms > 0 ? acceptedAtoms.size / totalAtoms : 0
  ledger.coverage = { acceptedAtoms: acceptedAtoms.size, totalAtoms, ratio }
  return ledger
}

/**
 * 重复标记/分支待确认检测：前缀条目之间共享原子（同一原子被多个 fragment/focus 条目标记）
 * → 标注为潜在重复；`unresolved` 里给"待确认"提示。返回带 unresolved 的条目（就地更新）。
 */
export function markUnresolved(ledger: AnnotationLedger): AnnotationLedger {
  const frags = ledger.entries.filter((e) => e.kind === 'fragment' || e.kind === 'focus')
  for (const e of frags) {
    const overlaps = frags.filter((o) => o.id !== e.id && o.atoms.some((a) => e.atoms.includes(a)))
    if (overlaps.length) {
      e.unresolved = overlaps.map((o) => `${o.id} shares atom(s) with ${e.id} — verify distinct vs disordered alternate`)
    }
  }
  return ledger
}

// ---------------------------------------------------------------------------
// 统计面板（"渲染"给 AI 读的全局语义——不再枚举/识别片段）
// ---------------------------------------------------------------------------

/** 面板总量（来自结构解析：原子数 / Q 峰数 / 键数）。 */
export interface PanelTotals {
  spaceGroup: string
  cell: { a: number; b: number; c: number; alpha?: number; beta?: number; gamma?: number; volume: number }
  atomCount: number
  qpeakCount: number
  bondCount: number
}

/** 按档位计数（Status summary）。 */
function statusCounts(ledger: AnnotationLedger): Record<Status, number> {
  const c: Record<Status, number> = { accepted: 0, probable: 0, suspected: 0, rejected: 0, pending: 0, unknown: 0 }
  for (const e of ledger.entries) c[e.decision] = (c[e.decision] ?? 0) + 1
  return c
}

/**
 * 生成统计面板文本（喂 LLM 的高信号层）。
 * - 已标记段：只列账本条目（含 AI decision + 程序 suggested/evidence）。
 * - 未标记候选区：给出建议（suggestStatus）供 AI 拍板。
 * - 覆盖率：被采信原子 / 总非 Q 原子。
 * - 链接原子/独立片段、重复/分支待确认、无序情况。
 * 运行时文本全英文。
 */
export function renderPanel(ledger: AnnotationLedger, totals: PanelTotals): string {
  const lines: string[] = []
  // docs/49 §6.3：头部给全晶胞角度（区分立方/四方），空间群名应为 HM 名（识别失败回退编码原文）；
  // 原子计数显式标注为"不对称单元"，杜绝"31 原子的分子"错误心智模型。
  const ang = totals.cell.alpha != null && totals.cell.beta != null && totals.cell.gamma != null
    ? ` α=${totals.cell.alpha.toFixed(1)} β=${totals.cell.beta.toFixed(1)} γ=${totals.cell.gamma.toFixed(1)}`
    : ''
  lines.push(`=== Structure: sg=${totals.spaceGroup}  a=${totals.cell.a.toFixed(2)} b=${totals.cell.b.toFixed(2)} c=${totals.cell.c.toFixed(2)}${ang} (${totals.cell.volume.toFixed(0)}Å³) ===`)
  lines.push(`Atoms (asymmetric unit): ${totals.atomCount} (Q peak: ${totals.qpeakCount})  Bonds (asymmetric unit): ${totals.bondCount}`)

  const sc = statusCounts(ledger)
  lines.push(`Status summary: accepted=${sc.accepted}, probable=${sc.probable}, suspected=${sc.suspected}, pending=${sc.pending}, rejected=${sc.rejected}, unknown=${sc.unknown}`)

  const accepted = ledger.entries.filter((e) => e.decision === 'accepted')
  if (accepted.length) {
    lines.push('Accepted:')
    for (const e of accepted) lines.push(`  · ${e.id} (${e.kind}) — ${e.label}${e.coords ? ` (${e.coords.length} coords)` : ''}${e.links?.length ? `; links: ${e.links.map((l) => `${l.to}(${l.externalBonds})`).join(', ')}` : ''}`)
  } else {
    lines.push('Accepted: (none yet — run structure_focus/structure_extend then mark_fragment)')
  }

  const suspected = ledger.entries.filter((e) => e.decision === 'suspected' || e.decision === 'probable' || e.decision === 'pending')
  if (suspected.length) {
    lines.push('Suspected / probable / pending (evidence; AI confirm or override):')
    for (const e of suspected) {
      const ev = e.decisionEvidence ?? e.suggestedEvidence.join('; ')
      lines.push(`  · ${e.id} (${e.kind}) — ${e.label} [suggested=${e.suggested}, decision=${e.decision}]  ${ev}`)
    }
  }

  const linkers = ledger.entries.filter((e) => e.links?.length && e.kind === 'linker')
  if (linkers.length) {
    lines.push('Linkers / independent fragments:')
    for (const e of linkers) lines.push(`  · ${e.id} — ${e.label} → ${e.links!.map((l) => `${l.to} (ext=${l.externalBonds})`).join(', ')}`)
  }

  const cov = ledger.coverage
  lines.push(`Coverage by accepted atoms: ${cov.acceptedAtoms}/${cov.totalAtoms} = ${(cov.ratio * 100).toFixed(0)}%`)

  const unresolved = ledger.entries.filter((e) => e.unresolved?.length)
  if (unresolved.length) {
    lines.push('Duplicate or branch pending:')
    for (const e of unresolved) for (const u of e.unresolved!) lines.push(`  · ${u}`)
  }

  const disorder = ledger.entries.filter((e) => e.kind === 'disorder')
  if (disorder.length) {
    lines.push('Disorder:')
    for (const e of disorder) lines.push(`  · ${e.id} — ${e.label} (${e.disorder?.kind ?? ''}${e.disorder?.note ? `: ${e.disorder.note}` : ''})`)
  } else {
    lines.push('Disorder: (none flagged)')
  }

  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 便捷：从"建议证据"生成一条待拍板条目（供菜单 mark_fragment 预填）
// ---------------------------------------------------------------------------

/** 生成一条 AI 可直接确认/改写的条目（suggested 已算好，decision 默认 = suggested）。 */
export function suggestEntry(
  id: string,
  kind: AnnotationEntry['kind'],
  label: string,
  atoms: string[],
  ev: StatusEvidence,
  opts: { focusedOn?: string; confidence?: number; links?: AnnotationEntry['links']; coords?: AnnotationEntry['coords']; disorder?: AnnotationEntry['disorder'] } = {},
): AnnotationEntry {
  const { status, reasons } = suggestStatus(ev)
  return {
    id, kind, label, atoms,
    focusedOn: opts.focusedOn,
    suggested: status, suggestedEvidence: reasons,
    decision: status,
    confidence: opts.confidence ?? ev.confidence ?? 0,
    links: opts.links,
    coords: opts.coords,
    disorder: opts.disorder,
    ts: Date.now(),
  }
}
