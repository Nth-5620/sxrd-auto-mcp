# 07 · 解读手册：概念词典、verdict 规则表、已知边界

> 给不了解晶体学的 LLM 的最小语义底座 + 全部规则分类的出处总表 + 程序的诚实边界。回传数据永远比本手册的任何解释更权威。

## 1. 文件类型

| 后缀 | 是什么 | 谁产出 |
|---|---|---|
| `.ins` | 求解/精修输入（晶胞+对称+原子模型+指令） | 你/上游提供；prep 拷入工作区 |
| `.hkl` | 衍射强度数据（h k l F σ 每行一个反射） | 你/上游提供 |
| `.res` | 求解/精修**输出模型**（格式同 .ins，原子坐标是解出来的） | SHELXT/SHELXS/SHELXL |
| `.lst` | 运行日志（R1/wR2/GooF 等指标在这里） | SHELX |
| `.cif` | 结晶学发表格式（最终产品） | collect 时按需（补 ACTA）生成 |
| `.lxt` | SHELXT 求解日志，**末尾有双手对照表**（R1/Rweak/空间群/Flack_x/化学式） | SHELXT |
| `<name>_a.res` / `_b.res` | SHELXT 的双手解（对映/不同空间群候选），全部保留供复核 | SHELXT |

## 2. 概念词典（回传字段对应的晶体学含义）

| 概念 | 一句话解释 | 在回传里的样子 |
|---|---|---|
| 晶胞 (cell) | 晶体的最小重复单元；a,b,c 边长 + α,β,γ 夹角，体积 V | `cell:{a,b,c,alpha,beta,gamma,volume}` |
| 不对称单元 (asymmetric unit) | 用对称操作能生成全胞的**最小原子集合**；模型文件里就是它 | 一切 `Atoms: N`（除非标注全胞） |
| 空间群 (space group) | 对称操作的完整集合；HM 名（如 `I23`）是权威名，`LATT -2` 只是 SHELX 内部编码（-2=体心+非中心对称记号），**两者不是一回事** | `spaceGroupHM:"I23 (#197)"`，识别失败回退 `"LATT -2"` |
| 对称操作 (symops) | 生成全胞的变换（如 `-x,-y,z`），LATT 中心平移（如体心 `1/2,1/2,1/2`）额外再乘一份 | `overview.spaceGroup.symops / centeringTranslations` |
| Q 峰 (Q peak) | 差值傅里叶图上的残余电子密度，**不是已确认的原子**；可能是缺失原子/无序组分/溶剂/噪声 | `isQpeak:true`；单独计数 `qpeakCount`，不混入 atomCount |
| 无序/PART | 一个原子占据多个相近位置（各占一部分），用 PART 编号分组；几乎重合的拆分位点（<0.02 frac）是同一物理位点的"分身" | `part` 字段；`disorder_merge` 报告可归并数 |
| sof 占率 | 原子占据率 0–1（特殊位置会有 10.x 编码，程序已解码） | `sof` 字段 |
| PBC 最近镜像 | 周期边界下两原子间的最短距离要考虑相邻晶胞平移副本；回传的 frac/cart/dist 三者自洽（同一镜像） | 邻居按镜像枚举：`op` 是生成该镜像的对称操作表达式（恒等=`"sym-equivalent"`，如 `"-x,y,-z"`）；CN 按镜像计数（特殊位置金属的镜像给体不漏计） |
| 配位 (coordination) / CN | 金属周围直接键连的原子数与其排布 | focus.env.neighbors / `cn`；coordination.bestPointGroup（CSoM 点群） |
| 桨轮 (paddlewheel) | Cu₂(羧基)₄ 双核结构单元，Cu–Cu≈2.6–2.7Å | focus.env.metalBonds；complexes kind='cluster' |
| SBU / MOF | 金属簇次级构筑单元 / 金属有机框架（**无限周期骨架**，不是分子） | template_match；structure_overview 的周期性块 |
| R1 / wR2 / GooF | 精优质量指标（小好）；初解阶段常为 n/a | `metrics` |
| Flack x | 绝对结构参数：≈0 正确手、≈1 反对手、**≈0.5 数据无绝对结构信息（随机值）** | hands[].flackX + notes |
| 双手解 (hands) | SHELXT 对非中心对称结构给出的两个候选模型（可对映、可不同空间群、可化学式不同） | solve_xt 的 hands/handSelection |
| dual-space / direct methods | SHELXT 与 SHELXS 的求解算法名（标签只写机制，不评优劣） | solve_xt / solve_xs |
| SQUEEZE | 把无序溶剂区域的电子密度遮蔽掉再精修的做法 | squeeze 菜单项 |
| CheckCIF | IUCr 官方 CIF 校验服务（A/B/C/G 告警等级，A/B 级通常必须处理） | checkcif 菜单项 |

## 3. verdict 规则总表（每个分类的出处）

程序产生的每一个规则分类都同时给 `rule`（规则名）与 `threshold`（实际数值）。汇总如下，便于整体复核：

| 分类 | 规则 | 阈值 |
|---|---|---|
| 成键 vs 弱接触 vs 分离 | `contactClass` | bonded ≤ 共价半径和×1.25+0.2；weak ≤ vdW 半径和+0.5；超出=separated。**键与否不由程序裁决** |
| 缺失配体候选 | 配位可达域内有 Q 峰 | reach = 配位截断+0.6Å（金属 2.6 / 非金属 1.9） |
| 配位球严重不完整 | 金属 CN<2 且附近有 Q 峰 | CN < 2 → severe |
| 翻转/构象无序候选 | 同元素、互距 0.9–3.0Å、到焦点半径差 <1.2Å、向量夹角 <40° | 四条同时满足 |
| 环芳香性 | 6 元 + 全碳 + 平面 + C6 对称 + 键长均一的加权分 | `aromaticConfidence` 0–1 |
| 键长异常 | vs 理想键长表相对偏差 | >15% suspicious，>25% severe |
| 金属聚簇 | 无序归并后 M–M < 3.0Å（并查集） | 距离截断 |
| 金属簇模板 | ≥4 同元素金属 vs Zr6/Ce12/Zr8/CdZn 模板 CShM 匹配 | 模板自带 threshold |
| 配位点群推选 | CSoM 距离 argmin（全表在 `csomByGroup` 可复核） | — |
| Q 峰元素粗判 | 距离规则 | <2.3Å → O/N/C；>2.5Å → 溶剂区轻原子 |
| 择手（auto） | ①双手有 Flack → |Flack|→0；②否则低 R1；③回退 A | 见 hands[].notes |
| Flack 解读 | Flack≈0.5（±0.15）无绝对结构信息；中心对称群 Flack 不适用 | symmlib 表查证 |
| 空间群识别 | LATT+SYMM → 群闭包 → symmlib（461 群）签名匹配 | 匹配不到→null，不硬编 |
| UNIT 占位值备注 | 各元素计数全相等 | 真实化学式几乎不会等量 |
| UNIT 一致性（structure_overview） | UNIT 计数 < 模型 ASU 计数 → 必错告警；UNIT 总数 == ASU 数而空间群 >1 操作 → "UNIT 是全胞计数"提示（特殊位置原子不乘对称阶数） | 仅符号形 SFAC（元素序列）可查；系数形跳过 |
| 精修中止判定（refine_n） | .lst 有 `** … **` 错误横幅且 0 个 "Least-squares cycle" → `success=false` + `Refinement aborted: <横幅原文>`；有圈时横幅降级为 `[shelxl] warnings:` | 仅 SHELXL 运行启用 |
| 指标组合提示（collect/refine） | GooF<0.6 且 R1>0.15 → 提示"σ 偏大（ED 数据常见），看 R1/wR2" | `[metrics]` 消息 |
| ED 区制提示 | CELL 波长 <0.1 Å → 提示符号形 SFAC 用的是 X 射线因子（电子衍射错误物理），建议 Peng 1999 / Doyle-Turner 系数行 | `[ed]` 消息 |

## 4. 已知边界与坑（诚实声明）

1. **原子计数永远是不对称单元口径**。`atomCount` 排除 Q 峰（`qpeakCount` 单列）。想知全胞：`structure_overview.cellContent`（成分）或 `symmetry_expand`（坐标）。
2. **初解模型通常不完整**：`.res` 只有部分原子，取代基/配体识别可能误标（真实案例：BTB 羧基配体被认成 `hydroxyl(0.70)`）。凡 verdict 与几何常识冲突，以 `result` 里的键长/坐标重算为准。
3. **`matched 0` ≠ 不存在 SBU**：模板库只有 4 个金属簇模板（Zr6/Ce12/Zr8/CdZn），不匹配可能只是库未覆盖。
4. **ins_decision / ins_edit 不落盘**：只返回生成的 INS 文本，不改写 .ins、不影响后续 refine。判断模型真实指令状态以 `ins_edit op:"list"` 为准。
5. **disorder_merge 是干跑**：只报告归并潜力，不改文件；无序归并已内建于焦点/聚类分析路径。
6. **checkcif 外发数据**：明文 HTTP 上传 IUCr；是否调用属出域决策。
7. **squeeze 数值是粗线索**：体积/电子数未与权威实现对拍，不作定量结论。
8. **两手化学式不同是化学信号**：指标择手（低 R1/Flack）不评判化学对错；复核化学式/空间群后用 `inputs.hand` 拍板。
9. **`LATT n` 是编码不是空间群名**：一切出口优先给 HM 名；仅当识别失败（如无 SYMM 的最小文件）才回退编码并如实标注 "not identified"。
10. **标签不含优劣评价**：solve_xt/solve_xs 等标签只写机制事实；方法好坏的判断是你的职责。
11. **全局环枚举是启发式**：structure_summary 的 fragments(ring) 可能混入配位环误判；结构性结论优先走焦点层（focus/extend）+ 账本采信。
12. **不建任务也能跑全流程**，但账本类功能（structure_panel/mark_fragment/task_finish）必须有活动任务。
