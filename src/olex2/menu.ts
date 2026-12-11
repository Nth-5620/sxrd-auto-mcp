/**
 * OLEX2 操作层菜单化 —— 决策状态机（MultiWFN 式逐级选项）。
 *
 * ⚠️ 废弃标注：本文件的类型（MenuTree/MenuNode/MenuOption/ParamSpec）仍被
 *   macroloader.ts 复用；但其中的手写概念映射 `OLEX2_MENU` 仅被测试引用，
 *   生产菜单实际用 runcore-menu.ts（runcore 机制包装）。新开发者请勿扩展
 *   `OLEX2_MENU`，改用 macroloader（程序化提取 OLEX2 宏）或 runcore-menu。
 *
 * 借鉴计算化学 MultiWFN 的「主菜单-子菜单逐级暴露」，让 LLM 每步只
 * 「读菜单 → 决策 → 选一个合法选项」，而不是自由写命令/手拼 INS 文本。
 *
 * 菜单节点来源（从 OLEX2 源码破解）：
 *   - xlib/xmacro.cpp 的 175 个已注册宏（xlib_InitMacro），每个宏带
 *     validOptions（子选项）与 desc（描述）—— 即菜单项 + 子菜单。
 *   - macro.xld 的 <xl_macro> 树 —— 菜单参数/命令副作用/条件。
 *
 * 核心原则（格栅约束模式）：每个选项 = 一个合法决策候选，参数由
 * schema 约束。LLM 只能在菜单列出的选项里选，无法越界。菜单项被
 * 编译成合法的 OLEX2 命令（经 run_command 执行），而不是 LLM 手拼。
 */

/** 一个菜单选项（= 一个合法决策候选） */
export interface MenuOption {
  id: string            // 稳定 ID（宏名/选项名）
  label: string         // LLM 可读标签
  /** 子选项描述（来自宏的 validOptions），如 "l-list reflections&m-merge" */
  subOptions?: string[]
  /** 该选项的参数 schema（constrain 取值域） */
  params?: Record<string, ParamSpec>
  /** 副作用说明（编译后执行什么） */
  effect: string
  /** 执行后到达的子菜单节点；无则回到父级/结束 */
  next?: string
  /** 高信号返回字段名（供感知层） */
  returns?: string[]
}

export interface ParamSpec {
  type: 'string' | 'number' | 'boolean'
  enum?: string[]        // 白名单取值域
  required: boolean
}

/** 一个决策状态机节点（= MultiWFN 的一个菜单） */
export interface MenuNode {
  id: string
  title: string          // 如 "solve / refine / disorder"
  /** 该节点的合法选项（LLM 只能从中选） */
  options: MenuOption[]
  /** 挂到该节点的感知层摘要键（决定 LLM 看到什么结构上下文） */
  perceive?: string
  /** 是否允许一次执行多个选项（组合命令），默认 false */
  multiSelect?: boolean
}

/** 菜单树（决策状态机的全部状态） */
export type MenuTree = Record<string, MenuNode>

/**
 * OLEX2 操作层的核心菜单（从 xmacro.cpp 破解的主命令 + AI Bridge list_commands）。
 * 结构：solve/refine/disorder/adp/addh/cif/misc —— 覆盖自动解单晶主流程。
 */
export const OLEX2_MENU: MenuTree = {
  // 主菜单（MultiWFN 的 root）
  root: {
    id: 'root',
    title: 'OLEX2 operation-level main menu — choose an action',
    perceive: 'state',
    options: [
      { id: 'reap',   label: 'Load structure file', subOptions: ['-check_loaded=false'], params: { file: { type: 'string', required: true } }, effect: 'reap <file> -check_loaded=false', next: 'solve', returns: ['file', 'space_group', 'cell'] },
      { id: 'solve',  label: 'Structure solution',  effect: 'solve',  next: 'refine', returns: ['r1', 'n_atoms'] },
      { id: 'refine', label: 'Structure refinement', subOptions: ['n=cycles'], params: { n: { type: 'number', required: true } }, effect: 'refine <n>', next: 'refine', returns: ['r1', 'wr2', 'goof'] },
      { id: 'disorder', label: 'Disorder modeling', effect: 'disorder', next: 'disorder' },
      { id: 'adp',    label: 'Anisotropic refinement', effect: 'anis', next: 'addh' },
      { id: 'addh',   label: 'Add hydrogens',     subOptions: ['afix'], effect: 'hadd', next: 'cif' },
      { id: 'cif',    label: 'Generate CIF',      effect: 'acta', next: 'finish' },
    ],
  },

  solve: {
    id: 'solve',
    title: 'Structure solution — choose solution method',
    perceive: 'state',
    options: [
      { id: 'shelxt',  label: 'SHELXT (default, dual space group)', effect: 'solve run SHELXT', next: 'refine', returns: ['space_group', 'r1'] },
      { id: 'shelxs',  label: 'SHELXS (direct methods, small molecule)', effect: 'solve -m shelxs',   next: 'refine', returns: ['space_group', 'r1'] },
      { id: 'crystalx', label: 'CrystalX (deep-learning)', effect: 'solve -m crystalx', next: 'refine', returns: ['space_group'] },
      { id: 'nanswer', label: 'Solve with manually specified space group', params: { sg: { type: 'string', required: true } }, effect: 'solve -spacegroup', next: 'refine' },
    ],
  },

  refine: {
    id: 'refine',
    title: 'Structure refinement — choose refinement parameters',
    perceive: 'state+metrics',
    options: [
      { id: 'refine_n', label: 'Routine refine for n cycles', params: { n: { type: 'number', required: true } }, effect: 'refine n', returns: ['r1', 'wr2', 'goof'] },
      { id: 'refine_all', label: 'Refine on all data', effect: 'refine', returns: ['r1', 'wr2'] },
      { id: 'refine_aniso', label: 'Anisotropic refinement (ADP)', effect: 'anis >> refine', returns: ['r1', 'wr2'] },
      { id: 'refine_rigid', label: 'Rigid-body constraint refinement', effect: 'rigid >> refine', returns: ['r1', 'wr2'] },
      { id: 'refine_damp',  label: 'Damped refinement (anti-divergence)', effect: 'damp >> refine',  returns: ['r1', 'wr2'] },
    ],
  },

  disorder: {
    id: 'disorder',
    title: 'Disorder modeling — choose disorder strategy (strong reasoning, recommend thinking=high)',
    perceive: 'state+geometry+qpeaks',
    options: [
      { id: 'split',  label: 'Split atom (PART)',  params: { atom: { type: 'string', required: true }, part: { type: 'number', required: true } }, effect: 'part <n> >> split', next: 'refine' },
      { id: 'simu',   label: 'Similarity restraint (SIMU)', params: { atom: { type: 'string', required: true } }, effect: 'simu <atom>', next: 'refine' },
      { id: 'dfix',   label: 'Distance restraint (DFIX)',  params: { atom: { type: 'string', required: true }, dist: { type: 'number', required: true } }, effect: 'dfix <atom> <dist>', next: 'refine' },
      { id: 'isor',   label: 'Isotropic restraint (ISOR)', effect: 'isor', next: 'refine' },
      { id: 'mask',   label: 'Solvent masking (SQUEEZE)', effect: 'mask', next: 'refine', returns: ['max_q_peak'] },
    ],
  },

  adp: {
    id: 'adp',
    title: 'Anisotropic refinement — choose ADP strategy',
    perceive: 'state+geometry',
    options: [
      { id: 'anis_all', label: 'All non-H anisotropic', effect: 'anis', next: 'addh' },
      { id: 'anis_sel', label: 'Selected atoms anisotropic', params: { atom: { type: 'string', required: true } }, effect: 'anis <atom>', next: 'addh' },
    ],
  },

  addh: {
    id: 'addh',
    title: 'Add hydrogens — choose AFIX hydrogen type',
    perceive: 'state+geometry',
    options: [
      { id: 'hadd_all', label: 'Auto add H (HADD)', effect: 'hadd', next: 'cif' },
      { id: 'afix_ar',  label: 'Aromatic H (AFIX 43)', params: { atom: { type: 'string', required: true } }, effect: 'afix 43 <atom>', next: 'cif' },
      { id: 'afix_me',  label: 'Methyl H (AFIX 137)', params: { atom: { type: 'string', required: true } }, effect: 'afix 137 <atom>', next: 'cif' },
      { id: 'afix_oh',  label: 'Hydroxyl H (AFIX 147)', params: { atom: { type: 'string', required: true } }, effect: 'afix 147 <atom>', next: 'cif' },
    ],
  },

  cif: {
    id: 'cif',
    title: 'Generate CIF and validate — choose product action',
    perceive: 'state+metrics',
    options: [
      { id: 'acta',      label: 'Generate CIF (ACTA)', effect: 'acta', next: 'finish', returns: ['cif'] },
      { id: 'checkcif',  label: 'CheckCIF validation', effect: 'checkcif', next: 'finish', returns: ['alerts'] },
    ],
  },

  finish: {
    id: 'finish',
    title: 'Final acceptance — check R1/wR2/GooF acceptance criteria',
    perceive: 'metrics',
    options: [],
  },
}

/**
 * 返回某一节点的可选项菜单（供 LLM 读取）。
 * @returns 该节点的 title + 当前感知摘要挂载键 + 选项列表
 */
export function getMenu(tree: MenuTree, nodeId: string): MenuNode {
  const n = tree[nodeId]
  if (!n) throw new Error(`[menu] unknown node: ${nodeId}`)
  return n
}

/**
 * 校验一个菜单选择：必须在当前节点的选项集中，且参数合法。
 * 这是「菜单合法性闸门」——LLM 无法绕过（越界抛错）。
 * @returns 编译好的命令（可发给 OLEX2 run_command）
 */
export function compileMenuSelection(
  tree: MenuTree,
  nodeId: string,
  optionId: string,
  params: Record<string, string | number | boolean> = {},
): { command: string; next?: string; nodeTitle: string } {
  const n = getMenu(tree, nodeId)
  const opt = n.options.find((o) => o.id === optionId)
  if (!opt) throw new Error(`[menu] invalid option '${optionId}' at node '${nodeId}'`)

  // 校验参数
  if (opt.params) {
    for (const [k, spec] of Object.entries(opt.params)) {
      if (spec.required && params[k] == null) throw new Error(`[menu] missing required param '${k}'`)
      if (spec.enum && params[k] != null && !spec.enum.includes(String(params[k]))) {
        throw new Error(`[menu] invalid value for '${k}': must be one of ${spec.enum.join(',')}`)
      }
    }
  }

  // 编译成 OLEX2 命令（有参则填充 %s/%d 占位）
  const cmd = compileEffect(opt.effect, params)
  return { command: cmd, next: opt.next, nodeTitle: n.title }
}

/** 把效应模板的占位符（<atom> 等）替换成实际参数 */
function compileEffect(effect: string, params: Record<string, string | number | boolean>): string {
  let out = effect
  for (const [k, v] of Object.entries(params)) {
    // 支持 <key> 或 %k 两种占位
    out = out.replaceAll(`<${k}>`, String(v)).replaceAll(`%${k}`, String(v))
  }
  return out
}
