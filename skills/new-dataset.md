# Skill · new-dataset —— 新数据从头解一个晶体

> **何时读**：拿到一份新数据（.ins/.hkl，或已解过的 .res），要在当前工作区从头走一遍。
> **前置**：`crystal_health` 为 READY（缺件先读 [environment-setup.md](environment-setup.md)）。
> **细节查询**：菜单逐项定义见 wiki [03_pipeline.md](../docs/wiki/03_pipeline.md)（主流程）与 [04](../docs/wiki/04_structure_analysis.md)/[05](../docs/wiki/05_data_ins_ledger.md)（领域分析）。

## 1. 收数（origindata 规范位置）

- 数据已在 workspace 根：`crystal_workspace {"action":"import_data"}` → 拷入 `.crystal/origindata/` 并自动把 dataDir/name 指过去（唯一 .ins 基名时连 name 一起定好）。
- 数据在别处：`import_data {"from":"<目录>"}`，或 `crystal_config {"action":"set","dataDir":"...","name":"..."}`。

## 2. 立项（任务级隔离）

```
crystal_menu: select project            # 进入项目管理子菜单
crystal_menu: select project_new {inputs:{crystalName:"<晶体名>"}}
```

- 此后所有产物/账本/笔记/日志自动落在 `.crystal/projects/<项目>/<任务>/`；工作区 README 的进度区会自动更新。
- 项目的含义与完整菜单见 wiki [06_projects.md](../docs/wiki/06_projects.md)。

## 3. 求解循环（每轮：动作 → 读回传数据 → 决策）

```
select prep                     # .ins/.hkl 拷进 SHELX 工作区
select solve → select solve_xt  # SHELXT：自动定空间群，双手解 _a/_b 全回传
                                #   inputs:{hand:"a"|"b"} 可人工拍板；默认 auto=程序规则
select collect                  # 收 .res/.lst，读 R1/wR2/原子数
select analysis → structure_overview / structure_summary
                  structure_focus {atom:"<金属/Q峰邻位>"} / structure_extend {atom:...}
                  hkl_health / template_match ...
```

决策要点（程序只给证据，化学判断在你）：

- **双手解**：`result.hands` 给两手 R1/空间群/Flack 与标注；化学式不同的两手必须你复核（典型案例见 [examples/hno3-solve-walkthrough.md](../examples/hno3-solve-walkthrough.md)）。
- **Q 峰指认**：`structure_focus` 的 `verdict.qpeakHints` 是规则解释；结合距离/化学判断元素，`mark_fragment` 记录采信/疑似（持久化到任务账本）。
- **精修**：回主菜单 `select refine → refine_n {cycles:20}`；循环 solve→refine→analysis 直到指标收敛、无序/溶剂处理完（`squeeze` 给粗线索）。
- 每一步不确认字段含义 → 查 wiki；整段操作卡住 → 重读本篇第 3 步序列。

## 4. 收尾（纪律）

```
select task_finish {inputs:{notes:"<结果+坑点>", status:"converged"|"failed"}}
```

- `task_finish` 自动写任务 `notes.md`、更新 README 进度、把产物归档到 `output/`。
- 里程碑想留快照：`crystal_workspace {"action":"backup","label":"<说明>"}`；最终交付用 `finalize`。
- 跨会话检索过去经验：`select past_notes {inputs:{crystal:"<名字>"}}`。
