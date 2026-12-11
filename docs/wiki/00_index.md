# 00 · 索引与快速上手

> **读者**：驱动本 server 的 LLM agent。本手册描述 server 的全部操作、返回结构与解读规则；不考虑人类 GUI 用户。
> **版本基线**：2026-09-11（docs/50 改造后；0.5.0 分叉时内容未变）。所有 option id、参数名、返回字段均以本手册为准；与旧转录/旧文档冲突时以本手册为准。
> **注意**：工具名与 option id 保持 `crystal_*` 前缀（协议契约，不随产品更名为 sxrd-auto-mcp 改动）。
> 面向**维护者**的 MCP 规范符合性评估与改进清单在 `docs/MCP-COMPLIANCE-BACKLOG.md`（非 LLM 手册，无需 `crystal_docs` 读取）。

---

## 1. 这个 server 是什么

crystal-mcp 通过单一 MCP 工具 **`crystal_menu`** 驱动一套无头单晶结构解析流水线（真实 SHELX 二进制 + 纯 TS 领域分析器）。你（LLM）的工作方式是：

```
读菜单（show）→ 决策 → select 执行 → 读回传数据 → 再决策 …
```

程序提供两类东西：
- **机制**：数据准备、SHELXT/SHELXS 求解、SHELXL 精修、产物收集、SQUEEZE、CheckCIF；
- **领域分析**：周期性概览、四级结构解析、原子焦点/延拓、配位对称性、无序、INS 指令、数据体检、对称展开、模板匹配、标注账本。

程序**不替你做化学判断**：所有规则分类走 `verdict` 通道并附规则+阈值出处（见 [01_tool_contract.md](01_tool_contract.md) §4）。

## 2. 黄金法则（先读这 10 条）

1. **一切经 `crystal_menu`**：`show` 看菜单、`select` 执行、`perceive` 看当前层披露、`log` 查审计。
2. **永远用 `option` 字符串 id 选择**（如 `"prep"`、`"structure_focus"`）；整数 `index` 只是位置提示，会随前置条件漂移。`0`=返回上级，`-1`=存快照，`-2`=结束会话。
3. **硬门禁（hard gate）会被拒绝**：缺前置文件时执行直接返回 `error`；建议门禁（suggest）跳过前置时返回 `warning` 但仍执行。
4. **回传分三层**：`message` 是单行摘要；`result` 是数据通道（坐标/距离/表格——解释结构靠它）；`verdict` 是程序观点（可整体忽略）。`message` 不会在 `result` 里重复。
5. **分清"不对称单元"和"全胞"**：模型文件（.res/.ins）里是你所见原子总数的**不对称单元**，不是晶胞全部原子。任何 `Atoms: N` 都是不对称单元口径，除非字段名另有说明。
6. **verdict 可疑时重算**：分类标注可能因初解模型不完整而误标（典型案例：羧基 O 被认成 hydroxyl）。坐标和距离永远在 `result` 里，直接复核。
7. **出错就 `show` 重试**：无效 id / 越界 index / 缺必填参数 / 硬门禁未满足都返回 `{error}`，错误文本以 `available:` 列出合法值。
8. **会话状态绑定在连接上**：当前菜单层、导航栈、活动任务、审计历史都持续到 `-2` 或断开；任务切换后所有文件操作都在该任务目录内。
9. **首调用读 `startup` 自检**：每个连接第一次调用，返回带 `startup` 字段（bin 依赖/工作区/数据状态）；`ok:false` 按其 `guidance` 走（`crystal_config` 修配置 → `crystal_health` 复检；操作手册 skills/environment-setup.md）。
10. **文档三层按需自取**：本 wiki=参考手册（查字段/规则）；`skills/`=操作手册（新数据 [new-dataset](../../skills/new-dataset.md)、缺件 [environment-setup](../../skills/environment-setup.md)、化学重建循环 [rebuild](../../skills/rebuild.md)、续跑 [resume-session](../../skills/resume-session.md)）；`examples/`=真实数据实例。用 `crystal_docs` 工具读取——startup 的 `docs.whenToRead` 会告诉你什么情境读哪篇。

## 3. 最小可用闭环（新数据 → 初解 → 摘要）

```
select prep                        # 把 .ins/.hkl 拷进 SHELX 工作区
select solve                       # 进入 solve 子菜单（导航）
select solve_xt                    # SHELXT 求解；双手解数据全量回传
                                   #   （可选 inputs:{hand:"a"|"b"|"auto"}，默认 auto=程序规则给默认值）
select collect                     # 收集 .res/.lst 等产物并读指标
select analysis                    # 进入领域分析子菜单（导航）
select structure_overview          # 周期性全局数据块（HM 空间群/对称操作/每胞成分）
select structure_focus {atom:...}  # 焦点原子局部环境（金属配位球+簇球）
select structure_extend {atom:...} # 焦点所属完整化学片段
```

多任务/经验沉淀见 [06_projects.md](06_projects.md)；操作后回传的完整字段参考见各功能页。

## 4. 页面地图

| 页面 | 内容 |
|---|---|
| [01_tool_contract.md](01_tool_contract.md) | 调用契约：四个 action、参数、响应信封、error/warning 语义、会话模型 |
| [02_menu_governance.md](02_menu_governance.md) | 菜单治理：节点图、hard/suggest 门禁、元操作、导航副作用、show 文本解读 |
| [03_pipeline.md](03_pipeline.md) | 主菜单与求解/精修/收集/质检/报告逐项参考（RunResult 字段表、SHELXT 双手机制） |
| [04_structure_analysis.md](04_structure_analysis.md) | 领域分析（结构类）：overview / summary / query / focus / extend / geometry / disorder / symmetry / template / constraints_gen |
| [05_data_ins_ledger.md](05_data_ins_ledger.md) | 领域分析（数据与建模）：hkl_health / panel / 标注账本 / ins_decision / ins_edit |
| [06_projects.md](06_projects.md) | 项目/任务隔离、笔记、经验检索、存储布局 |
| [07_interpretation.md](07_interpretation.md) | 解读手册：晶体学概念词典、verdict 规则总表、计数口径、已知边界与坑 |
| [08_workspace_and_doctor.md](08_workspace_and_doctor.md) | 运行环境契约：`.crystal/` 工作区布局、README 双区、startup 自检、config.json、会话日志、crystal_health/config/workspace/docs 四工具 |

## 5. 一段最小调用示例（线协议层）

```json
→ {"jsonrpc":"2.0","id":5,"method":"tools/call",
   "params":{"name":"crystal_menu",
             "arguments":{"action":"select","option":"structure_focus",
                          "inputs":{"atom":"CU1A","mode":"initial"}}}}
← {"jsonrpc":"2.0","id":5,
   "result":{"content":[{"type":"text","text":"{ node, option, index, message, result, verdict }"}]}}
```

`content[0].text` 是 JSON 字符串，解析后即 [01_tool_contract.md](01_tool_contract.md) §3 的响应信封。
