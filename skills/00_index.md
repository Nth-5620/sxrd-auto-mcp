# Skills 00 · 操作手册索引（什么时候读哪篇）

> **这是什么**：skills 是**操作手册（playbook）**——按场景组织的分步操作序列，告诉你在某个具体情境下按什么顺序调用哪些工具、在哪里做决策。与 `docs/wiki/`（**参考手册**：每个 option/参数/返回字段的完整定义）互补：skills 给"路线"，wiki 查"细节"。
> **怎么读**：用 `crystal_docs` 工具，`{action:"read", path:"skills/<本篇>.md"}`。

## 触发表（遇到对应情境就读对应篇）

| 情境（触发条件） | 读这篇 |
|---|---|
| startup 自检 `ok:false`；crystal_health 报缺 SHELX 程序；solve/refine 报 `shelx not found` | [environment-setup.md](environment-setup.md) |
| 拿到一份新数据（.ins/.hkl），要从头解一个晶体 | [new-dataset.md](new-dataset.md) |
| 初解模型化学上不完整：劈裂原子、元素误标（环 C 认成 S/N）、特殊位置金属配位球缺镜像、A/B 元素对照——要进入「合并劈裂→重指认→生成约束→refine_n(insText) →读 Q 峰」迭代循环 | [rebuild.md](rebuild.md) |
| 在**新窗口/新会话**接手一个已有项目（README 里已有进度） | [resume-session.md](resume-session.md) |
| 反复失败需要系统排障（debug 模式开启后，失败响应会带 `debug` 字段要求你写评估） | wiki [08 §6](../docs/wiki/08_workspace_and_doctor.md)（debug 模式契约；用 `crystal_debug report` 读历史问题与评估） |

## 通用约定（所有 skills 共享）

1. **一切经 `crystal_menu`**：`show` 看当前层 → 用稳定 `option` id `select` 执行；硬门禁项缺前置直接被拒。
2. **一次解析 = 一个任务**：先 `project_new` 建任务再干活，产物/账本/笔记自动隔离到 `<workspace>/.crystal/projects/<项目>/<任务>/`。
3. **项目产物只落在 `<workspace>/.crystal/`**（拓扑见工作区 README.md）——不要把任何文件写进 crystal-mcp 安装目录。
4. **输出契约**：`message`=单行摘要；`result`=数据通道；`verdict`=程序观点（可忽略，可依 result 复算）。详见 wiki [01_tool_contract.md](../docs/wiki/01_tool_contract.md)。
5. 收尾纪律：`task_finish` 写经验笔记（server 会自动刷新工作区 README 并归档 output/）；关键节点 `crystal_workspace backup`。
