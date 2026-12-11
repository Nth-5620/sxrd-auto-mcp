# 03 · 流水线操作（prep → solve → refine → collect → 质检 → report）

> 本页覆盖 main / solve / refine / report 四个节点的全部选项。领域分析见 [04](04_structure_analysis.md)/[05](05_data_ins_ledger.md)，任务管理见 [06](06_projects.md)。

## 1. prep — 数据准备

```
select {option:"prep"}          # 无参数、无前置（防死锁：任何时刻可执行）
select {option:"prep", inputs:{insText:"…"}}   # 可选：把一份显式的 .ins 文本写进工作区
```

把 `<dataDir>/<name>.ins` 与 `.hkl`（含 `.hklf/.shex` 变体）拷贝到 SHELX 工作区（无任务时 `<workspace>/.crystal/cache/conn-*/tmp`；有任务时任务目录）。返回：

- `message`: `"Inputs prepared: .ins, .hkl"`（找到什么列什么；空目录为 `(no .ins/.hkl found)`）
- `result.copied`: 拷到的扩展名数组

### 1.1 ins_build — 由化学信息生成 .ins（只有 .hkl 时的正道）

用户手里常常只有仪器导出的 `.hkl`，没有 `.ins`。**不要自己手写 .ins**：`CELL`/`UNIT`/`SFAC`/`LATT`
的约定很容易错，而且错法不会立刻报错（SHELX 会给出化学式荒唐的"解"）。用这个选项把已知信息交给
确定性渲染器：

```
select {option:"ins_build", inputs:{
  spaceGroup: "P-1",                              // symmlib 的短 HM 名，如 P-1 / P21/c / Pm-3m / Fm-3m / Im-3m / C2/c
  cell:       "8.0539 6.9301 6.4618 88 97 101",   // a b c alpha beta gamma（6 个数，空格或逗号分隔）
  formula:    "C7 H5 Br O2",                       // 每个化学式单元的元素数（也接受 C7H5BrO2、C3 Co0.50 Mn0.50 N3）
  Z:          2,                                   // 每个晶胞的化学式单元数
  wavelength: 0.71073,                             // 可选，默认 Mo Kα
  temperature: 173,                                // 可选；省略则不写 TEMP
  title:      "SYNTH_A",                           // 可选，默认 <name>；不要带空格
  extra:      "BOND; LIST 6",                      // 可选，附加指令（分号或换行分隔）
  userConfirmed: true,                             // 二选一：已向用户确认过样品是什么（接续项目时可省）
  chemistrySource: "用户说：4-溴甲苯氧化，C7H5BrO2"  // 可选但强烈建议：引用用户原话
}}
```

它写出 `<dataDir>/<name>.ins`（随后 `prep` 会把它拷进工作区），返回 `ins` 全文、`derived`
（LATT / SYMM 行数 / 中心平移数 / SFAC / UNIT）与静态体检的 `warnings`。渲染器遵循的约定：

| 指令 | 规则 |
|---|---|
| `CELL` | 7 个数：波长 + a b c α β γ；占位值（a=b=c=1）会被静态体检拒绝 |
| `LATT` | 直接用该空间群在 symmlib 里的符号：**正号 = 中心对称**（SHELX 自动补反演），负号 = 非中心对称。P-1=1、P1=-1、Pm-3m=1、Fm-3m=4、Im-3m=2 |
| `SYMM` | 只写**非恒等的正当操作（det=+1）**，与 symmlib 条目一致（Pm-3m/Fm-3m 23 行、P21/c 1 行）；反演与非正当操作由 LATT 生成，重复写会导致操作数翻倍 |
| `SFAC` / `UNIT` | 顺序严格对应；`UNIT = Z × formula`，允许小数（部分占位，如 `Mn0.5`） |
| `HKLF` | 固定 `HKLF 4`（第 4/5 列是 F² 与 σ(F²)，生成器不写反射行） |

化学信息的**来源**二选一即可（接续中断的项目不该被卡住）：

1. 文件夹里已有化学来源：`.cif` 的 `_chemical_formula_sum`，或带原子行的 `.res` / `.ins` 的 `SFAC`
   —— 直接建，返回 `chemistry basis: existing chemistry in folder: …`；
2. 用户说了：传 `userConfirmed:true` + `chemistrySource:"<用户原话>"`。

两者都没有时调用被拒绝（附「去问用户」的指引）。`formula` 与既有模型的元素表不一致时**仍然成功**，
但返回 `formula differs from …` 警告——那意味着你在改元素归属，必须是有意的。

`formula` 必须包含**所有**元素（尤其重原子）。`SFAC` 缺元素是"SHELX 解出荒唐化学式"的首要原因。

**不要从文件名推化学**：仪器导出的 `250101ab_nc_0000000_1_0m.hkl` 里的 `lu` 是操作员/项目缩写，
不是镥（Lu）。`⟨|E²−1|⟩` 偏低只说明"有重原子主导散射"，不说明是哪种元素——必须问用户或查样品记录。

## 2. solve 子菜单

### 2.1 solve_xt — SHELXT（dual-space，自动定空间群，产双手解）

```
select {option:"solve_xt"}                                  # hand 缺省 auto
select {option:"solve_xt", inputs:{hand:"a"}}               # 调用方拍板手 A
select {option:"solve_xt", inputs:{hand:"b"}}               # 拍板手 B
```

| 项 | 值 |
|---|---|
| 前置 | `.ins`（**hard**） |
| 参数 | `hand`: `"a"|"b"|"auto"`，缺省 `auto` |
| 行为 | 运行真实 shelxt → 产出 `<name>_a.res`/`<name>_b.res`/`<name>.lxt` → 解析 .lxt 末尾双手对照表 → 按下述规则择手并规整为 `<name>.res`（temp 与输出目录各一份，下游分析/精修全部自动读到）→ **两手文件全部保留** |

**择手机制**（`result.handSelection` 披露）：

- `hand:"a"|"b"`：按调用方拍板，`rule:"requested via inputs.hand='a' (caller decision)"`；请求的手不在场 → 回退 auto 并如实写明两段原因（`requested hand 'b' not present in hand table; fell back to auto rule: …`）。
- `hand:"auto"`（默认）程序规则：①两手都有 Flack_x → 取 |Flack| 最小（≈0 为绝对结构正确手）；②否则取低 R1；③无指标 → 回退 A。这只是**程序默认值**：两手数据全部回传，复核化学后用 `inputs.hand` 覆盖即可（重跑一次 solve_xt 即生效）。

**回传里的双手数据**：

- `result.messages`：`[shelxt] hand table: A R1=0.247 Im-3 (C41 N4 O11 Cu2) [space group Im-3 is centrosymmetric — … Flack_x does not apply] | B R1=0.23 I23 Flack=0.49 (…) [Flack_x=0.49 is near 0.5 — … no absolute-structure information …]`；`[shelxt] selected hand B as … (hand=auto, auto rule: lower R1 (0.23)); …override with inputs.hand='a'|'b'…`
- `result.hands`: 每手 `{hand:'a'|'b', file, r1?, spaceGroup?, flackX?, formula?, notes?[…解读标注]}`
- `result.handSelection`: `{requested, picked, rule, comparisonNotes?}`；comparisonNotes 在两手化学式/空间群不同时指出（化学层面信号，指标择手不评判化学）。

**解读要点**（详见 [07_interpretation.md](07_interpretation.md) §3）：Flack≈0.5 表示该数据没有绝对结构信息，该列不构成两手间的证据；两手化学式不同说明它们是**化学上不同的模型**，指标择手不判断化学对错。

### 2.2 solve_xs — SHELXS（direct methods）

```
select {option:"solve_xs"}      # 前置 .ins（hard）
```

机制：直接法求解，输出单解 `<name>.res`。标签只描述机制（不评优劣）；方法选择由你依据数据与求解结果判断。

### 2.3 solve.collect

同 main.collect，但执行后**导航回 main**。

## 3. refine 子菜单

### 3.1 refine_n — SHELXL 精修 n 轮

```
select {option:"refine_n", inputs:{cycles:10}}                  # 默认：dataDir 副本为输入
select {option:"refine_n", inputs:{cycles:10, stay:true}}       # 留在 refine 层（迭代省跳转）
select {option:"refine_n", inputs:{cycles:10, insText:"<完整 .ins 文本>"}}   # 显式模型变体
select {option:"refine_n", inputs:{cycles:10, insPath:"<变体 .ins 绝对路径>"}} # 同上，文件形态
```

| 项 | 值 |
|---|---|
| 前置 | `.res` **或含模型原子的 .ins**（hard；后者放行 = 从已有 .ins 续跑无需先 cp 种子） |
| 参数 | `cycles`: number；`insText`/`insPath`: 显式模型输入；`stay`: boolean（true = 执行后留在当前层，不导航到 report） |

**显式模型输入**（A/B 变体、批量变体、迭代化学重建必读）：默认精修**每次都从
`<dataDir>/<name>.ins` 重拷输入**——直接改任务目录 .ins 再 refine 会被静默覆盖（真实事故：
Zn/Cu A/B 对照两轮指标四位小数一致）。要精修改过的模型，用 `insText`/`insPath` 整份传入；
防呆：任务目录 .ins 比 dataDir 新且内容不同时，默认路径会返回 `[prepare] WARNING … OVERWRITE`
止损提示。

**模型指纹回显**（核对"跑的是哪份"）：`result.messages` 的 `[model] source=…; sha1=<12位>;
<N> model atoms[; TITL="…"]` + `result.modelInput`（`{source, titl?, sfac?, hash, atomCount}`）。
A/B 对照先核对两轮 `sha1` 不同，再比较指标。

**中止语义**（失败必须响亮）：SHELXL 致命输入错误（指令行 >80 列、DELU/SIMU 误用 `">"`
范围等）会使 `message` 以 **`Refinement aborted:`** 开头并附 .lst `** … **` 错误横幅原文，
`success=false`、`abortReason` 承载错误行、**不产出 `spaceGroupHM`**（旧版曾把中止包装成
success:true 的 "Refinement converged: R1=n/a" 且把空间群误报成 P-1）。非致命警告横幅
在 `messages` 里以 `[shelxl] warnings:` 披露，不改 success。

执行前会自动补齐 .ins 缺失的 HKLF/MOLE/END（messages 里 `[preprocess] added instructions: …`
披露；轮数以 `CGLS n` 写在 HKLF 之前——SHELXL 只读数据声明前的循环控制行；**文件里若有 `ACTA`
则改写成 `L.S. n`**，因为实测 `CGLS`+`ACTA` 会让 SHELXL 报 `CGLS incompatible with ACTA` 并写
0 字节 `.res`）。CIF 不在中间轮生成（最终收结果时才补 ACTA 产 CIF）。ED 提示：CELL 波长
<0.1 Å 时 messages 给 `[ed]` 电子衍射区制提示（符号形 SFAC = X 射线因子的错误物理）。
执行后**导航到 report**（`stay:true` 除外）。

**输入 preflight**（`runcore.preflightIns`）：真正启动 SHELX 前用 `lintIns().fatal` 拦下
「实测会让 SHELX 拒收整份文件或静默丢数据」的构造（行 >80 列、`=` 续行缺前导空格、标签
>4 字符/重名、类型列非序号、ZERR/SFAC/UNIT/LATT 顺序、UNIT 个数≠SFAC、未知元素…），
回传 SHELX 会打的原始错误串，`success=false`、`abortReason` 为第一条命中。化学问题
（UNIT 是占位值、Z 可疑）不拦——交给结果与 CheckCIF。SHELXT 只按自己的要求过滤
（不需要 ZERR/HKLF/已有原子）。完整规则表见 `testbench/README.md`「INS 重写的硬约束」。

### 3.2 refine.collect

同 collectResults，执行后导航到 report。

## 4. collect — 收集产物与指标（main / solve / refine 三处同源）

```
select {option:"collect"}       # 前置 .res（suggest）
```

把 temp 的 `.res/.lst/.cif/fcf/mat/pdb` 拷回输出目录；识别 SHELXT 痕迹（.lxt/任一手 .res 比当前 .res 新）时触发双手恢复（见 §2.1；旧痕迹不会误触发）。返回 RunResult：

| 字段 | 含义 |
|---|---|
| `success` | 输出目录是否得到 .res |
| `metrics` | `{r1?, wR2?, goof?, shiftSigma?}`（来自 .lst；初解阶段可能全 n/a） |
| `atomCount` | 模型原子数（**parseIns 口径：非 Q 峰原子**） |
| `qpeakCount` | Q 峰数（单独口径，不混入 atomCount） |
| `spaceGroup` | 文件编码原文（如 `"LATT -2"`——这是 SHELX 内部码，不是空间群名） |
| `spaceGroupHM` | 识别出的权威名（如 `"I23 (#197)"`）；识别失败时缺省 |
| `products` | 产物绝对路径数组 |
| `messages` | 过程披露（`[preprocess] …`、`[shelxt] …`、`[collect] …`） |
| `hands` / `handSelection` | 仅 SHELXT 后存在（§2.1） |

## 5. squeeze — SQUEEZE 溶剂遮蔽分析

```
select {option:"squeeze"}       # 前置 .res（suggest）
```

无序溶剂遮蔽（mask→FFT→电子计数），返回 `message:"Solvent masking: <V> A^3 (<P>%), <n> voids, total electrons <N> e-"` + `result.metrics`。**数值是粗线索**（未与 PLATON/cctbx 对拍），不作定量结论依据。

## 6. checkcif — CheckCIF 在线校验（IUCr）

```
select {option:"checkcif"}      # 前置 .res（suggest）
```

生成/查找 .cif → 上传 IUCr → 摘要告警。返回 `message:"CheckCIF: A=n B=n C=n G=n (T alerts); must-fix: CODE:LEVEL, …"` + `result.metrics.checkcif`（汇总）。
**注意**：该操作把未发表结构数据经网络外发；是否调用属数据出域决策，由你/用户把握。

## 7. report_summary — 结构报告页

```
select {option:"report_summary"}        # 在 report 子菜单；前置 .res（suggest）
```

`message` = 精修指标行 + 完整周期性概览（同 structure_overview 文本）+ 统计面板（同 structure_panel 文本，无账本时为空账本口径）。`result`：`{refinement: <RunResult>, overview: <PeriodicityOverview>, panel: <面板全文>}`——报告页是"一页看全局"的聚合出口，字段语义见 [04](04_structure_analysis.md) §1 与 [05](05_data_ins_ledger.md) §2。
