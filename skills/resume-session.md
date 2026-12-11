# Skill · resume-session —— 新窗口接手已有项目

> **何时读**：你在**新窗口/新会话**里接手一个已有项目（工作区 README 里已有进度/拓扑）。
> **目标**：用最小代价恢复"上次做到哪、环境是否还健在、下一步做什么"。

## 1. 恢复上下文（按序，通常 3 次调用内完成）

1. **读工作区 README**：`<workspace>/.crystal/README.md`。自动区 = 事实状态（拓扑/环境/数据/项目进度，程序维护）；自由区 = 上一个窗口留下的过程记录与留言（LLM/人类写的，优先读）。
2. **复检环境**：`crystal_health`。确认 `report.ok===true`；若缺件（有人换了机器/目录）→ 读 [environment-setup.md](environment-setup.md)。
3. **看任务列表并切换**：
   ```
   crystal_menu: select project → select project_list
   crystal_menu: select project → select task_switch {inputs:{taskId:"<要续的任务>"}}
   ```
   切换后所有读写回到该任务目录（temp/产物/账本/笔记整体随任务走）。

## 4. 找"上次做到哪"

- 任务目录三件套（在 `.crystal/projects/<项目>/<任务>/`）：
  - `notes.md` —— 上个窗口写的经验笔记（`select task_notes {inputs:{taskId:...}}` 可读）；
  - `ops.jsonl` —— 每一步操作的审计日志；
  - `annotation-ledger.json` —— 已标注片段的采信/疑似状态（`select view_ledger`）。
- 会话级原始日志：`.crystal/logs/<日期>/session-<连接>.jsonl` —— 上次每个工具调用的入参/耗时/错误，适合精确复现。
- 跨任务找相似经验：`select past_notes {inputs:{crystal:"<名字>"}}`。

## 5. 续跑

- 恢复中断的操作：直接按 wiki [03_pipeline.md](../docs/wiki/03_pipeline.md) 继续（`prep`/`solve`/`refine` 幂等可重跑；`collect` 只收集已有产物）。
- 换思路重解：不要污染旧任务——`project_new` 开新任务（同项目多任务 = 同晶体多次尝试），旧任务留作对照。
- 收尾同 [new-dataset.md](new-dataset.md) 第 4 步：`task_finish` + 必要时 `backup`。

## 6. 红线（新旧窗口一致）

- 项目日志/缓存/产物只落在 `<workspace>/.crystal/`，**绝不写进 crystal-mcp 安装目录**（startup 的 `isPackageDir` 警告=配置错了工作区）。
- 工作区 README 的自动区不要手改；要留言写自由区（追加）。
