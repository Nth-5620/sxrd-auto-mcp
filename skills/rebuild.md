# Skill · rebuild —— 部分模型 → 化学补全重建循环（build-out）

> **何时读**：初解模型已到手但化学上"不可发表"——芳香环 C 被误标成 S/N、劈裂原子成对出现
> （<1 Å 双位点）、金属配位球缺镜像给体、需要 A/B 元素对照（如 Zn vs Cu）——要进入
> 「合并劈裂 → 重指认 → 生成约束 → 精修 → 读 Q 峰」的迭代重建循环。
> **前置**：已完成 solve（有 `.res` 模型）；`crystal_health` READY。
> **细节查询**：wiki [04_structure_analysis.md](../docs/wiki/04_structure_analysis.md)（焦点/延拓/几何）、[03_pipeline.md](../docs/wiki/03_pipeline.md)（refine_n 显式模型输入）。

## 0. 为什么是"显式模型"循环（先读，避免最危险的坑）

**默认精修每次都从 dataDir 重拷 `<name>.ins`**——直接改任务目录里的 .ins 再 refine，改动会被
静默覆盖（真实事故：Zn→Cu A/B 对照两轮 R1 四位小数一致，对照实验悄悄变成了重复跑两遍）。
因此本循环铁律：

- **改模型必须走 `refine_n {inputs:{insText:"<完整 .ins 文本>"}}`**（或 `insPath` 指向变体文件）；
- 每轮响应的 `result.messages` 里 `[model] source=… sha1=…` 是本次实际使用的模型指纹——
  **跑之前核对它**，确认跑的是你改过的那份；
- 迭代时加 `inputs:{stay:true}` 留在 refine 层，省掉反复进出子菜单的跳转。

## 1. 体检：看清模型的化学缺陷

```
select analysis
structure_summary                          # 全局：原子/键/片段/金属组 + 键异常 anomalies
structure_overview                          # 周期性：HM 空间群 + 每胞成分；UNIT 与模型不一致会给 WARNING
structure_focus {atom:"<金属>"}             # 配位球：CN 按**对称镜像**计数（特殊位置金属的
                                            #   镜像给体不会漏，邻居行尾 [op] 标注区分镜像）
geometry_coordination {atom:"<金属>"}       # CSoM 点群（八面体无拉长 → Zn 而非 Cu 的判据）
disorder_merge                              # 合并几乎重合的劈裂位点（先看 removed 计数再决定是否采用）
```

判读要点（规则给证据，化学判断在你）：

- **CN 欠计已修**：金属在 2 次轴/镜面等特殊位置时，每个给体标签的对称镜像会计入 CN，
  `renderFocusSummary` 里同标签多镜像的行带 `[<对称操作>]` 标注；
- **误标元素**：`structure_focus` 的 `verdict.qpeakHints`/`initial.misassignment` + 键长偏差
  （如 "S" 位点键长像 C-C）→ 结合动力学散射峰高分带失真背景怀疑整批误标；
- **劈裂对**：`disorder_merge` 的规则是同元素+分数差 < 0.02；ED 数据典型劈裂对 <1 Å。

## 2. 重指认 + 合并劈裂：改 .ins

没有一键"重指认"——你产出**新的 .ins 文本**（换 SFAC 元素、删劈裂副本、保留低 U 者坐标均值、
U 取 max），然后整份喂给 refine_n。经验规则（真实 MicroED 任务沉淀）：

1. 劈裂合并：<0.95 Å 非金属对 → 保留低 U 者位置取均值、U 取 max；金属对先查是不是真双位点；
2. 吡啶 N 指认：4-pyridyl 的 N = 距环外连接点**最远**的环原子（拓扑规则比峰高可靠）；
3. OTf/CF3SO3 识别：S 且恰有 3 个 1.2–1.7 Å 的 O 邻居 + 1 个 1.6–2.0 Å 的 C 邻居；
4. 金属在特殊位置时 UNIT 每胞计数**不乘对称阶数**（structure_overview 会查 UNIT 一致性）。

## 3. 生成约束（别手写——生成器防三类真实事故）

```
select analysis → constraints_gen                       # 环 SADI（仅相邻 1-2 键）+ DELU/SIMU
                                                        #   （显式原子列表分块，每行 ≤80 列）
select ins_decision / ins_edit {op:"add", ...}          # 单条指令微调
```

手写约束的三个真实翻车点，生成器已固化规避：

| 事故 | 后果 | 生成器行为 |
|---|---|---|
| 环 SADI 加了全部两两距离（15 对） | 把环拉离真实形状 | 只约束相邻 1-2 键（n 元环 = n 对） |
| `DELU C1 > C12`（">" 按文件顺序展开） | SHELXL 直接中止 | 显式原子列表，按连通片段分块 |
| 指令行 >80 列 | SHELXL 直接中止 | 全部行 ≤80 列兜底 |

## 4. 精修变体循环（A/B 对照的正确姿势）

```
select refine → refine_n {inputs:{cycles:10, stay:true, insText:"<变体 .ins>"}}
```

- A/B 对照（如 Zn vs Cu）：只换 SFAC 元素符号与原子行元素列，两轮都用 `insText` 显式传入；
  比较前先核对两轮 `[model] sha1=` **不同**（相同 = 你跑了两遍同一个模型）；
- `message` 以 `Refinement aborted:` 开头 = SHELXL 拒绝了输入（.lst 错误横幅原文附在后面，
  常见就是上面三类格式事故）——修 .ins 再来，而不是当成"精修了但模型为空"；
- ED 数据（CELL 波长 <0.1 Å）GooF≪1 且 R1 高是 σ 偏大的正常组合，看 R1/wR2 即可
  （server 会在 `[metrics]` 提示；物理正确性上请用 ED 散射因子（如 Peng 1999）写 SFAC
  系数行，符号形 SFAC 会让 SHELXL 静默套 X 射线因子）。

## 5. 读 Q 峰 → 下一轮补全

每轮精修后 `structure_focus`（近邻 Q 峰 + `verdict.qpeakHints`）→ 决定补原子/劈裂/忽略 →
把决定写进下一份 `insText` → 回第 4 步。收敛判据：指标稳定、无该补未补的 Q 峰、
`structure_summary` 无 severe 键异常。

## 6. 收尾

```
select task_finish {inputs:{notes:"<重建决策链 + 陷阱>", status:"converged"}}
crystal_workspace {"action":"backup","label":"rebuild-R1_<值>"}
```

- 每个变体的最终 .ins 想留档：把文本写进任务 `notes`（task_notes）或用 backup 快照；
- 跨窗口续跑：工作区 README 的进度区 + `crystal_debug {action:"report"}`（若开着 debug）。
