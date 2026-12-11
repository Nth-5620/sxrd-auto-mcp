# 49 · MCP 交互设计评估——基于完整会话转录的证据审查（只读，未改程序）

> 2026-09-11 自 `docs/` 迁移至 `docs/archive/`（`docs/` 现为面向 LLM 的操作手册 wiki，见 `docs/wiki/00_index.md`）。
>
> **评估日期**：2026-09-11。**评估对象**：crystal-mcp 首次全流程会话转录 [`../.crystal-test/transcripts/session-2026-09-11T04-02-22.md`](../../.crystal-test/transcripts/session-2026-09-11T04-02-22.md)（1016 行/186KB，22 个 JSON-RPC 请求，HNO3_auto 原始数据 → SHELXT 求解 → 领域分析 → 报告 → 退出）。文中所引行号均指该转录文件。
> **评估性质**：只读审查，回应两个用户关切——①「引导过强」；②「程序产出了太多基于数值阈值判断的断言而非纯数据，可能误导 LLM 或扭曲其判断」，并回答「LLM 能否凭这些语义化输出对周期性结构建立正确概念」。
> **档案编号延续** crystal-plugin docs 系列（00–48）；本档案起存放于 crystal-mcp/docs/（被评估程序与转录均在水晶 MCP 仓库内）。

---

## 0. 一句话结论

**管道是好的，内容设计有系统性偏差。** 协议治理（硬门禁/稳定 option id/必填拦截/坐标级证据/双手解披露）在转录中全部按设计运转；但输出内容把**治理、观点、数据混在同类文本里**——程序频繁替 LLM 下结论（含祈使句式指令），且**周期性全局信息几乎完全缺位**，LLM 只能建立"分子团簇"式的错误心智模型。用户的两项怀疑均被转录证实，并找到更具体的危险案例。

---

## 1. 测试概况与局限

| 项 | 值 |
|---|---|
| 驱动方 | 规则化策略驱动器（`scripts/session-driver.ts`），扮演 LLM |
| 信息位 | 与真实 agent 完全相同：只凭程序回传文本决策 |
| 会话流 | show → prep → solve_xt → collect → analysis(6 项) → report → log → exit(-2)，共 22 请求 |
| 机器耗时 | 全程秒级（最慢单次 = SHELXT 求解 ~15s） |

**局限（重要）**：driver 的"决策"是预先写死的规则，本转录证明的是**信息通路与治理机制**工作正常，**不能证明真实 LLM 的消化表现**。真实 LLM-in-loop 测试是后续独立步骤（待用户批准接模型后做）。此外 driver 自身也是被评估对象之一：它的决策依据文本出现了"学舌"现象（见 §2.3）。

---

## 2. 「引导过强」——证实，分三层，第三层最危险

### 2.1 服务器级：instructions 教学式预设路线（L44）

每次握手，server 向 LLM 下发 715 字符使用说明，其中：

> "…the typical route is prep -> solve (solve_xs/solve_xt) -> refine -> collect -> squeeze -> checkcif…"

这是把 OLEX2 GUI 工作流意识形态写进**每个会话的元指令**。"RECOMMENDED…Preferred over index" 在 instructions、工具 description、参数 description 三处重复。

### 2.2 菜单标签携带晶体学观点（L328）

```
solve_xt — SHELXT (auto space group, generally best) — dual-space
solve_xs — SHELXS (direct methods, small molecule) — classic
```

"generally best" 与 "small molecule" 是**可争议的领域判断**而非机制事实——本例恰是 77 原子 MOF 用 SHELXT 解出；"small molecule" 标签对 solve_xs 构成误导。

### 2.3 实证：观点注入的传导链（L262）

driver 决策点原文复述了菜单标签：

> "决策: 进入 solve 子菜单；子菜单里 solve_xt（dual-space，auto space group）**通常最佳**，优先选它"

"通常最佳"的源头就是 L328 的 "generally best"。这演示了完整的传导链：**程序的标签 → 被当成 LLM 的"推理"写进决策依据**。规则化 driver 学舌得生硬，真实 LLM 会学得更自然、更难察觉。

### 2.4 需要公平区分：治理 ≠ 引导

以下设计在转录中运转良好，是**真价值**，不应随"去引导"一起被清除：

| 设计 | 转录证据 |
|---|---|
| 硬门禁必填参数拦截 | 缺 `atom` 调 structure_focus 当场被拦（"Missing required parameter(s): atom"） |
| main 层仅导航不执行 | solve 返回 "Navigation only…"（L303），消除重复执行 |
| 稳定 option id 主路径 | 22 次调用零次 id 漂移/歧义 |
| 产物新鲜度幂等 | solve_xs → solve_xt 同 temp 切换互不污染 |
| 会话干净退出 | 元操作 -2 返回 "Session ended" |

**问题不是治理存在，而是治理（流程不变量）、观点（哪个方法更好/哪个接触不算键）、数据（测量值）三者没有分层，混进同一批文本。**

---

## 3. 「程序替 LLM 总结是危险的」——证实，四个具体危险案例（按危险度排序）

### 3.1 `template_match`：负断言 + 疑似误标，且不可审计（L739）

> "Templates: (no metal-cluster SBU matched); Substituents: **hydroxyl(0.70)**, aliphatic-carbon(0.88), aliphatic-carbon(0.75), aliphatic-carbon(0.54)"

双层问题：

1. "(no SBU matched)" 是对**仅 14 个模板的库**做的否定性断言，但不披露库内容与不匹配原因——LLM 无法区分「结构里没有 SBU」和「模型不完整/库未覆盖」。对这个 Cu-MOF，真相是后者（SHELXT 初解模型不完整）。
2. `hydroxyl(0.70)` 出现在明明以羧基配体为主的框架上，几乎可断定为不完整模型导致的误标。LLM 若采信会建立"配体带羟基"的错误化学图像，**且输出里没有任何线索提示它该怀疑**。

### 3.2 `structure_focus`：祈使句混入数据通道

> "…is a weak (vdW) non-bonded contact — possible solvent… **do NOT count as a bond.**"

问题：①vdW 阈值分类以指令形式下发，且**不给阈值出处**（2.87Å 对照什么截断？）；②"possible solvent" + "likely solvent/residual" 双重断言超出证据强度；③2.87Å 的 Cu···C 在部分结构中是有意义的相互作用，一句 "do NOT" 把问题关死。而同一条响应的 `clusterSphere` 已给出全部原始距离（2.87/2.88/3.10Å）——**数据足以让 LLM 自行判断，断言是纯多余干预**。

### 3.3 双手解披露中的「Flack 陷阱」

solve_xt 择手披露（L382-389）整体是亮点（双手数据 + 理由 + 双文件保留），但存在两处缺陷：

1. `B … I23 Flack=0.49` 未提示 **I23 为中心对称空间群、Flack x 在此无意义**（0.49≈随机值）——不懂行的 LLM 可能拿它做文章；
2. 程序按 "lower R1" 自行择手，该策略从未征询 LLM——两手化学式不同（C41N4O11Cu2 vs C33N12O11Cu2）这一强信号只躺在对照表里，程序决策与化学复核的权责边界未声明。

### 3.4 同一响应内互相矛盾的计数（L904）

```
Refinement: R1=n/a wR2=n/a GooF=n/a (38 atoms, LATT -2sg)
=== Structure: sg=LATT -2  a=26.74 … ===
Atoms: 31 (Q peak: 0)  Bonds: 36
```

38 = collectResults 行正则计数（会把 CELL 行也计入），31 = analyzeStructure 计数。两套口径、零解释，附带 "LATT -2sg" 格式粘连。LLM 只能在无提示下硬选一个信。

### 3.5 输出字段三分类总表（本次转录所见）

| 类别 | 字段/文本 | 评价 |
|---|---|---|
| **纯数据（应保留/推广）** | 焦点 neighbors/clusterSphere 的 id/frac/cart/dist/op；cell 参数；hands 对照表原始值；hkl_health 的 n/meanF/min-maxF；disorder_merge 的 original/merged/removed 计数 | 合格 |
| **阈值判定伪装成事实（危险）** | "bestPointGroup C2, confidence 0.776"（csomByGroup 原始数据明明就在旁边）；"CN=3"（键/接触已先被阈值分类）；"weak-contact/possible solvent"；"(no SBU matched)"；"hydroxyl(0.70)"；"selected hand B" | 需 provenance 化或降级为可忽略的 verdict 通道 |
| **祈使句（最危险）** | "do NOT count as a bond" | 应彻底移出数据通道 |

---

## 4. 「LLM 能否建立周期性概念」——局部能，全局不能

### 4.1 局部概念：合格

焦点分析输出 frac+cart+dist+对称操作码（`"op": "y-1"`/`"sym-equivalent"`），PBC 最近镜像坐标自洽（cart 复算距离 = dist）。桨轮簇 CU01–CU02 2.67Å 正确呈现，CSoM 按点群给全（csomByGroup）。**做局部配位化学判断，数据充分。**

### 4.2 全局周期性概念：系统性缺失

LLM 从头到尾没有获得任何能建立「这是无限周期骨架」的信息：

1. **"LATT -2" 不是空间群名**——是 SHELX 内部编码（-2 = 中心对称+面心？LLM 无从知晓）。讽刺的是 .lxt 原文有权威 HM 名（Im-3/I23），却未进入任何结构输出。晶体系统、点阵类型不可得。
2. **"Atoms: 31" 从未标注是不对称单元**。对每胞数百原子的 3D 框架，"Atoms: 31, Bonds: 36" 诱导「31 原子的分子」心智模型——对 MOF 是化学上根本性的错误图像。周期性只隐含在 op 字段里，无一处解释 op 语义，更无对称操作列表。
3. **全局摘要无晶胞角度**（alpha/beta/gamma 只藏在 focus.env.cell），"a=b=c=26.74" 无法区分立方/四方。
4. 无每胞成分、Z′、对称展开连接性——网络的三维连通性在任何输出中都推不出来。

### 4.3 背景与判断

这是 docs/45-47（crystal-plugin）有意为之的摆动：全局层曾把平面苯环系统性误报为 boat/chair（噪声），于是被"降级为统计面板"。**钟摆从「错误的全局断言」荡到了「几乎没有全局图像」**，周期性概念恰好落在缺口上。修复方向不是回到旧全局层，而是补一个*正确的*全局中间层（见 §6.3）。

---

## 5. 次要发现（低危，记录备查）

| # | 发现 | 位置 |
|---|---|---|
| 1 | 同一摘要字符串在单条响应中重复 3–4 份（result.message / result.summary / result.messages[] / 顶层 message）；focus 响应 4KB+ 中实际信息约 1/3——token 浪费直接变成注意力稀释 | L620-690、L904 |
| 2 | `show` 携带粘性 `lastResult`：solve 子菜单的 show 混着上一动作的 `success:false "Navigation only…"`，旧状态污染新视角 | L328 |
| 3 | 流程路线编号混乱：`3. squeeze — 5. …`、`6. report — 0. Report`——flow.step 与标签手写序号互相打架 | L155-170（main 菜单文本） |
| 4 | `maxIndex hkl=(0,6,0)` 语义不明（F 最大的反射？索引最大值？6 对该晶胞明显非衍射上限）——"看似数据、实则无法解读"的坏例子 | L779 |
| 5 | 主菜单 id 解析曾把 meta 行 "Already" 当选项（driver 侧已修） | driver 脚本 |
| 6 | prep 返回 `messages: [".ins", ".hkl"]` 与 message 重复，信息量近零 | L205-216 |

---

## 6. 改造方向（按用户哲学「程序只产数据」，未动手，待批准）

1. **输出分层（P0）**：`data`（测量值 + 全部候选 + 规则参数与阈值出处）与 `verdict`（程序观点，schema 级独立通道，LLM 可整体忽略）彻底分离；每个分类附 **provenance**（如 "2.87Å vs Cu+C vdW 和+0.4 → weak-contact"，规则名+阈值数值），让 LLM 能重算而非采信。
2. **祈使句清出数据通道（P0）**："do NOT…" 改为规则陈述；solve_xt 择手参数化（`inputs.hand: 'a'|'b'|'auto'`），程序给数据+默认值，LLM 拍板；对中心对称空间群自动屏蔽/标注 Flack 列。
3. **补周期性数据块（P0）**：全局摘要显式标注「不对称单元」、给 HM 空间群名（.lxt 里现成）、对称操作列表、晶胞角度与晶系、每胞成分/Z′；（P1，可选）对称展开后的连接性摘要——修复钟摆缺口而非回到旧全局层。
4. **标签去评价化（P1）**：solve_xt/solve_xs 标签只写机制事实（"dual-space, determines SG" / "direct methods"），删 "generally best"/"small molecule"；instructions 只描述能力与不变量，不教学路线。
5. **响应瘦身（P1）**：语义摘要单通道输出；`show` 不携带 `lastResult`；修复流程编号。
6. **真实 LLM-in-loop 测试（P1，需用户批准接模型）**：本转录的规则化 driver 无法回答"真实 LLM 会不会采信 hydroxyl(0.70)"——这是检验 §3 改造成效的唯一标准。

---

## 7. 一句话总评

**这次测试买到的是"地图"而非"结论"**：它证明了 crystal_menu 的治理骨架（门禁/稳定 id/证据坐标）配得上 MCP 化，也精确暴露了"程序的话说太多、结构的话说太少"这一对偏差——程序该闭嘴的地方（分类断言、祈使句）它在喧宾夺主，程序该开口的地方（周期性、空间群、不对称单元）它一片沉默。§6 的分层改造是把话语权还给 LLM、把缺席数据补给 LLM 的最小路径。
