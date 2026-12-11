# 06 · 项目与任务管理（project 子菜单）

> 每次解析一个晶体 = 一个任务，挂在一个项目下。任务提供**目录级隔离**（账本/笔记/操作日志/产物互不污染）与**跨会话经验沉淀**（索引+笔记可跨任务检索）。这些状态落盘在 workspace 下，连接断开不丢失。

## 1. 目录布局

```
<workspace>/
  <name>.ins / <name>.hkl                # 你的原始数据（建议经 crystal_workspace import_data 收进 origindata/）
  .crystal/                              # crystal-mcp 项目工作区（完整布局见 [08](08_workspace_and_doctor.md) §1）
    README.md                            # 工作区拓扑 + 环境 + 项目进度 + 续跑指引（自动区程序维护/自由区 LLM 保留）
    config.json                          # 运行期配置（shelxDir/dataDir/name）
    origindata/ cache/ output/ backup/ logs/
    projects/
      index.json                         # 项目/任务索引（状态、lastResult、keyInfo、notes 摘要）
      <projectId>/
        <taskId>/
          annotation-ledger.json         # 标注账本（[05] §3）
          ops.jsonl                      # 操作日志（project_new/task_switch/mark_fragment/task_finish…）
          notes.md                       # 经验笔记
          state.json                     # 任务状态文件
          <name>.res/.lst/…              # 该任务的求解/精修产物
```

**活动任务的作用**：`task_switch`/`project_new` 之后，会话 ctx 的数据目录、temp、输出目录整体指向该任务目录——后续 solve/refine/collect/分析的文件读写与前置检查都发生在任务作用域内。切换持续到再次切换或连接断开。

## 2. 菜单项参考

### 2.1 project_new — 新建/复用项目+任务（自动切换为活动任务）

```
select {option:"project_new", inputs:{crystalName:"Cu-BTB-DAPYZ"}}
select {option:"project_new", inputs:{crystalName:"Cu-BTB-DAPYZ", baseName:"HNO3_auto", dataDir:"…"}}
```

- `crystalName` 必填（项目名）；`baseName` 缺省=crystalName（任务的数据基名）；`dataDir` 缺省=当前数据目录。
- 同名项目/任务复用不报错（`created:true/false` 区分）。
- 返回 `message:"Project 'X' (p1) + task 't1' created; task dir: …"`；**副作用：自动切换活动任务**。

### 2.2 project_list — 列项目与任务

```
select {option:"project_list"}                                # 全部
select {option:"project_list", inputs:{crystal:"Cu-BTB"}}     # 按项目名子串过滤（不分大小写）
```

每任务一行：`· <taskId> [status] — R1=…, wR2=…, GooF=…, N atoms, sg=…`；有 keyInfo 时附列。

### 2.3 task_switch — 切换活动任务

```
select {option:"task_switch", inputs:{taskId:"t1"}}     # taskId 必填；project_list 可查
```

任务不存在 → 领域错误并列出可用任务（提示先 project_list）。

### 2.4 task_notes — 写/读任务笔记

```
select {option:"task_notes", inputs:{body:"# 教训\n- 初解模型不完整，羧基 O 被误标 hydroxyl"}}   # 写（缺 taskId 时用活动任务）
select {option:"task_notes", inputs:{taskId:"t1"}}                                              # 读
```

- 给 `body` → 写入 `notes.md` 并同步进索引；不给 → 返回现有笔记（无则提示）。
- 笔记是**跨会话经验**的主要载体：与 `past_notes` 配合实现"过去任务踩过的坑未来可查"。

### 2.5 past_notes — 跨任务经验检索

```
select {option:"past_notes", inputs:{crystal:"Cu-BTB"}}            # 按项目名过滤
select {option:"past_notes", inputs:{status:"failed"}}             # 按结局状态过滤（converged|failed|abandoned）
```

返回每个命中任务的 `## 项目/任务 [status]` + Result 行 + 笔记全文。开新任务前先查一次同类晶体，可复用坑位知识。

### 2.6 task_finish — 完结任务（需活动任务）

```
select {option:"task_finish", inputs:{status:"converged", notes:"R1=0.068 收敛；Q 峰 60 个待 SQUEEZE"}}
```

- `status` ∈ `converged`（默认）| `failed` | `abandoned`；`notes` 可选补充说明。
- 自动生成 `notes.md`（状态/晶体/结果快照 R1·wR2·GooF/原子数/空间群/keyInfo + 你的补充），并写操作日志。
- **server 侧联动**：`task_finish` 成功后自动刷新工作区 README 的进度区，并把当前任务产物归档进 `.crystal/output/`（见 [08](08_workspace_and_doctor.md) §2）。

## 3. 推荐用法（多轮工作流）

```
project_new {crystalName:…}                  # 开任务（自动切换）
prep → solve → collect → 分析/标注 …          # 全程在该任务作用域内
task_notes {body:…}                          # 过程中随手记
task_finish {status:…}                       # 收尾（写终版 notes.md + README 进度 + output 归档）
```

注意：不建任务也能跑通全流程（文件落在连接级 `.crystal/cache/conn-*/` 工作目录），但**账本类功能（structure_panel/mark_fragment/task_finish/task_notes 无 taskId 形态）必须有活动任务**；新窗口续跑按 README + skills [resume-session.md](../../skills/resume-session.md) 走。

**便捷导航**：project 节点可直接 `select analysis` 进入领域分析子菜单（不必先回 main）；`0` 返回 project。迭代精修配 `refine_n {inputs:{stay:true}}` 使用，避免反复进出子菜单。
