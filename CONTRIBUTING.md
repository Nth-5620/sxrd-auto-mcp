# 贡献与维护

> 这份文件面向**改代码、发版、维护仓库**的人。使用者请看 [README.md](README.md)，
> 部署请看 [DEPLOY.md](DEPLOY.md)。

## 目录

- [1. 仓库拓扑](#1-仓库拓扑)
- [2. 命名规范](#2-命名规范)
- [3. 版本管理](#3-版本管理)
- [4. 开发工作流](#4-开发工作流)
- [5. 项目沿革与重命名](#5-项目沿革与重命名)

---

## 1. 仓库拓扑

### 1.1 仓库结构（本仓库 = 源码，必须入库）

```
SxrdAuto-MCP/
├── README.md                    ← 本文件：入口、版本管理、命名规范、拓扑
├── CHANGELOG.md                 ← 版本变更历史（Keep a Changelog 格式）
├── LICENSE                      ← MIT
├── package.json                 ← ★ 版本的唯一来源
├── package-lock.json            ← 锁定依赖（必须入库）
├── tsdown.config.ts             ← 构建配置
├── .gitignore
│
├── src/                         ← ★ 源码（84 个 .ts）
│   ├── server.ts                ← MCP 接口层：工具注册/会话/沙箱/startup 注入
│   ├── doctor.ts                ← 启动自检：bin 依赖/工作区/数据 + 缺件引导
│   ├── workspace.ts             ← 工作区：布局/README 双区/config/日志/归档
│   ├── debug.ts                 ← 可选 debug 模式（可整体剥离）
│   ├── gui-bridge.ts            ← GUI 事件桥（纯旁路）
│   ├── adapter/                 ← SHELX / CheckCIF / FCF / HKL 适配器
│   │   └── __tests__/
│   ├── olex2/                   ← ★ 领域核心（33 模块，零宿主依赖）
│   │   ├── runcore.ts           ← 求解/精修/收集机制层
│   │   ├── runcore-menu.ts      ← 菜单图定义（option id / 门禁 / 参数格子）
│   │   ├── menu-tool.ts         ← crystal_menu 的纯逻辑核心
│   │   ├── projectStore.ts      ← 项目/任务/账本/笔记存储
│   │   ├── symm.ts / geometry.ts / ins.ts / structure.ts / ...（领域算法）
│   │   └── __tests__/           ← 领域单测
│   └── __tests__/               ← system 单测（doctor/workspace/debug）
│
├── docs/
│   ├── MCP-COMPLIANCE-BACKLOG.md ← ★ 改进事项（P0/P1/P2 完整清单）
│   ├── wiki/                     ← ★ LLM 参考手册（随包分发）
│   │   └── 00_index.md  …  08_workspace_and_doctor.md
│   └── archive/                  ← 历史评估文档（不随包分发）
│
├── skills/                       ← ★ 操作手册（playbook，随包分发）
│   ├── 00_index.md
│   ├── environment-setup.md
│   ├── new-dataset.md
│   ├── rebuild.md
│   └── resume-session.md
│
├── examples/                     ← ★ 实例走读（随包分发）
│   ├── README.md
│   └── hno3-solve-walkthrough.md
│
├── scripts/                      ← 开发/验证脚本
│   ├── e2e-mcp-client.mjs        ← 协议级 E2E（手写 JSON-RPC）
│   ├── solve-real.ts             ← 真实数据端到端
│   └── session-driver.ts         ← 会话转录器
│
├── samples/                      ← 评测用真实晶体数据（Cu-BTB、HNO3_auto）
│
├── shelx-test/                   ← ★ 测试夹具（必须入库，1.6MB）
│   ├── cu-btb-chem47_final.*
│   └── e2e/                      ← crystal-core.test.ts / real-data.test.ts 读取此目录
│
└── bin/                          ← SHELX 二进制（.gitignore 排除，用户自备）
    └── PUT_EXE_HERE.txt
```

**不入库（`.gitignore`）**：`node_modules/`、`dist/`、`bin/*.exe`、`.crystal/`、`.crystal-test/`、`target/`、`*.log`

> ⚠️ **`shelx-test/` 必须入库**。它曾被误加入忽略列表，导致"全新 clone 后 `npm test` 必挂 1 条"
> （`decodeSof` 测试读不到 `shelx-test/e2e/sample_pmmm.res`）。见 `.gitignore` 里的注释。

### 1.2 运行时工作区（用户项目，**绝不入库**）

```
<workspace>/                       ← agent 指定的项目文件夹（沙箱根）
└── .crystal/                      ← 本项目产物一律只在这里
    ├── README.md                  ← 拓扑/环境/进度/续跑（程序自动区 + LLM 自由区）
    ├── config.json                ← 运行期配置（shelxDir/dataDir/name/gui/debug）
    ├── origindata/                ← 原始数据规范位置（import_data 收数处）
    ├── cache/conn-*/{tmp,out}/    ← SHELX 运行临时区（每连接隔离）
    ├── output/                    ← 交付归档（finalize / task_finish 自动）
    ├── backup/                    ← 阶段快照（backup）
    ├── logs/<日期>/session-*.jsonl ← 会话日志（续跑/审计的一手材料）
    └── projects/                  ← 任务隔离：index.json + <项目>/<任务>/
```

**红线**：项目产物绝不写进本仓库安装目录。若 workspace 被误指到安装目录，startup 会带
`isPackageDir` 警告（`doctor.ts` 的 `looksLikePackageDir()`）。

---

---

## 2. 命名规范

### 2.1 产品标识（已冻结，改动需走破坏性变更流程）

| 项 | 值 | 能否改 |
|---|---|---|
| npm 包名 | `@sxrd-auto/mcp` | 需 major 版本 |
| 可执行名 | `sxrd-auto-mcp` | 需 major 版本 |
| MCP `serverInfo.name` | `sxrd-auto-mcp` | 需 major 版本 |
| **MCP 工具名** | `crystal_menu` / `crystal_health` / … | **不随产品改名**（见下方理由） |
| 环境变量 | `CRYSTAL_WORKSPACE` / `CRYSTAL_GUI` / `CRYSTAL_DEBUG` / `SHELX_DIR` | **不改**（向后兼容） |
| 工作区目录 | `<workspace>/.crystal/` | **不改**（用户数据已按此落盘） |
| README 双区标记 | `<!-- crystal-mcp:auto:begin -->` | **永不改**（见下方警告） |

> **为什么工具名保留 `crystal_*`**：
> 工具名是 **MCP 协议契约**，已写进所有客户端配置、wiki、skills、examples 与 E2E 断言。
> 改名只带来风险、不带来收益。产品对外叫 `sxrd-auto-mcp`，内部 API 前缀保持 `crystal_`。
> 若将来必须统一：注册新名 → 旧名作为 alias 保留一个 minor 周期 → major 版本移除。

> ⚠️ **README 双区标记不得改名**：它被写入**用户工作区的持久化文件**。
> 一旦改串，`regenerateReadme()` 找不到边界，会整篇重写并抹掉用户手写的自由区。
> 若确需改名，必须先写迁移逻辑（读旧标记 → 改写成新标记 → 保留自由区）。

### 2.2 源码命名

| 类别 | 规范 | 示例 |
|---|---|---|
| 文件名 | `kebab-case.ts`（新文件）、`camelCase.ts`（既有文件保留） | `runcore-menu.ts`、`projectStore.ts` |
| 导出类型/接口 | `PascalCase` | `MenuToolState`、`Kctx`、`RunResult` |
| 函数/变量 | `camelCase` | `executeMenuAction`、`prepareWorkspaceEx` |
| 常量 | `SCREAMING_SNAKE_CASE` | `SERVER_VERSION`、`BINARY_SPECS` |
| 菜单 option id | `snake_case`，**含义稳定、永不复用** | `solve_xt`、`structure_focus` |
| 测试文件 | `<被测模块>.test.ts`，放同级 `__tests__/` | `runcore.test.ts` |
| 内部标记字段 | 前缀 `__`（如 `__setTask`、`__stay`），**对外返回前必须剥离** | — |

### 2.3 文档命名

| 类别 | 规范 |
|---|---|
| wiki 参考手册 | `NN_topic.md`，两位数字前缀表示阅读顺序（`00_index` → `08_…`） |
| 改进/评估文档 | `UPPER-KEBAB.md` 放 `docs/` 根，如 `MCP-COMPLIANCE-BACKLOG.md` |
| 历史归档 | 移入 `docs/archive/`，文件名保持原编号（如 `49_…`、`50_…`） |
| 操作手册 | `kebab-case.md`，动词/情境开头（`environment-setup`、`resume-session`） |

### 2.4 注释与语言

- **面向 LLM 的运行时文本**（工具描述、错误、startup 载荷）→ **英文**
- **面向维护者的代码注释/文档** → **中文**
- 每个领域模块文件头写：职责、来源（若从 OLEX2 移植）、关键不变量
- 修 bug 时注明事故来源（如"真实事故 TPB_1048"），便于后人理解为何有这段逻辑

---

---

## 3. 版本管理

### 3.1 版本号唯一来源

**`package.json` 的 `version` 字段是唯一来源。**
`src/doctor.ts` 在运行时读取它（`readServerVersion()`），不再硬编码字符串。

> 历史教训：v0.4.0 时 `package.json` 是 `0.4.0`，而 `SERVER_VERSION` 硬编码为 `0.3.1`，
> 导致 `serverInfo.version` 与实际不符，消费方无法判断是否含新修复。已修正。

### 3.2 语义化版本（SemVer）

`MAJOR.MINOR.PATCH`，当前 **0.5.0**（0.x 阶段：MINOR 可含破坏性变更，但仍需写迁移说明）。

| 变更类型 | 版本增量 | 示例 |
|---|---|---|
| 修 bug、改文案、性能优化 | **PATCH** | `0.5.0 → 0.5.1` |
| 新增工具 / 新增 option / 新增参数（向后兼容） | **MINOR** | `0.5.0 → 0.6.0` |
| 删除/重命名工具、改 option id 语义、改返回结构、改包名 | **MAJOR**（1.0 后）或 **MINOR + 迁移说明**（0.x 期） | 见 §5.4 |

### 3.3 分支与提交

```
main                 ← 始终可发布；每个 commit 都必须 npm test 全绿
├── feat/<topic>     ← 新功能
├── fix/<topic>      ← 缺陷修复
└── chore/<topic>    ← 构建/文档/依赖
```

**提交信息**（Conventional Commits）：

```
<type>(<scope>): <subject>

type:  feat | fix | docs | test | refactor | chore | perf
scope: server | menu | doctor | workspace | olex2 | adapter | docs | e2e | deps
```

示例：

```
fix(server): crystal_menu 错误响应补 isError（P0-1）
feat(menu): 引入显式 sessionId handle（P0-2）
fix(runcore): 校验 name 防止沙箱逃逸（P1-1）
chore(deps): 升级 @modelcontextprotocol/server 到 2.5.0
```

### 3.4 破坏性变更流程

当改动触及 **LLM 可见契约**（工具名、option id、返回结构、错误形态），必须：

1. 在 `docs/MCP-COMPLIANCE-BACKLOG.md` 或新 ADR 里记录决策与理由；
2. 同步更新 `docs/wiki/` 对应页（LLM 手册必须与实现一致）；
3. `CHANGELOG.md` 放在 `### Changed` 或 `### Removed` 下，并标注 **BREAKING**；
4. 提供迁移说明（旧调用 → 新调用）；
5. 若可能，保留一个 minor 周期的兼容别名。

### 3.5 发布检查清单

```bash
# 1. 版本号只改 package.json
npm version patch|minor|major --no-git-tag-version

# 2. 全量验证（必须全绿）
npm test                    # 397+
npm run build
npm run e2e:mcp             # 51+

# 3. 更新 CHANGELOG.md（把 [Unreleased] 改成新版本号）

# 4. 人工冒烟：agent 挂载 + 一次真实 solve
node dist/server.js --version   # 确认打印新版本
node dist/server.js --workspace <临时目录> --shelx-dir bin

# 5. 打 tag
git tag -a v0.5.0 -m "v0.5.0"
git push origin main --tags
```

**版本号自检**（建议加进 CI）：

```bash
test "$(node dist/server.js --version | awk '{print $2}')" = "$(node -p "require('./package.json').version")"
```

---

---

## 4. 开发工作流

### 4.1 日常循环

```bash
npm test                              # 改完立刻跑，约 8 秒
npm run build && npm run e2e:mcp      # 动了接口层就跑协议级
```

### 4.2 调试真实会话

```bash
npm run session    # 规则化策略驱动器扮演 LLM，全量转录落 .crystal-test/transcripts/
```

转录内容：每条 LLM→server 请求、每条 server→LLM 返回、每个决策点依据、每次调用耗时。
这是审查"LLM 到底看到了什么"的一手材料。

### 4.3 加新 option 的完整步骤

1. 在 `src/olex2/runcore-menu.ts` 的对应节点加 `{ id, label, params, required, flow, requires, run }`；
2. option id 用 `snake_case`，**不得复用已废弃的 id**；
3. 若需新领域算法，放 `src/olex2/<topic>.ts` 并配 `__tests__/<topic>.test.ts`；
4. `run` 返回 `{ success, metrics, products, message, ...data }`：
   - 规则分类类结论放 `verdict`，每项带 `rule` + `threshold`；
   - **不要**把 `message` 再塞进 `result`（见 §5.4）；
5. 在 `docs/wiki/` 对应页补 option 参考；
6. 加 E2E 断言（`scripts/e2e-mcp-client.mjs`）；
7. `npm test` + `npm run e2e:mcp` 全绿后提交。

### 4.4 输出契约（不可违反）

```
message  → 单行程序摘要（一次，不在 result 内重复）
result   → 数据通道（坐标/距离/表格/结构化对象）
verdict  → 程序观点通道（规则分类，每项带 rule+threshold，LLM 可整体忽略）
warning  → suggest 门禁跳过时的提示（不是错误）
error    → 失败（★ 应同时置 isError: true，见 P0-1）
```

> 已知违规：`structure_panel` / `constraints_gen` 把 `messages[]`/`panel` 重复进了 `result`。
> 修复项见 `docs/MCP-COMPLIANCE-BACKLOG.md` 的 **P2-3**。

---

---

## 5. 项目沿革与重命名

| | 旧名 `crystal-mcp` 0.4.0 | 现名 `SxrdAuto-MCP` 0.5.0 |
|---|---|---|
| 形态 | 标准 MCP server（stdio） | 同 |
| 领域核心 | `src/olex2` + `src/adapter` | **同一份代码**，未重写 |
| npm 包名 | `@crystal-agent/crystal-mcp` | `@sxrd-auto/mcp` |
| 可执行名 | `crystal-mcp` | `sxrd-auto-mcp` |
| MCP 工具名 | `crystal_*` | `crystal_*`（**不变**） |
| 工作区目录 | `<ws>/.crystal/` | 同（**不变**，兼容已有数据） |
| 版本 | 0.4.0 | 0.5.0 |
| 改进跟踪 | — | `docs/MCP-COMPLIANCE-BACKLOG.md` |

> **这是同一条代码历史线的重命名**，不是两个独立项目。`crystal-mcp` 0.4.0 → `SxrdAuto-MCP` 0.5.0
> 改的是包名、可执行名与文档，领域核心（`src/olex2` + `src/adapter`）未重写。
>
> 沿用的既有能力：四级语义树（`structure.ts`）、Cremer–Pople 折叠分析、CSoM 配位对称度量、
> 化学模板库、标注账本、SHELX 适配器。
>
> 0.5.0 新增：面向零基础用户的入口层（`ins_build` 确定性生成 `.ins`、`add_h` 加氢落地、
> 跨层菜单导航）、Agent Skills 分发、INS 写入保真修复，以及独立 harness 测试台。
**改名时所做的非领域改动**（均不影响 `src/olex2/` 领域逻辑）：

1. `package.json`：包名、bin、描述、版本 → 0.5.0；
2. `src/doctor.ts`：`SERVER_VERSION` 改为从 `package.json` 读取（消除漂移）；
   `looksLikePackageDir()` 同时识别新旧包名（避免改名后守卫失效）；
3. `src/server.ts`：`serverInfo.name`、`--version`、stderr 前缀改用新 bin 名；
4. `src/workspace.ts`：README 双区标记**保持旧值**并加注释说明为什么不能改；
5. `.gitignore`：把 `shelx-test/`（测试夹具）改为**必须入库**；
6. `scripts/e2e-mcp-client.mjs`：serverInfo 断言跟随新名。

---
