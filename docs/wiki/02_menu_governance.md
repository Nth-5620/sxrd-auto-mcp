# 02 · 菜单治理（节点、门禁、导航）

> crystal_menu 是"披露式层级菜单"：每层只暴露当前可做的事。本页说明层间关系、门禁语义与导航副作用。

## 1. 节点图

```
main ──┬─ solve   (子菜单：solve_xt / solve_xs / collect)
       ├─ refine  (子菜单：refine_n / collect)      ──> 执行后跳到 report
       ├─ analysis(子菜单：16 个领域分析项)          [各项目自带前置]
       ├─ report  (子菜单：report_summary)
       └─ project (子菜单：project_new / project_list / task_switch / task_notes / past_notes / task_finish)

solve.collect 执行后回到 main；refine.refine_n / refine.collect 执行后跳到 report。
```

进入子菜单的方式：`select option:"solve"` 等**导航项**——它们本身不执行领域操作（message 为 `Navigation only: …`），只把 `node` 切到子层。`select index:0`（或 `option` 缺省时 `index:0`）沿导航栈返回上级。

## 2. 主菜单项与流程步序（flow.step）

| option | 名称 | 前置 | 门禁 | step |
|---|---|---|---|---|
| `prep` | 数据准备（拷 .ins/.hkl 进工作区） | 无 | suggest | 1 |
| `solve` | →solve 子菜单 | .ins 存在 | **hard** | 2 |
| `refine` | →refine 子菜单 | .res 存在 | **hard** | 3 |
| `collect` | 收集产物+读指标 | .res 存在 | suggest | 4 |
| `squeeze` | SQUEEZE 溶剂遮蔽分析 | .res 存在 | suggest | 5 |
| `checkcif` | CheckCIF 在线校验（IUCr） | .res 存在 | suggest | 6 |
| `analysis` | →analysis 子菜单 | .res 存在 | suggest | 7 |
| `report` | →report 子菜单 | .res 存在 | suggest | 8 |
| `project` | →project 子菜单 | 无 | suggest | 9 |

菜单项 id 集合固定；`flow.step` 只决定 `show` 里 Flow route 的展示顺序。序号（正整数 index）按"当前可见项"从 1 重排，**不是** step——所以永远优先用 option id。

## 3. 门禁语义

| 门禁 | 前置未满足时 | 看得见吗 | 执行吗 |
|---|---|---|---|
| **hard**（solve/refine/solve_xt/solve_xs/refine_n） | select 返回 `error:"Prerequisite unmet: …"` | 从 show 的可执行列表中隐藏 | 不执行 |
| **suggest**（其余全部） | select 返回 `warning:"(suggested step, prerequisite unmet but skipped) …"`，正常执行 | 可见 | 执行 |

前置是**文件证据**：`.ins` / `.hkl` / `.res` 是否存在于当前作用域的数据目录或 temp（活动任务时=任务目录）。硬门禁项在 show 文本里标 `[hard gate]`，suggest 标 `[suggest]`。

## 4. 元操作（index 负数）

| index | id | 行为 |
|---|---|---|
| `-1` | save | 立即执行一次 collectResults 并把产物拷到输出目录；返回 `result:{products:[路径]}` |
| `-2` | exit | 返回 `{result:{exit:true}}` + `message:"Session ended…"`；此后应停止驱动 |
| `0` | back | 沿导航栈返回上级；已在 main 时返回 `message:"…Already at root menu…"`（show 文本） |

## 5. show 输出文本结构

```
Crystal solve disclosure main menu — select a mechanism action      ← 层标题
Flow: 1 prepare data → 2 solve → 3 refine → 4 collect. …            ← 层披露（不变量说明）
Flow route (by process step, use the "option" id below to select):
  1. prep — Prepare data (copy .ins/.hkl to workspace) [suggest]    ← 全量项 + step + 门禁标注
  2. solve — Structure solution (…) — enter submenu [hard gate]
  …
Currently executable (index is a position hint; prefer option id):
   1: prep — Prepare data …                                          ← 当前真正可执行的项 + 位置序号
   2: solve [hand] — …                                               ← [hand]=该项有参数名列表
Meta actions:
  -1: save — Save product snapshot …
  -2: exit — End session …
  0: Back to parent menu / 0: Already at root menu (no parent)
```

要点：
- **Flow route 列全量项**（含 hard 未解锁项，便于规划）；**Currently executable 只列可执行项**。hard 项未解锁时两者不一致是正常的。
- `visibleOptions` 数组（`{option,index}`）与 Currently executable 一致；正整数 index 只在这里有效。

## 6. 导航副作用速查（select 执行后你在哪一层）

| 执行的 option | 执行后 node |
|---|---|
| main.prep / collect / squeeze / checkcif | main（原地） |
| main.solve / analysis / report / project | 对应子菜单 |
| solve.solve_xt / solve_xs | solve（原地） |
| solve.collect | **main**（显式跳回） |
| refine.refine_n / refine.collect | **report** |
| report.report_summary | report（原地） |
| analysis.* 全部 | analysis（原地） |
| project.* 全部 | project（原地） |
| index 0 | 导航栈上一级 |

导航栈在进入子层时压入父层；重复进入同一子层不会重复压栈。跨层不能直选（option 只在当前层解析）。

## 7. 操作审计

每次 show/select/perceive/log 都追加进会话历史；`action:"log"` 全量返回。审计里的 `result` 字段是该次调用的 message 摘要，`error` 记录失败原因。审计只在内存（连接级）；跨会话持久化见 [06_projects.md](06_projects.md)。
