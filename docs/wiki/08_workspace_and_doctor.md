# 08 · 工作区、自检与运行期配置

> 本页描述 server 的**运行环境契约**：`<workspace>/.crystal/` 工作区布局与维护规则、连接级启动自检（startup）、运行期配置 `config.json`、会话日志，以及配套工具 `crystal_health` / `crystal_config` / `crystal_workspace` / `crystal_docs` 的调用契约。操作层面缺件修复见 skills [environment-setup.md](../../skills/environment-setup.md)。

## 1. 工作区布局（一切项目产物只落在这里）

server 以 `--workspace <你的项目文件夹>` 启动，**首次启动即自动创建**以下布局（幂等）：

```
<workspace>/                        ← agent 划定的项目文件夹（server 沙箱根）
└── .crystal/                       ← crystal-mcp 的项目工作区
    ├── README.md                   ★ 拓扑 + 环境 + 项目进度 + 续跑指引（程序/LLM 双区共治，见 §2）
    ├── config.json                 ★ 运行期配置（shelxDir/dataDir/name/gui；见 §3）
    ├── origindata/                 ← 原始数据规范位置（crystal_workspace import_data 收数处）
    ├── cache/                      ← SHELX 运行临时区：cache/conn-*/{tmp,out}（每连接隔离）
    ├── output/                     ← 最终交付归档（crystal_workspace finalize / task_finish 自动归档）
    ├── backup/                     ← 阶段快照（crystal_workspace backup）
    ├── logs/                       ← 会话日志 logs/<日期>/session-<连接>.jsonl（见 §4）
    └── projects/                   ← 任务级隔离（index.json + <项目>/<任务>/，见 [06](06_projects.md)）
```

**红线**：项目产生的日志/缓存/产物一律在 `<workspace>/.crystal/` 内，**绝不写进 crystal-mcp 安装目录**。若 workspace 被误指到安装目录本身，startup 会带 `isPackageDir` 警告——此时应让宿主改 `--workspace` 重启，而不是继续使用。

## 2. README.md 双区共治（程序 + LLM 结合维护）

README 由两区组成，用 HTML 注释标记切分：

| 区 | 维护者 | 内容 |
|---|---|---|
| **自动区**（`<!-- crystal-mcp:auto:begin -->` … `auto:end -->`） | 程序 | 拓扑表、环境自检摘要、数据位置、项目进度（来自 projects 索引）、续跑指引、维护约定。**勿手改**。 |
| **自由区**（标记之后） | LLM/人类 | 过程记录、结论、给下一个窗口的留言。重新生成时**原样保留**。 |

程序刷新自动区的时机：server 启动；`crystal_health` / `crystal_config set` / `crystal_workspace` 各动作之后；以及 `crystal_menu` 里这些 option 执行成功后——`project_new` / `task_switch` / `task_notes` / `task_finish` / `collect` / `report_summary` / `mark_fragment` 等。**`task_finish` 还会自动把当前任务产物归档进 `output/`**。

新窗口接手的完整流程见 skills [resume-session.md](../../skills/resume-session.md)。

## 3. 启动自检（startup）与运行期配置

### 3.1 startup 契约

**每个连接（≈每次新对话）的第一次工具调用**（任何工具），返回 JSON 会多一个 `startup` 字段（只注入这一次）：

```json
"startup": {
  "summary":  "[startup self-check v0.2.0] READY|INCOMPLETE …（多行紧凑摘要）",
  "ok": true,
  "workspace": { "path, writable, layoutReady, isPackageDir, dataDir, name, dataFiles{ins,hkl,res}" },
  "binaries": [ { "program": "shelxt", "required": true, "status": "ok", "path": "…" }, … ],
  "warnings": [ … ],
  "docs": { "tiers": {manual, skills, examples}, "howToRead", "whenToRead": {情境→该读的文档} },
  "guidance": [ … ],        // 仅 ok:false 时：分步修复指示
  "readNext": "skills/environment-setup.md"   // 仅 ok:false 时
}
```

自检范围（纯 stat，无子进程/网络）：SHELX 套件（shelxt/shelxl 必需，shelxs/shelxd/platon 可选，查找顺序=运行期一致）、工作区可写与布局、数据文件在位情况、workspace 是否误指安装目录。缺件时 guidance 的标准路线：**发现并复用本地安装（discoveredDirs）→ 请用户从官方站下载（SHELX 学术免费需注册，禁止再分发、禁用非官方镜像）→ `crystal_config` 持久化 → `crystal_health` 复检**。

人类/CI 通道：`node dist/server.js --doctor` 打印同一份 JSON 报告后退出（exit 0/1）。

### 3.2 config.json 与优先级

`<workspace>/.crystal/config.json`（由 `crystal_config` 读写）：

```json
{ "version": "0.2.0", "shelxDir": "D:/OLEX2/olex2", "dataDir": "…/.crystal/origindata", "name": "HNO3_auto", "gui": "…", "updatedAt": "…" }
```

优先级：**CLI 显式参数 > config.json > 默认/自动探测**。运行期 `crystal_config set` 立即生效（本连接与后续连接）；server 重启后 CLI 若显式传了同名参数仍以 CLI 为准。

自愈规则：dataDir 取默认（workspace 根）而根里没有 `<name>` 数据、`origindata/` 里有 → 自动改用 origindata（`import_data` 后无需再改配置）。

## 4. 会话日志

每次工具调用（含四个新工具）追加一行 JSONL 到 `logs/<YYYY-MM-DD>/session-<连接名>.jsonl`：

```json
{"ts":1760000000000,"tool":"crystal_menu","action":"select","option":"solve_xt","ok":true,"ms":4210,"args":"{…}"}
```

用途：新窗口/审计精确复原"上次每一步调了什么、错在哪"。入参超 2KB 截断。日志失败只落 stderr，绝不影响工具返回。

## 5. 配套工具契约

### 5.1 crystal_health

- 入参：`{scan?: boolean}`（true=即使不缺件也跑本地发现扫描；缺件时自动扫描）。
- 返回：`message`（同 startup.summary 格式）、`report`（完整结构化报告）、缺件时 `guidance`；扫描有果时 `discoveredDirs: [{dir, found[]}]`。
- 调用时机：startup 报 INCOMPLETE 后修复完；接手陌生环境时；任何 solve/refine 报缺可执行之前。

### 5.2 crystal_config

- `{action:"get"}` → `effective`（生效值）、`configContent`、`precedence` 说明。
- `{action:"set", shelxDir?, dataDir?, name?, gui?}` → 校验目录存在（shelxDir 不含可识别程序时仍保存但给 warning）、写 config.json、即刻生效、提示复检 crystal_health。

### 5.3 crystal_workspace

| action | 入参 | 效果 |
|---|---|---|
| `status` | — | 布局路径 + 环境 + 项目进度 + 续跑指引 |
| `refresh_readme` | — | 重生成 README 自动区（自由区保留） |
| `backup` | `{label?}` | 当前任务/会话产物快照 → `backup/<label>-<时间戳>/` |
| `finalize` | `{label?}` | 产物归档为交付 → `output/<label>-<时间戳>/` |
| `import_data` | `{from?}` | 数据文件拷入 `origindata/`，dataDir/name 自动切换 |

### 5.4 crystal_docs（文档三层披露）

- `{action:"list"}` → 三层全部文档（`tier` + 相对路径 + 字节数）。
- `{action:"read", path:"skills/00_index.md"}` → 文档正文（仅允许 `docs/wiki/`、`skills/`、`examples/` 下的相对路径；拒绝 `..`/绝对路径；上限 512KB）。

### 5.5 crystal_debug（debug 模式入口）

- `{action:"status"}` → 开关状态与来源、本进程捕获的问题数、最近问题列表、日志目录。
- `{action:"enable"|"disable", persist?}` → 运行期开关（session 级；persist:true 写 config.json）。
- `{action:"note", body, ref?}` → 提交 LLM 问题评估（`ref` 关联问题 id，缺省=最近问题）。
- `{action:"report", limit?}` → 读回最近问题+评估条目。

行为与开关详见 §6。

三层分工与"何时读哪层"：wiki=参考手册（查字段/规则）；skills=操作手册（按情境走步骤，触发表见 [skills/00_index.md](../../skills/00_index.md)）；examples=真实数据完整案例。startup 的 `docs.whenToRead` 给出情境→文档的直接映射。

## 6. debug 模式（可选，默认关闭，可剥离）

> **定位**：测试/排障用。**默认关**——关闭时零开销、零额外落盘、任何响应都不多出字段。

### 6.1 开关（优先级：CLI > config.json > env > 运行期切换）

| 入口 | 方式 |
|---|---|
| CLI | `--debug` |
| config.json | `{"debug": true}`（`crystal_config {"action":"set","debug":true}`） |
| 环境变量 | `CRYSTAL_DEBUG=1` |
| 运行期 | `crystal_debug {"action":"enable"}`（session 级；`{"action":"enable","persist":true}` 写 config.json 重启后仍生效）；`disable` 对称 |

### 6.2 开启后的行为（程序捕获 + LLM 评估结合）

1. **问题捕获**：任何工具响应携带失败信号——顶层 `error` / `result.success===false`（solve/refine 等真实执行失败）/ `report.ok===false`（环境缺件）——时，程序把问题条目（工具/入参快照/失败信号/耗时/运行上下文）追加到 `<workspace>/.crystal/logs/debug/debug-<日期>.jsonl`，并在**该次响应**附加 `debug` 字段：
   ```json
   "debug": { "mode":"on", "problemId":"p3", "kind":"execution-failure",
              "capturedTo":"…/.crystal/logs/debug/debug-….jsonl",
              "assessmentRequest": "…请按 (1)尝试了什么 (2)失败信号 (3)最可能原因 (4)下一步 排查/修复…提交评估" }
   ```
2. **LLM 评估**：LLM 按请求写一段评估并 `crystal_debug {"action":"note","body":"…","ref":"p3"}` 提交——同样落盘（`kind:"llm-note"`），与问题条目构成"问题→评估"配对日志，新窗口可读。
3. **追踪流**：每次工具调用（含耗时/摘要）追加 `trace-<日期>.jsonl`，诊断慢/卡/调用次序。
4. **读回**：`crystal_debug {"action":"report","limit":20}` 按时间倒序返回最近的问题+评估；`{"action":"status"}` 看开关来源与本进程捕获数。

### 6.3 剥离（debug 相关设计完全移除）

全部逻辑集中在 `src/debug.ts`；接线点均带 `[debug]` 注释标记。剥离 = 删除 `src/debug.ts` + `src/__tests__/debug.test.ts` + server.ts 内 `crystal_debug` 注册块与所有 `[debug]` 标记行（`grep '\[debug\]'` 即可枚举），其余代码不感知本模块。debug 工件只在 `<workspace>/.crystal/logs/debug/`，整目录删除即清理干净。
