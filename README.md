# SxrdAuto-MCP

> **一句话**：把「确定性晶体学几何脚手架 + 三维结构语义化 + LLM 语义推理」的单晶解析内核，
> 做成标准 **MCP server**（stdio）。任何支持 MCP 的 agent（ZCode / Claude / Cline / 自研）挂上即用，
> LLM 从此既能驱动**真实 SHELX** 解单晶，也能**读懂**解出来的三维结构（见 §2）。

- **包名** `@sxrd-auto/mcp`　**可执行** `sxrd-auto-mcp`　**MCP 工具前缀** `crystal_*`（保持不变，见 §4）
- **领域核心**：`src/olex2`（34 模块）+ `src/adapter`（SHELX/CheckCIF/FCF/HKL 适配器），零宿主依赖
- **当前状态**：417 单测 + 51 协议级 E2E 全绿，真实 SHELXT/SHELXS 求解跑通
- **面向新手的闭环已实测跑通**：没有晶体学经验的用户在真实 harness 里被引导问出化学信息 →
  `ins_build` 生成并体检 `.ins` → SHELXT/SHELXL → 加氢精修（合成基准 R1 = 0.0169）。
  测试方法与可复现场景见 **[testbench/README.md](testbench/README.md)**。

> **本仓库由 `crystal-mcp` v0.4.0 分叉而来**（上游 README 存档于
> [docs/archive/README-crystal-mcp-v0.4.0.md](docs/archive/README-crystal-mcp-v0.4.0.md)）。
> 分叉原因、遗留问题与改进路线见 **[docs/MCP-COMPLIANCE-BACKLOG.md](docs/MCP-COMPLIANCE-BACKLOG.md)**
> —— 对照 MCP 规范 **2026-07-28** 的完整评估（P0/P1/P2 共 13 项）。

---

## 1. 快速开始

### 1.1 前置条件

- **Node.js ≥ 22.7**（开发/测试用 `--experimental-strip-types`；运行产物为纯 JS）
- **SHELX 可执行文件**（`shelxt`/`shelxl` 必需，`shelxs`/`shelxd`/`platon` 可选）。
  学术免费但**许可不允许随包再分发**，需用户自备：
  - 放入本仓库 `bin/`，或
  - 用环境变量 `SHELX_DIR` / 启动参数 `--shelx-dir` 指向已有安装（如 OLEX2 自带的 shelx 目录），或
  - **什么都不配** —— 首次调用会收到缺件自检与修复引导
    （本地发现 → 下载 → `crystal_config` 持久化 → `crystal_health` 复检）。

### 1.2 构建与自检

```bash
npm install
npm test           # 417 单测
npm run build      # 产出 dist/server.js（单文件 ESM）
npm run doctor     # 人类/CI 自检：打印 JSON 健康报告后退出（exit 0/1）
npm run e2e:mcp    # 51 项协议级 E2E（手写 JSON-RPC 客户端 + 真实 SHELX 求解）
npm run solve:real # 真实数据端到端
npm run session    # 完整会话转录（LLM 视角全量存档）
```

面向"新手用户"的端到端验证不在单测里，而在**测试台**（独立 harness，见 §8）：

```bash
bash testbench/tools/setup-wsl.sh               # WSL2 一键环境（Node + OpenCode + ripgrep + 构建）
node testbench/sxrd-bench.mjs doctor --probe    # 环境 + harness↔MCP 连接 + cwd 落点实测
node testbench/sxrd-bench.mjs start --scenario synthetic-p1 --harness opencode
```

### 1.3 挂到 agent

```json
{
  "mcpServers": {
    "sxrd": {
      "command": "node",
      "args": [
        "D:/SxrdAuto-MCP/dist/server.js",
        "--workspace", "D:/你的数据目录"
      ],
      "env": { "SHELX_DIR": "D:/SxrdAuto-MCP/bin" }
    }
  }
}
```

### 1.4 启动参数

| 参数 | 说明 |
|---|---|
| `--workspace <dir>` | **项目文件夹（沙箱根）**：在其下创建 `.crystal/`（origindata/cache/output/backup/logs/projects + README + config.json）。默认 CWD。 |
| `--data <dir>` | 数据文件目录；默认 config.json `dataDir`，其次 `<workspace>`。 |
| `--name <basename>` | 数据基名（如 `HNO3_auto`）。默认自动探测唯一的 `*.ins`。 |
| `--shelx-dir <dir>` | SHELX 二进制目录。优先级：本参数 > config.json > `SHELX_DIR` > `./bin`。 |
| `--gui <path>` | crystal-mcp-gui 包/可执行文件路径（可选人类观看窗口）。 |
| `--debug` | debug 模式（默认关）：失败响应记录问题并要求 LLM 写评估。 |
| `--install-skills` | 把随包 Agent Skills（`agent-skills/<name>/SKILL.md`）装进已安装 harness 的全局技能目录（Claude Code `~/.claude/skills`、OpenCode `~/.config/opencode/skills`、Codex `~/.codex/skills`），装完退出。 |
| `--skills-dir <dir>` | 装到指定目录（可重复；隐含 `--install-skills`）。 |
| `--doctor` | 只跑自检，打印 JSON 报告后退出。 |
| `--version` | 打印版本（**读 package.json**，非硬编码）。 |

> **技能与 MCP 一起暴露给 LLM**：`agent-skills/sxrd-single-crystal/SKILL.md` 是"什么时候用、按什么顺序用"的
> 操作指南（引导式提问、INS 的 6 条硬约定、拒绝越权手写文件）。装一次即可，之后 harness 在遇到解单晶任务时
> 会自动把它（连同它描述的 MCP 工具）呈现给模型。

### 1.5 LLM 怎么用

三个层次，LLM 通过 `crystal_docs` 工具自取：

| 层 | 路径 | 内容 |
|---|---|---|
| 参考手册 | `docs/wiki/00_index.md` | 全部 option / 参数 / 返回字段 / 解读规则 |
| 操作手册 | `skills/00_index.md` | 按情境触发的分步 playbook |
| 实例 | `examples/README.md` | 真实数据完整走读 |

**入口工具**（7 个，工具名保持不变）：

| 工具 | 作用 |
|---|---|
| `crystal_menu` | 唯一流水线入口：`show` / `select` / `perceive` / `log` |
| `crystal_health` | 环境自检 + 缺件修复引导 |
| `crystal_config` | 读写 `.crystal/config.json`，运行期即刻生效 |
| `crystal_workspace` | 工作区维护：status / refresh_readme / backup / finalize / import_data |
| `crystal_docs` | 读三层文档（白名单：docs/wiki、skills、examples） |
| `crystal_gui` | 人类观看窗口（纯只读旁路，可选） |
| `crystal_debug` | 可选 debug 模式（默认关，可整体剥离） |

**最小闭环**：

```
select prep → select solve → select solve_xt → select collect
→ select analysis → select structure_overview / structure_focus
```

**只有 `.hkl`、没有 `.ins` 时（新手最常见）**：

```
select ins_build {spaceGroup:"P-1", cell:"a b c α β γ", formula:"C7 H5 Br O2", Z:2}
→ select prep → select solve → select solve_xt → select refine → select refine_n
→ select add_h → select report
```

`ins_build` 由「化学信息 + 晶胞 + 空间群」**确定性**渲染 `.ins` 并做静态体检，而不是让 LLM 凭记忆手写。
它遵循的约定（每条都由真实 SHELXL 裁决过）：

| 指令 | 规则 |
|---|---|
| `HKLF 4` | 第 4/5 列是 **F² 与 σ(F²)**（`HKLF 3` 才是 F/σ(F)）。仪器 `.hkl` 已经是 F²，不要再平方 |
| `CELL` | `CELL 波长 a b c α β γ`；占位值（a=b=c=1）会被拒绝 |
| `LATT` | **正号 = 中心对称**（SHELX 自动补反演并闭包），负号 = 非中心对称；`\|LATT\|` 表示点阵（1=P 2=I 3=R 4=F 5=A 6=B 7=C）。P-1 → `1`，P1 → `-1`，Pm-3m → `1`，Fm-3m → `4` |
| `SYMM` | 只写非恒等的**正当操作**（det=+1）；反演与非正当操作由 `LATT` 生成，写全闭包会让操作数翻倍 |
| `SFAC`/`UNIT` | 顺序严格对应；`UNIT = Z × 化学式`，允许小数（部分占位） |

`solve_xt` 后若想加氢：`select add_h`（HFIX 43/137/147，riding 模型）会写入模型并立刻精修一轮。

---

---

## 2. 结构语义化（LLM 如何"看懂"三维晶体结构）

LLM 拿到 `.res` 只能看到一串分数坐标——它无法从 `CU1A 0.123 0.456 0.789` 直接判断"这是什么
化学环境、配位是否有异常、这个环是什么构象"。原始 `crystal-mcp` 的核心工作就是把三维结构
翻译成**模型可以直接推理的语义层**；这部分在本项目里**完整继承**（17 个模块、约 5700 行）：

| 模块 | 提供什么 |
|---|---|
| `structure.ts` (901) | 四级语义树 **Atom → Bond → Fragment → Complex**，加 `anomalies` 与 `focusHints` |
| `geometry.ts` / `geometry-metrics.ts` | 晶格矩阵、分数↔笛卡尔、键角/二面角、平面 RMSD、特殊位置判定 |
| `sqAlgo.ts` / `csom.ts` | 度量张量、分数距离；**CSoM 连续对称度量**（配位多面体偏离理想点群多远）、Hungarian 匹配 |
| `shape.ts` / `shape-classify.ts` | SVD / Kabsch 叠合、配位与环的形状分类（含各配位数的容差表） |
| `pucker.ts` | 环的 **Cremer–Pople 折叠坐标**（q₂/q₃/φ₂ → chair / boat / planar…） |
| `fragment-metric.ts` | 羧基/羰基/吡啶氮的**内坐标偏差**与置信度 |
| `template-library.ts` | 14 个化学模板（Zr6 / Ce12 / Zr8 / CdZn 金属簇、5 杂环、5 稠环）的 CShM 匹配 |
| `periodicity.ts` | HM 空间群识别、对称操作、每胞成分、不对称单元、Z′ 估计 |
| `substituent.ts` / `extend.ts` / `sym-environment.ts` | 取代基识别、从焦点原子沿键**还原完整化学片段**（跨晶胞边界）、局部对称环境 |
| `symm.ts` (426) | 空间群表解析、对称操作、操作闭包（语义层的几何底座） |
| `reliability.ts` / `annotation.ts` | 几何可信度评分；**程序建议 vs 人工采信**分层的标注账本 |

一次真实输出（`shelx-test/e2e/cu-btb-chem47_final.ins`，Cu-BTB MOF）：

```
semantics: 33 atoms → 45 bonds → 31 fragments → 1 complex
  ring-5  kind=ring type=chair  conf=1.00  pucker{q2=0.0012, q3=0.0625}
  ring-6  kind=ring type=planar conf=1.00  pucker{q2=0.0000, q3=1.6544}
  complex-1 kind=cluster center=CU1A+CU2A ligands=4      ← 无序归并后的双铜单元
```

模型不需要自己算这些。它拿到的是"第 5 个环是椅式、第 6 个环共平面、CU1A+CU2A 构成一个
四配位金属簇"——**可以直接写进结论或据此判断模型是否合理**。

### 2.1 对应的菜单入口（`analysis` 子菜单）

| option | 语义产出 |
|---|---|
| `structure_overview` | 周期性全局块：HM 空间群、对称操作、每胞成分、不对称单元标注 |
| `structure_summary` | 四级语义树全文（`atoms` / `bonds` / `fragments` / `complexes` / `anomalies` / `focusHints`） |
| `structure_query` | 按需取明细（atoms \| bonds \| fragments \| complexes \| anomalies），避免一次拉 25 KB |
| `structure_focus` | 焦点原子的配位球 + 簇球 + **Q 峰解释**（跨晶胞展开） |
| `structure_extend` | 从焦点原子还原完整化学片段（芳香环识别、取代基） |
| `geometry_coordination` | 配位多面体的 CSoM 点群与偏离度 |
| `template_match` | 化学模板匹配（金属簇 SBU / 杂环 / 稠环）+ 取代基候选 |
| `disorder_merge` | 无序拆分位点归并（消幻键 / 假簇），**纯分析不改文件** |
| `symmetry_expand` | 不对称单元 → 全胞对称展开 |
| `structure_panel` + `mark_fragment` / `view_ledger` | 统计面板与**标注账本**：程序给建议、LLM 决定采信，覆盖率自动重算 |
| `constraints_gen` | 由几何分析生成约束 INS 片段（SADI / DELU / SIMU），供 rebuild 循环使用 |

**它是指导性而非结论性的**：全局环枚举是几何启发式，可能把配位环误判成构象环（低置信度已标出）。
所以文档的用法约定是——把全局层当索引，结论走**焦点层**（`structure_focus` / `structure_extend`）
加**账本采信**（`mark_fragment`）。这条 caveat 写在 `docs/wiki/04_structure_analysis.md` 里。

---

## 3. 文件拓扑

### 3.1 仓库结构（本仓库 = 源码，必须入库）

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

### 3.2 运行时工作区（用户项目，**绝不入库**）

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

## 4. 命名规范

### 4.1 产品标识（已冻结，改动需走破坏性变更流程）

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

### 4.2 源码命名

| 类别 | 规范 | 示例 |
|---|---|---|
| 文件名 | `kebab-case.ts`（新文件）、`camelCase.ts`（既有文件保留） | `runcore-menu.ts`、`projectStore.ts` |
| 导出类型/接口 | `PascalCase` | `MenuToolState`、`Kctx`、`RunResult` |
| 函数/变量 | `camelCase` | `executeMenuAction`、`prepareWorkspaceEx` |
| 常量 | `SCREAMING_SNAKE_CASE` | `SERVER_VERSION`、`BINARY_SPECS` |
| 菜单 option id | `snake_case`，**含义稳定、永不复用** | `solve_xt`、`structure_focus` |
| 测试文件 | `<被测模块>.test.ts`，放同级 `__tests__/` | `runcore.test.ts` |
| 内部标记字段 | 前缀 `__`（如 `__setTask`、`__stay`），**对外返回前必须剥离** | — |

### 4.3 文档命名

| 类别 | 规范 |
|---|---|
| wiki 参考手册 | `NN_topic.md`，两位数字前缀表示阅读顺序（`00_index` → `08_…`） |
| 改进/评估文档 | `UPPER-KEBAB.md` 放 `docs/` 根，如 `MCP-COMPLIANCE-BACKLOG.md` |
| 历史归档 | 移入 `docs/archive/`，文件名保持原编号（如 `49_…`、`50_…`） |
| 操作手册 | `kebab-case.md`，动词/情境开头（`environment-setup`、`resume-session`） |

### 4.4 注释与语言

- **面向 LLM 的运行时文本**（工具描述、错误、startup 载荷）→ **英文**
- **面向维护者的代码注释/文档** → **中文**
- 每个领域模块文件头写：职责、来源（若从 OLEX2 移植）、关键不变量
- 修 bug 时注明事故来源（如"真实事故 TPB_1048"），便于后人理解为何有这段逻辑

---

## 5. 版本管理

### 5.1 版本号唯一来源

**`package.json` 的 `version` 字段是唯一来源。**
`src/doctor.ts` 在运行时读取它（`readServerVersion()`），不再硬编码字符串。

> 历史教训：v0.4.0 时 `package.json` 是 `0.4.0`，而 `SERVER_VERSION` 硬编码为 `0.3.1`，
> 导致 `serverInfo.version` 与实际不符，消费方无法判断是否含新修复。已修正。

### 5.2 语义化版本（SemVer）

`MAJOR.MINOR.PATCH`，当前 **0.5.0**（0.x 阶段：MINOR 可含破坏性变更，但仍需写迁移说明）。

| 变更类型 | 版本增量 | 示例 |
|---|---|---|
| 修 bug、改文案、性能优化 | **PATCH** | `0.5.0 → 0.5.1` |
| 新增工具 / 新增 option / 新增参数（向后兼容） | **MINOR** | `0.5.0 → 0.6.0` |
| 删除/重命名工具、改 option id 语义、改返回结构、改包名 | **MAJOR**（1.0 后）或 **MINOR + 迁移说明**（0.x 期） | 见 §5.4 |

### 5.3 分支与提交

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

### 5.4 破坏性变更流程

当改动触及 **LLM 可见契约**（工具名、option id、返回结构、错误形态），必须：

1. 在 `docs/MCP-COMPLIANCE-BACKLOG.md` 或新 ADR 里记录决策与理由；
2. 同步更新 `docs/wiki/` 对应页（LLM 手册必须与实现一致）；
3. `CHANGELOG.md` 放在 `### Changed` 或 `### Removed` 下，并标注 **BREAKING**；
4. 提供迁移说明（旧调用 → 新调用）；
5. 若可能，保留一个 minor 周期的兼容别名。

### 5.5 发布检查清单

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

## 6. 开发工作流

### 6.1 日常循环

```bash
npm test                              # 改完立刻跑，约 8 秒
npm run build && npm run e2e:mcp      # 动了接口层就跑协议级
```

### 6.2 调试真实会话

```bash
npm run session    # 规则化策略驱动器扮演 LLM，全量转录落 .crystal-test/transcripts/
```

转录内容：每条 LLM→server 请求、每条 server→LLM 返回、每个决策点依据、每次调用耗时。
这是审查"LLM 到底看到了什么"的一手材料。

### 6.3 加新 option 的完整步骤

1. 在 `src/olex2/runcore-menu.ts` 的对应节点加 `{ id, label, params, required, flow, requires, run }`；
2. option id 用 `snake_case`，**不得复用已废弃的 id**；
3. 若需新领域算法，放 `src/olex2/<topic>.ts` 并配 `__tests__/<topic>.test.ts`；
4. `run` 返回 `{ success, metrics, products, message, ...data }`：
   - 规则分类类结论放 `verdict`，每项带 `rule` + `threshold`；
   - **不要**把 `message` 再塞进 `result`（见 §5.4）；
5. 在 `docs/wiki/` 对应页补 option 参考；
6. 加 E2E 断言（`scripts/e2e-mcp-client.mjs`）；
7. `npm test` + `npm run e2e:mcp` 全绿后提交。

### 6.4 输出契约（不可违反）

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

## 7. 已知边界

继承自 `crystal-mcp` v0.4.0，均为**已确认且未修复**的真实限制：

1. **`perceive` 是"当前层披露文本"**，不是结构摘要（命名歧义继承自旧形态）；
   真正的结构摘要在 `analysis → structure_summary`。工具描述文案待修（P2-6）。
2. **SQUEEZE 溶剂数值是粗线索**：体积/电子数未与 PLATON/cctbx 对拍，不可作发表依据。
3. **在线 CheckCIF 走明文 HTTP** 到 IUCr（`http://vm02.iucr.org/cgi-bin/checkcif.pl`），
   会外发未发表结构数据。应设 `openWorldHint` 并在 agent 侧加确认策略（P1-3）。
4. **本机 shelxl 不写 ACTA CIF**：实测 `bin/` 与 OLEX2 自带构建都只产 `.fcf` 不产 `.cif`，
   `checkcif` 端到端因此受限（会给出带指引的明确错误，不静默失败）。
5. **`structure_summary` 体积过大**（约 25 KB），`structure_query` 的"按需取数"设计未达成（P2-2）。
6. SHELX/SHELXL/SHELXT/PLATON 各有许可条款，本包**不随附、不再分发**任何二进制。

**MCP 协议符合性问题**（错误语义、隐式状态、无 annotations、无 cancellation 等）
统一见 **[docs/MCP-COMPLIANCE-BACKLOG.md](docs/MCP-COMPLIANCE-BACKLOG.md)**。

---

## 8. 真正用户路径的实测（testbench）

单测与 E2E 只能证明"接口按约定工作"，证明不了"**没有任何晶体学经验的用户能不能把晶体解出来**"。
为此有一套独立测试台：在真实的 agent harness（OpenCode / Claude Code）里无头对话，维护者按画像扮演用户，
每轮自动判定工作区落点、引导式提问、求解结果、INS 正确性与工具健康度。
详见 **[testbench/README.md](testbench/README.md)**。

### 8.1 环境

- WSL2（Debian）+ Node 24 + OpenCode 1.19、Claude Code 2.1；SHELX 用仓库 `bin/` 的 Windows 版经 WSL interop 执行。
- `bash testbench/tools/setup-wsl.sh` 可重复执行；`sxrd-bench doctor --probe` 验证
  "两个 harness 都能连上 MCP、且 MCP 子进程 cwd = 对话文件夹"。
- 模型：OpenCode 自带免凭据模型即可跑；外部 provider 的 key 只放 `~/.sxrd-bench/secrets.env`。

### 8.2 实测发现（每一条都已修复，并留有检查项）
| **INS 往返（parse→generate）静默改坏模型**：波长写成 `CELL 1`、原子类型列写元素符号、多个 SYMM 拼一行、重复 SYMM 只留最后一条、`LATT -1` 退化成 `LATT 1`、ZERR/TEMP 位置错、原子行宽度错、sof 写解码值 | SHELXL 直接拒绝整份文件（`ATOM NAMES NOT ALLOWED` / `MISPLACED SYMM` / `NO ATOMS FOR SFLS`），或**静默**把 23 个对称操作压成 1 个、把 P-1 变成 P1、把占位 1.0 变成 0.1667 | 统一到单一 `generateIns`（删掉重复实现），按 SHELXL 自己的 .res 输出顺序与固定列宽重写；`verify-roundtrip.mjs` 接真实 SHELXL 守着 |

| 发现 | 后果 | 处理 |
|---|---|---|
| **只有 `.hkl` 时无路可走**：`prep` 只拷现成文件，`solve` 硬性要求 `.ins`，受限模式下 LLM 也不能自己写文件 | LLM 试了 5 种绕法（子 agent 写文件、glob 找样例、grep 包源码）全部失败，任务卡死 | 新增 `ins_build`：由化学信息 + 晶胞 + 空间群确定性渲染 `.ins`，并做静态体检 |
| **LLM 拿到数据就直接开跑，一次都不问用户** | 化学信息全靠猜，`SFAC` 缺元素 → 化学式荒唐的"解" | 菜单首屏 `disclose` 明确"先确认预期化合物与目标"；随包 Agent Skill 写清 intake 三问；测试台 G1 量化 |
| **菜单跨层导航缺失**：在子菜单里点名父/兄弟项只会报错 | 一轮对话里 8 次无效往返（`No option 'refine' at this level`），挤占总预算 | `resolveSelect` 跨层自动导航（id 全树唯一即切换，消息注明，`0` 可回原层） |
| **精修收敛后想加氢却无入口**（`ins_decision` 的 `hfix` 只编译文本、不落地） | LLM 去 grep 包源码找 HFIX 说明，被权限拒绝，最终空转无回复 | 新增 `add_h`：HFIX 43/137/147 写入模型并立刻精修一轮 |
| **`loadSpaceGroups()` 打包后找不到 `symmlib.xld`**：用 `import.meta.url` 上两级，打包成单文件后路径落到包外 | 装好的 npm 包里 `ins_build` 必然 ENOENT ——**这条只会在真实安装环境暴露，本地开发永远看不到** | 改为沿模块目录逐级向上查找 |
| **`deploy.js` 用 `readdir()` 却取 `e.name`** | 隔离部署目录里 `dist/` 是空的，harness 报 `Connection closed` | 改 `readdir(..., {withFileTypes:true})`；并补上生产依赖闭包（`npm ls --omit=dev`） |
| **OpenCode 用环境变量 `PWD` 判定项目目录** | 从别处拉起时项目级配置（MCP 注册、权限）全部失效，agent 还去读开发仓库 | 启动 harness 前把 `PWD` 对齐到对话文件夹 |
| **HKLF 4 的列含义弄错**（把 F 写进第 4 列） | 数据自检"通过"，但真值模型精修 R1 都有 0.165，SHELXT 只给假解 | 生成器按 F²/σ(F²) 输出；自检脚本独立实现；再以真实 SHELX 收口 |

### 8.3 里程碑（合成基准，OpenCode 内置模型）

| 阶段 | 结果 |
|---|---|
| 修复前 | 第 1 轮 25 次工具调用、**0 次提问**；第 2 轮试图用子 agent 手写 `.ins`、被权限拒绝；任务无法推进 |
| `ins_build` + skill | 第 1 轮先问 3 个 intake 问题；第 2–3 轮 `ins_build → solve_xt → refine_n` 走通，R1 = 0.0159 |
| 跨层导航 + `add_h` | `ins_build → solve_xt → refine_n → add_h → refine_n` 一条路走完，**R1 = 0.0169、GooF 0.67**，检查项全绿，并在结论里主动说明"Z=2 是假设、这是教学数据" |

## 9. 与上游 crystal-mcp 的关系

| | crystal-mcp | SxrdAuto-MCP（本仓库） |
|---|---|---|
| 形态 | 标准 MCP server（stdio） | 同 |
| 领域核心 | `src/olex2` + `src/adapter` | **同一份**（零修改迁入） |
| npm 包名 | `@crystal-agent/crystal-mcp` | `@sxrd-auto/mcp` |
| 可执行名 | `crystal-mcp` | `sxrd-auto-mcp` |
| MCP 工具名 | `crystal_*` | `crystal_*`（**不变**） |
| 工作区目录 | `<ws>/.crystal/` | 同（**不变**，兼容已有数据） |
| 版本 | 0.4.0 | 0.5.0（分叉起点） |
| 改进跟踪 | — | `docs/MCP-COMPLIANCE-BACKLOG.md` |

> 领域核心**零修改迁入**的含义包括 §2 的整套结构语义化能力：`structure.ts` 的四级语义树、
> Cremer–Pople 折叠分析、CSoM 配位对称度量、化学模板库与标注账本都来自上游 `crystal-mcp` v0.4.0，
> 不是本仓库新增的。本仓库在其上补的是**面向零基础用户的入口层**：`ins_build`（确定性生成 `.ins`）、
> `add_h`（加氢落地）、跨层菜单导航、Agent Skills 分发，以及 §8 的独立 harness 测试台。
**分叉时所做的非领域改动**（全部不影响 `src/olex2/` 领域逻辑）：

1. `package.json`：包名、bin、描述、版本 → 0.5.0；
2. `src/doctor.ts`：`SERVER_VERSION` 改为从 `package.json` 读取（消除漂移）；
   `looksLikePackageDir()` 同时识别新旧包名（避免改名后守卫失效）；
3. `src/server.ts`：`serverInfo.name`、`--version`、stderr 前缀改用新 bin 名；
4. `src/workspace.ts`：README 双区标记**保持旧值**并加注释说明为什么不能改；
5. `.gitignore`：把 `shelx-test/`（测试夹具）改为**必须入库**；
6. `scripts/e2e-mcp-client.mjs`：serverInfo 断言跟随新名。

---

## 10. License

MIT（与 `crystal-mcp` 一致；OLEX2 派生代码遵循其 BSD 许可，见 `docs/archive/` 与上游 `crystal-plugin/docs/06`）。
