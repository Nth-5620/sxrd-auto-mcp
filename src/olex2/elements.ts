/**
 * 元素周期表数据 —— 原从 OLEX2 xlib/ptablex.dat 移植（BSD 3-Clause 许可）。
 *
 * 每条记录：符号 | 原子序数 | 原子量 | 英文名 | 共价半径 | vdw半径 | 电负性(Pauling)。
 * 已补全为完整 118 元素：审核报告 §3.2 —— 原表缺 30+ 真实元素（W、稀土全系、Hf、Ta、
 * Os、Ir…），两字母未知元素被静默降级为单字母（CE1→C、HF1→H、ND1→N），下游配位识别、
 * vdW 半径、模板匹配、SQUEEZE 散射全部建立在错误元素上。
 * 原 54 元素的半径值原样保留（不扰动既有行为）；新增元素取 Cordero 2008 共价半径、
 * Bondi/Alvarez vdW 半径、Pauling 电负性。
 */

export interface Element {
  symbol: string        // 如 "Zn"
  z: number             // 原子序数
  mass: number          // 原子量
  name: string
  covalentRadius: number // 共价半径（Å）
  vdwRadius: number      // 范德华半径（Å）
  electronegativity: number | null // Pauling 电负性（惰性气体部分无值）
}

// [符号, Z, 原子量, 英文名, 共价半径, vdw半径, 电负性]
const RAW: [string, number, number, string, number, number, number | null][] = [
  ['H',  1,  1.008,    'Hydrogen',   0.32, 1.20, 2.20],
  ['He', 2,  4.0026,   'Helium',     1.50, 1.40, null],
  ['Li', 3,  6.941,    'Lithium',    1.28, 1.82, 0.98],
  ['Be', 4,  9.01218,  'Beryllium',  0.96, 1.53, 1.57],
  ['B',  5,  10.81,    'Boron',      0.82, 1.92, 2.04],
  ['C',  6,  12.011,   'Carbon',     0.77, 1.70, 2.55],
  ['N',  7,  14.0067,  'Nitrogen',   0.71, 1.55, 3.04],
  ['O',  8,  15.9994,  'Oxygen',     0.66, 1.52, 3.44],
  ['F',  9,  18.9984,  'Fluorine',   0.64, 1.47, 3.98],
  ['Ne', 10, 20.179,   'Neon',       1.50, 1.54, null],
  ['Na', 11, 22.98977, 'Sodium',     1.86, 2.27, 0.93],
  ['Mg', 12, 24.305,   'Magnesium',  1.60, 1.73, 1.31],
  ['Al', 13, 26.98154, 'Aluminium',  1.25, 1.84, 1.61],
  ['Si', 14, 28.086,   'Silicon',    1.17, 2.10, 1.90],
  ['P',  15, 30.97376, 'Phosphorus', 1.10, 1.80, 2.19],
  ['S',  16, 32.06,    'Sulfur',     1.03, 1.80, 2.58],
  ['Cl', 17, 35.453,   'Chlorine',   0.99, 1.75, 3.16],
  ['Ar', 18, 39.948,   'Argon',      1.50, 1.88, null],
  ['K',  19, 39.098,   'Potassium',  2.27, 2.75, 0.82],
  ['Ca', 20, 40.08,    'Calcium',    1.97, 2.31, 1.00],
  ['Sc', 21, 44.9559,  'Scandium',   1.62, 2.15, 1.36],
  ['Ti', 22, 47.88,    'Titanium',   1.47, 2.11, 1.54],
  ['V',  23, 50.9415,  'Vanadium',   1.33, 1.93, 1.63],
  ['Cr', 24, 51.996,   'Chromium',   1.28, 1.85, 1.66],
  ['Mn', 25, 54.938,   'Manganese',  1.39, 1.92, 1.55],
  ['Fe', 26, 55.847,   'Iron',       1.32, 1.87, 1.83],
  ['Co', 27, 58.9332,  'Cobalt',     1.26, 1.85, 1.88],
  ['Ni', 28, 58.69,    'Nickel',     1.24, 1.62, 1.91],
  ['Cu', 29, 63.546,   'Copper',     1.32, 1.56, 1.90],
  ['Zn', 30, 65.39,    'Zinc',       1.22, 1.39, 1.65],
  ['Ga', 31, 69.723,   'Gallium',    1.22, 1.87, 1.81],
  ['Ge', 32, 72.59,    'Germanium',  1.20, 2.11, 2.01],
  ['As', 33, 74.9216,  'Arsenic',    1.21, 1.95, 2.18],
  ['Se', 34, 78.96,    'Selenium',   1.16, 1.90, 2.55],
  ['Br', 35, 79.904,   'Bromine',    1.20, 1.85, 2.96],
  ['Kr', 36, 83.8,     'Krypton',    1.50, 2.02, 3.00],
  ['Rb', 37, 85.4678,  'Rubidium',   2.44, 3.03, 0.82],
  ['Sr', 38, 87.62,    'Strontium',  2.15, 2.36, 0.95],
  ['Y',  39, 88.9059,  'Yttrium',    1.80, 2.15, 1.22],
  ['Zr', 40, 91.224,   'Zirconium',  1.55, 2.16, 1.33],
  ['Nb', 41, 92.9064,  'Niobium',    1.46, 2.18, 1.60],
  ['Mo', 42, 95.94,    'Molybdenum', 1.54, 2.10, 2.16],
  ['Tc', 43, 98.0,     'Technetium', 1.47, 2.16, 1.90],
  ['Ru', 44, 101.07,   'Ruthenium',  1.34, 2.15, 2.20],
  ['Rh', 45, 102.906,  'Rhodium',    1.42, 2.10, 2.28],
  ['Pd', 46, 106.42,   'Palladium',  1.31, 2.10, 2.20],
  ['Ag', 47, 107.8682, 'Silver',     1.53, 1.93, 1.93],
  ['Cd', 48, 112.411,  'Cadmium',    1.44, 1.72, 1.69],
  ['In', 49, 114.818,  'Indium',     1.42, 2.17, 1.78],
  ['Sn', 50, 118.71,   'Tin',        1.41, 2.11, 1.96],
  ['Sb', 51, 121.76,   'Antimony',   1.40, 2.06, 2.05],
  ['Te', 52, 127.60,   'Tellurium',  1.38, 2.06, 2.10],
  ['I',  53, 126.9045, 'Iodine',     1.39, 1.98, 2.66],
  ['Xe', 54, 131.29,   'Xenon',      1.40, 2.16, 2.60],
  ['Cs', 55, 132.9054, 'Cesium',     2.62, 3.05, 0.79],
  ['Ba', 56, 137.327,  'Barium',     2.15, 2.58, 0.89],
  ['La', 57, 138.9055, 'Lanthanum',  2.07, 2.43, 1.10],
  ['Ce', 58, 140.12,   'Cerium',     2.04, 2.42, 1.12],
  ['Pr', 59, 140.9077, 'Praseodymium', 2.03, 2.40, 1.13],
  ['Nd', 60, 144.24,   'Neodymium',  2.01, 2.39, 1.14],
  ['Pm', 61, 145.0,    'Promethium', 1.99, 2.38, 1.13],
  ['Sm', 62, 150.36,   'Samarium',   1.98, 2.36, 1.17],
  ['Eu', 63, 151.96,   'Europium',   1.98, 2.35, 1.20],
  ['Gd', 64, 157.25,   'Gadolinium', 1.96, 2.34, 1.20],
  ['Tb', 65, 158.9254, 'Terbium',    1.94, 2.33, 1.20],
  ['Dy', 66, 162.50,   'Dysprosium', 1.92, 2.31, 1.22],
  ['Ho', 67, 164.9304, 'Holmium',    1.92, 2.30, 1.23],
  ['Er', 68, 167.26,   'Erbium',     1.89, 2.29, 1.24],
  ['Tm', 69, 168.9342, 'Thulium',    1.90, 2.27, 1.25],
  ['Yb', 70, 173.04,   'Ytterbium',  1.87, 2.26, 1.10],
  ['Lu', 71, 174.967,  'Lutetium',   1.87, 2.24, 1.27],
  ['Hf', 72, 178.49,   'Hafnium',    1.75, 2.23, 1.30],
  ['Ta', 73, 180.9479, 'Tantalum',   1.70, 2.22, 1.50],
  ['W',  74, 183.85,   'Tungsten',   1.62, 2.18, 2.36],
  ['Re', 75, 186.207,  'Rhenium',    1.51, 2.16, 1.90],
  ['Os', 76, 190.2,    'Osmium',     1.44, 2.16, 2.20],
  ['Ir', 77, 192.22,   'Iridium',    1.41, 2.13, 2.20],
  ['Pt', 78, 195.084,  'Platinum',   1.36, 1.83, 2.28],
  ['Au', 79, 196.9665, 'Gold',       1.50, 1.91, 2.54],
  ['Hg', 80, 200.59,   'Mercury',    1.32, 1.76, 2.00],
  ['Tl', 81, 204.383,  'Thallium',   1.45, 1.96, 1.62],
  ['Pb', 82, 207.2,    'Lead',       1.54, 2.02, 2.33],
  ['Bi', 83, 208.9804, 'Bismuth',    1.48, 2.07, 2.02],
  ['Po', 84, 209.0,    'Polonium',   1.40, 1.97, 2.00],
  ['At', 85, 210.0,    'Astatine',   1.50, 2.02, 2.20],
  ['Rn', 86, 222.0,    'Radon',      1.50, 2.20, null],
  ['Fr', 87, 223.0,    'Francium',   2.60, 3.48, 0.70],
  ['Ra', 88, 226.0,    'Radium',     2.21, 2.83, 0.90],
  ['Ac', 89, 227.0,    'Actinium',   2.15, 2.47, 1.10],
  ['Th', 90, 232.0381, 'Thorium',    2.06, 2.45, 1.30],
  ['Pa', 91, 231.0359, 'Protactinium', 2.00, 2.43, 1.50],
  ['U',  92, 238.0289, 'Uranium',    1.70, 2.26, 1.38],
  ['Np', 93, 237.0482, 'Neptunium',  1.90, 2.39, 1.36],
  ['Pu', 94, 244.0,    'Plutonium',  1.87, 2.43, 1.28],
  ['Am', 95, 243.0,    'Americium',  1.80, 2.44, 1.13],
  ['Cm', 96, 247.0,    'Curium',     1.69, 2.45, 1.28],
  ['Bk', 97, 247.0,    'Berkelium',  1.68, 2.44, 1.30],
  ['Cf', 98, 251.0,    'Californium', 1.68, 2.45, 1.30],
  ['Es', 99, 252.0,    'Einsteinium', 1.65, 2.45, 1.30],
  ['Fm', 100, 257.0,   'Fermium',    1.67, 2.45, 1.30],
  ['Md', 101, 258.0,   'Mendelevium', 1.73, 2.45, 1.30],
  ['No', 102, 259.0,   'Nobelium',   1.76, 2.45, 1.30],
  ['Lr', 103, 262.0,   'Lawrencium', 1.61, 2.45, 1.30],
  ['Rf', 104, 267.0,   'Rutherfordium', 1.57, 2.23, null],
  ['Db', 105, 268.0,   'Dubnium',    1.49, 2.20, null],
  ['Sg', 106, 269.0,   'Seaborgium', 1.43, 2.18, null],
  ['Bh', 107, 270.0,   'Bohrium',    1.41, 2.17, null],
  ['Hs', 108, 269.0,   'Hassium',    1.34, 2.14, null],
  ['Mt', 109, 278.0,   'Meitnerium', 1.29, 2.13, null],
  ['Ds', 110, 281.0,   'Darmstadtium', 1.28, 2.14, null],
  ['Rg', 111, 282.0,   'Roentgenium', 1.21, 2.14, null],
  ['Cn', 112, 285.0,   'Copernicium', 1.22, 2.23, null],
  ['Nh', 113, 286.0,   'Nihonium',   1.36, 1.96, null],
  ['Fl', 114, 289.0,   'Flerovium',  1.43, 2.07, null],
  ['Mc', 115, 290.0,   'Moscovium',  1.62, 1.97, null],
  ['Lv', 116, 293.0,   'Livermorium', 1.75, 2.07, null],
  ['Ts', 117, 294.0,   'Tennessine', 1.65, 2.02, null],
  ['Og', 118, 294.0,   'Oganesson',  1.57, 2.20, null],
]

const elements = new Map<string, Element>()
for (const [symbol, z, mass, name, cov, vdw, en] of RAW) {
  elements.set(symbol, { symbol, z, mass, name, covalentRadius: cov, vdwRadius: vdw, electronegativity: en })
}

/** 按符号取元素；未知元素返回 undefined（用保守默认值兜底） */
export function getElement(symbol: string): Element | undefined {
  return elements.get(symbol)
}

/** 共价半径（未知元素给默认 1.2 Å） */
export function covalentRadius(symbol: string): number {
  return elements.get(symbol)?.covalentRadius ?? 1.2
}

/** 范德华半径（未知元素给默认 1.8 Å） */
export function vdwRadius(symbol: string): number {
  return elements.get(symbol)?.vdwRadius ?? 1.8
}

/** 原子量（未知元素给默认 0） */
export function atomicMass(symbol: string): number {
  return elements.get(symbol)?.mass ?? 0
}

/** Pauling 电负性（未知元素/无值返回 null，调用方不得当作数值参与排序比较） */
export function electronegativity(symbol: string): number | null {
  return elements.get(symbol)?.electronegativity ?? null
}

/** 原子序数（未知元素给默认 0） */
export function atomicNumber(symbol: string): number {
  return elements.get(symbol)?.z ?? 0
}

/** 是否已知元素 */
export function isElement(symbol: string): boolean {
  return elements.has(symbol)
}

/** 金属元素全集：碱金属/碱土/过渡/镧系/锕系/后过渡（含 Sn/Pb/Bi 等配位化学常见中心）。
 * 此前 isMetal 白名单在 structure/sym-environment/reliability/extend 各有一份窄拷贝
 * （缺稀土/Pd/Hf/Ta/Re/Os/Ir/Nb 等），Ce12 模板永不可达——现在统一以本表为准。 */
const METAL_SET = new Set([
  // 碱金属
  'Li', 'Na', 'K', 'Rb', 'Cs', 'Fr',
  // 碱土金属
  'Be', 'Mg', 'Ca', 'Sr', 'Ba', 'Ra',
  // 过渡金属
  'Sc', 'Ti', 'V', 'Cr', 'Mn', 'Fe', 'Co', 'Ni', 'Cu', 'Zn',
  'Y', 'Zr', 'Nb', 'Mo', 'Tc', 'Ru', 'Rh', 'Pd', 'Ag', 'Cd',
  'Hf', 'Ta', 'W', 'Re', 'Os', 'Ir', 'Pt', 'Au', 'Hg',
  // 后过渡金属
  'Al', 'Ga', 'In', 'Sn', 'Tl', 'Pb', 'Bi', 'Po',
  // 镧系
  'La', 'Ce', 'Pr', 'Nd', 'Pm', 'Sm', 'Eu', 'Gd', 'Tb', 'Dy', 'Ho', 'Er', 'Tm', 'Yb', 'Lu',
  // 锕系
  'Ac', 'Th', 'Pa', 'U', 'Np', 'Pu', 'Am', 'Cm', 'Bk', 'Cf', 'Es', 'Fm', 'Md', 'No', 'Lr',
])

/** 是否金属元素（ crystallography 语义：可作配位中心/金属簇核心） */
export function isMetal(symbol: string): boolean {
  return METAL_SET.has(symbol)
}

/** 从 INS SFAC 行 / 原子标签提取元素符号（如 "Cu1" -> "Cu"）
 * 处理 SHELX 惯例：金属用大写 "CU1A" -> "Cu"、"NI1" -> "Ni"、"FE1" -> "Fe"。
 * 两字母优先且必须命中已知元素表（全 118 元素），未命中才回退单字母——
 * 避免把 CE1（Ce）错认成 C、HF1（Hf）错认成 H 这类静默降级。
 */
export function symbolFromLabel(label: string): string {
  // 1) 标准 Aa 形式（Cu/Ni/Zn/Fe）优先
  const std = label.match(/^([A-Z][a-z])/)
  if (std && isElement(std[1])) return std[1]
  // 2) SHELX 全大写两字母标签：CU→Cu, FE→Fe, CE→Ce, HF→Hf（忽略大小写匹配已知元素）
  const two = label.slice(0, 2).toLowerCase()
  const twoCap = two[0].toUpperCase() + (two[1] ?? '')
  if (isElement(twoCap)) return twoCap
  // 3) 标准 Aa 形式但表里没有（如 "Xx1"）→ 仍返回前两字母，保留更多上下文
  if (std) return std[1]
  // 4) 单大写元素
  const one = label[0]?.toUpperCase()
  if (one && isElement(one)) return one
  // 5) 兜底：返回首字符
  return label.slice(0, 1)
}
