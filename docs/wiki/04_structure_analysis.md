# 04 · 领域分析（结构类）：overview / summary / query / focus / extend / geometry / disorder / symmetry / template

> 全部位于 `analysis` 子菜单；除特别注明外前置均为 `.res` 存在（suggest 门禁）。所有"原子数/键数"默认是**不对称单元**口径（模型文件里实际有的内容），周期性展开的信息在 `structure_overview` / `symmetry_expand`。坐标一律成对给出 `frac`（分数）与 `cart`（直角 Å），距离都是 PBC 最近镜像下的真实距离。

## 1. structure_overview — 周期性全局数据块

```
select {option:"structure_overview"}                          # 基础
select {option:"structure_overview", inputs:{formula:"C41 N4 O11 Cu2"}}   # 给化学式 → 额外估 Z/Z′
```

**message** 即完整概览文本；`result.overview` 结构：

```json
{
  "spaceGroup": {                       // 识别失败时为 null
    "name": "I23", "number": 197, "fullSymbol": "I 2 3",
    "crystalSystem": "cubic", "latticeType": "I (body-centred)",
    "centrosymmetric": false,
    "generalMultiplicity": 24,          // 一般位置多重度（含中心平移）
    "symops": ["x,y,z", "-x,-y,z", "…"],            // 基础操作表达式（含恒等；不含中心平移）
    "centeringTranslations": ["0,0,0", "1/2,1/2,1/2"]
  },
  "spaceGroupFallback": "LATT -2",      // 文件编码原文（spaceGroup 为 null 时的回退显示）
  "cell": {"a":26.744,"b":26.744,"c":26.744,"alpha":90,"beta":90,"gamma":90,"volume":19128},
  "asymmetricUnit": {"atomCount":31,"qpeakCount":0,"byElement":{"Cu":2,"C":13,"N":1,"O":15}},
  "cellContent": {                      // 每胞成分
    "source": "unit",                   // "unit"=UNIT 指令（权威）| "expansion"=对称展开现模型（可能不完整）
    "byElement": {"Cu":8,"C":164,"N":16,"O":44}, "total": 232,
    "note": "…仅当出现可事实识别的可疑模式时给出（见下）"
  },
  "zEstimate": {"formula":{"C":41,"N":4,"O":11,"Cu":2},"Z":6,"Zprime":null}  // 仅给了 formula 才有
}
```

机制与规则：
- **HM 空间群识别**：从 LATT+SYMM 构造操作组 → SHELX 语义（LATT>0 自动生成反演）补全 → 群闭包 → 与 symmlib 表（461 群）签名匹配。识别不到 → `spaceGroup:null`，如实回退编码原文，**不硬编**。
- **cellContent.source="unit"** 时是 SHELX 权威口径；若各元素计数全相等会附 `note`（制备占位值未更新的典型模式——真实化学式几乎不会各元素等量），数值仍如实给出。
- **Z** = 每胞成分/化学式（各元素商取最小）；**Z′** 仅当不对称单元成分与化学式成一致整数比时可判，否则 `null`（写明 "not derivable"），不硬猜。
- 模型文件内容 = 不对称单元（文字里显式标注 "NOT the full cell"）。

## 2. structure_summary — 四级语义解析（Atom→Bond→Fragment→Complex）

```
select {option:"structure_summary"}      # 无参数
```

- `message`：短摘要（`Structure summary: sg=I23 (#197), cell a=… ; asymmetric unit: 31 atoms (0 Q peaks), 36 bonds; N fragment candidates, M metal group(s)`）。
- `result.overview`：同 §1。
- `result.semantics`（StructureSemantics）：

| 字段 | 内容与生成规则 |
|---|---|
| `atoms[]` | 模型全部原子（**含 Q 峰**，`isQpeak:true` 标出）：`{id, element, frac, cart, sof(占率), uiso, adp:'aniso'|'iso', specialPos, part(PART 组), isQpeak}` |
| `bonds[]` | PBC 最近邻成键：金属焦点截断 3.0Å、非金属 1.9Å；<0.4Å 的对剔除（无序拆分幻键）。每条 `{a, b, dist, op(对称操作标注)}` |
| `fragments[]` | 三类候选：六元环（DFS 找环 + Cremer-Pople 构象 + 置信度）、羧基（C 连 ≥2 O，内坐标偏差，置信>0.4 才收录）、悬垂取代基（见 §5 caveat）。`{fragId, kind:'ring'|'carboxyl'|'fragment', type, atoms[], confidence, pucker?/internal?}` |
| `complexes[]` | 金属组：无序归并后的金属按 M–M<3.0Å 并查集聚簇；配体=簇内金属 2.6Å 内非金属（≤8 个）；单金属簇给 CSoM 配位对称性（`coordination`），≥4 同元素金属再对金属簇模板（Zr6/Ce12/Zr8/CdZn）匹配（`clusterTemplate`）。`{complexId, kind:'cluster'|'coordination', center(多为 "CU1A+CU2A" 形式), ligands[], coordination?, confidence, clusterTemplate?}` |
| `anomalies[]` | 键长 vs 理想表偏差 >15% suspicious / >25% severe：`{kind:'bond', label, detail("2.87Å vs ideal 1.97Å (46%)"), severity}`（仅覆盖表内元素对） |
| `focusHints[]` | 由 fragments/complexes/anomalies 生成的提示列表 |
| `summary` | 面板全文（同 [05](05_data_ins_ledger.md) §2 口径） |

**解读注意**：全局环枚举是几何启发式，可能把配位环误判为构象环（低置信度已给出）。结构性结论建议走焦点层（§4/§5）+ 账本采信（[05](05_data_ins_ledger.md) §3），把全局层当索引用。

## 3. structure_query — 按需明细

```
select {option:"structure_query", inputs:{field:"atoms"}}
# field ∈ atoms | bonds | fragments | complexes | anomalies | summary（必填）
```

返回 `result.field`（回显）与 `result.detail`（该数组的 JSON 文本；`summary` 时为面板文本）。先用 structure_summary 拿到整体，再按需取明细，避免一次性灌全量。

## 4. structure_focus — 焦点原子局部环境（对称展开）

```
select {option:"structure_focus", inputs:{atom:"CU1A"}}                            # 必填 atom
select {option:"structure_focus", inputs:{atom:"CU1A", clusterRadius:5, mode:"initial"}}
```

| 参数 | 说明 |
|---|---|
| `atom` | 必填。原子标签（大小写需与模型一致，如 `CU1A`）。焦点先做无序归并：名字被归并改写时按坐标回找最近位点 |
| `clusterRadius` | 簇/骨架球半径，缺省金属 3.5Å / 非金属 3.2Å（看清完整桨轮的甜点档；调大进骨架区，原子数与耗时↑） |
| `mode` | `"initial"` 时追加初解容错（见 verdict） |

**计算方式**：以焦点为中心，把其余原子按空间群**充分对称展开**（SYMM + LATT 中心平移），逐镜像取 PBC 最近距离。这解决了"模型只有不对称单元、截断处配体缺失"的问题——局部配位球是完整的。

**CN 按镜像计数**（特殊位置金属必读）：邻居枚举是**逐镜像**的——焦点在 2 次轴/镜面等特殊
位置时，每个给体标签的对称镜像都会计入 CN（真实事故：2 次轴上的 ZN1 曾按标签去重得 CN=3，
真实 CN=6，让 CSoM 输出退化成 C2）。不同对称操作产生的重合坐标（特殊位置自身像，<0.05Å）
只记一次；焦点自身镜像（<0.5Å）恒排除。同标签多镜像的邻居在 summary 里带 `[<对称操作>]`
标注区分。

`result.focus`：

```json
{
  "env": {
    "focus":"CU1A", "element":"Cu", "frac":{...}, "cart":{...},
    "cell":{...}, "spaceGroup":"I23",                     // HM 名（识别失败回退编码）
    "neighbors":[ {"id":"O1","element":"O","op":"sym-equivalent","dist":1.97,"frac":{},"cart":{},"isQpeak":false}, … ],
    "metalBonds":[ …金属近邻（如桨轮 Cu–Cu 2.65Å）… ],
    "qpeaks":[ …近邻 Q 峰（≤3.2Å 才收录）… ],
    "clusterSphere":[ …半径内全部原子（元素无关，含对称等效配体）… ],
    "cn":4, "clusterRadius":3.5
  },
  "coordination": { "bestPointGroup":"C4", "confidence":0.93, "csomByGroup":{…全表…}, "cn":4, … },  // 仅金属焦点且配体≥2
  "summary": "…全文（含所涉原子/Q峰的 frac+cart+dist 坐标清单）…"
}
```

- 桶规则：非 Q **非金属**近邻 → `neighbors`（金属焦点 ≤2.6Å / 非金属焦点 ≤1.9Å，上限 12 个，按镜像计数）；金属近邻 → `metalBonds`（≤3.0Å）；Q 峰 → `qpeaks`（≤3.2Å）。`cn = neighbors.length`（不含金属近邻与 Q 峰）。
- `op` 字段：生成该镜像的对称操作表达式——`"sym-equivalent"`（恒等含零平移）或惯用写法（如 `"-x,y,-z"`、含 LATT 中心平移的 `"-x,y+1/2,-z"`）。

`verdict`（程序观点，可忽略）：

| 字段 | 内容 |
|---|---|
| `reliability.flags[]` | 三类规则分类，每条带 `rule`+`threshold` 出处：`incomplete-ligand`（配位可达域内有 Q 峰；金属 CN<2 且有 Q 峰 → severe）、`solvent-contact`（超过共价截断但在 vdW 和截断内——**是否算键由你判断，程序只给两道截断数值**）、`conformation-disorder`（同元素、间距 0.9–3.0Å、半径相近方向同侧 → 翻转位点候选） |
| `reliability.attention` | 规则陈述文本（无祈使句） |
| `qpeakHints[]` | 每个近邻 Q 峰的距离规则解释（缺失配体候选/部分占位/溶剂残余/噪声）与元素粗判 |
| `initial`（mode:"initial"） | 初解容错：`uncertainties[]`（CN 偏低、Q 峰未指认）、`candidateFill[]`（把某 Q 峰补进配位球的前瞻效果）、`misassignment?`（键长与元素不协调 → 可能错指认，如 O↔C） |

## 5. structure_extend — 焦点延拓（还原完整化学片段）

```
select {option:"structure_extend", inputs:{atom:"C007"}}
select {option:"structure_extend", inputs:{atom:"C007", maxDepth:6, bondKind:"covalent", mode:"initial"}}
```

沿**共价键图** BFS（`covalent` 模式只在主族元素间走、遇金属即停——适合还原苯环/配体；`all` 模式可穿金属-配体键），成环即停。与 focus（半径球）互补：focus 回答"焦点直接连了什么"，extend 回答"焦点属于哪一块片段"。

`result.extend`：

| 字段 | 内容 |
|---|---|
| `fragment.atoms[]` | `{id, element, frac, cart, isQpeak}`（BFS 层序；跨胞键由 PBC 平移补全） |
| `fragment.bonds[]` | `{a, b, dist, aromatic}` |
| `fragment.rings[]` | `{atomIds[], size}` |
| `fragment.maxDepth / truncated / frontierCount / externalBonds` | 截断深度 / 是否被截断 / 边界原子数 / **对外连接键数**（1=悬垂取代基，≥2=桥连构筑块） |
| `recognition` | 片段识别：`kind`（`benzene-ring` / `pyridine ring` / `furan ring` / `thiophene ring` / `pyrrole ring` / `pyrazine ring` / `indole` / `naphthalene` / `pyrene` / `porphyrin` / `ttf` / `<n>-membered-ring` / `chain` / `coordination-cluster`）、`aromaticConfidence`、`csomC6`、`planeRmsd`、`substructure?`（稠环归属）、`closed/ringSize/atomIds` |

`verdict`：

| 字段 | 内容 |
|---|---|
| `reliability` | `connectivity:'ring'|'pendant'|'bridging'` + `externalConnections` + flags（延拓被金属截断、片段含未指认 Q 峰） |
| `substituents[]` | 悬垂端基候选：`{id, kind(methyl/amino/nitro/hydroxyl/thiol/halo/cyano/carboxyl/carbonyl-or-ether/aliphatic-carbon), confidence, atomIds, …}` |
| `substituentCaveat` | 固定声明：kind 是几何规则分类，**初解模型不完整时会误标**（实例：羧基配体被认出 hydroxyl）——用 fragment 里的键长/坐标复核 |

## 6. geometry_coordination — 配位对称性（CSoM 点群）

```
select {option:"geometry_coordination", inputs:{atom:"CU1A"}}    # atom 必填，须是金属
```

内部跑一次 focus 后取 `coordination`。`message` 写明推选规则（`best point group C4 (rule: minimum CSoM distance, confidence=0.93)`）；`result.coordination` 含**全点群距离表**（`csomByGroup`），可自行复核"最佳"是否唯一。焦点非金属或配体 <2 → 领域错误。

## 7. disorder_merge — 无序拆分位点归并（**纯分析，不改文件**）

```
select {option:"disorder_merge"}                        # maxFrac 缺省 0.02
select {option:"disorder_merge", inputs:{maxFrac:0.03}}
```

规则：同元素 + 分数坐标最大分差 < `maxFrac` → 同一物理位点（保留占率最高代表）。返回 `message:"Disorder merge: 38 → 33 sites (5 merged; rule: same element, max fractional-coordinate difference < 0.02)"` + `result.result:{original, merged, removed, rule}`。

**注意**：这是**干跑**——只报告"会归并多少"，不重写 .res。无序归并已内建于 focus/extend/summary 的金属聚类路径（自动生效），无需先手动归并。

## 8. symmetry_expand — 不对称单元 → 全胞展开

```
select {option:"symmetry_expand"}      # 无参数
```

对非 Q 原子逐个做对称操作 × 中心平移展开（特殊位置去重）。返回 `message:"Space group I23 (#197): 31 asymmetric-unit atoms → 744 positions in full cell (12 ops × 2 centering)"` + `result:{spaceGroup(HM 名或回退), expanded:[{element,x,y,z}…]}`。想知道"全胞里有什么"用这个或 [04 §1](04_structure_analysis.md) 的 `cellContent`；前者给坐标，后者给成分统计。

## 9. template_match — 化学模板匹配 + 取代基候选

```
select {option:"template_match"}       # params.category 目前为保留位（未启用），扫描恒对 metal-cluster 库
```

- `message`：`Template match: 1 metal group(s) scanned against metal-cluster library (4 templates: Zr6, Ce12, Zr8, CdZn) → 0 matched; 3 substituent candidate(s) (rule-based classification, verdict channel)`
- `result.data`：`library`（**库内容披露**：模板 id+名称 + "matched 0 表示库里没有合身的，不等于结构里没有 SBU"边界说明）、`scanned[]`（被扫描的金属组：center/kind/金属数/已有匹配）、`matched[]`（命中：`{center, template:{id,name,cshm,confidence}}`）
- `verdict`：`substituents[]`（取代基候选，同 §5 口径）+ `substituentCaveat`（误标风险）

**解读纪律**：`matched:0` + 库只有 4 个模板 ⇒ 无法区分"结构里没有 SBU"和"模板库未覆盖"（初解模型不完整时后者常见）。杂环/稠环识别不走这里，在 structure_extend 的 `recognition.kind` 里。

## 10. constraints_gen — 约束 .ins 片段生成器（rebuild 循环用）

```
select {option:"constraints_gen"}                                        # 全开（SADI+DELU+SIMU）
select {option:"constraints_gen", inputs:{simu:false}}                   # 只出环 SADI + DELU
select {option:"constraints_gen", inputs:{maxRingSize:6}}
```

从当前模型自动生成约束指令块（`result.ins` = 指令行文本，可直接并入 .ins；`result.rings` =
识别到的环 `{size, atoms(环序), pairs}`；`result.metrics = {rings, sadiPairs, deluAtoms, simuAtoms}`）：

| 生成物 | 规则 | 防的事故 |
|---|---|---|
| 环 `SADI` | 只约束环上**相邻 1-2 键**（n 元环 = n 对；行间分块在边界重复边界原子，不重复计数、不多约束） | 手写把全部两两距离塞进 SADI → 环被拉离真实形状 |
| `DELU` | 仅各向异性（ADP）非 H 原子，按连通片段**显式原子列表**分块 | `DELU A > B` 的 ">" 按文件顺序展开与直觉不符 → SHELXL 直接中止 |
| `SIMU` | 非 H 原子按连通片段显式列表分块（SHELX 缺省 σ） | 同上；行 >80 列 → SHELXL 直接中止 |

所有行保证 ≤80 列。**应用方式**：把 `result.ins` 的行连同改好的模型一起经
`refine_n {inputs:{insText:…}}` 送入精修（推荐），或 `ins_edit {op:"add"}` 逐行加。
适用场景与完整循环见 skills [rebuild.md](../../skills/rebuild.md)。
