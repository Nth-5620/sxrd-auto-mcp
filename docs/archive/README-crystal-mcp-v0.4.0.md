# crystal-mcp — AI 自动解单晶 MCP Server

> **一句话**：把 crystal-plugin 的「确定性几何脚手架 + LLM 语义推理」解单晶内核，从 DeepSeek Harness 插件形态独立化成了**标准 MCP server**（stdio）。任何支持 MCP 的 agent——ZCode、Claude、Cline、自研 agent——挂上即用，LLM 从此可以驱动真实 SHELX 解单晶。

本仓库是 `crystal-plugin`（DSH 插件形态，见 `../crystal-plugin/`）的**独立发行实例**（docs/48 §4 路线 A）：

- **领域核心零修改迁入**：`src/olex2`（33 个模块）+ `src/adapter`（SHELX/CheckCIF/FCF/HKL 适配器）+ **302/302 单测全数继承**（累计回归至 397 条；`npm test` 可复验）。
- **接口层 `src/server.ts` + 两个系统模块**：旧插件里耦合 DSH 的 `index.ts` 被替换为 MCP 协议绑定；`doctor.ts`（启动自检与缺件修复引导）与 `workspace.ts`（项目工作区/README/config/日志）支撑环境治理，无任何宿主框架依赖。
- **每连接独立会话**：菜单状态与默认 temp/out 目录均按连接隔离（同名数据并发 solve/refine 不再互踩）；**workspace 沙箱**：一切读写（任务/项目/求解产物，位于 `<workspace>/.crystal/`）限制在声明目录内，项目产物绝不落进包本体目录。

---

## 快速开始

### 0. 前置条件

- **Node.js ≥ 22.7**（开发/测试用 `--experimental-strip-types`；运行产物为纯 JS）
- **SHELX 可执行文件**（`shelxt.exe`/`shelxl.exe` 必需，`shelxs/shelxd/platon` 可选；学术免费但**许可不允许随包再分发**，需用户自备）：
  - 放入本仓库 `bin/`，或
  - 用环境变量 `SHELX_DIR` / 启动参数 `--shelx-dir` 指向已有安装（如 OLEX2 自带的 shelx 二进制目录），或
  - 什么都不配——**LLM 会在会话里收到缺件自检与修复引导**（本地发现 → 下载 → `crystal_config` 持久化 → `crystal_health` 复检，见 §3）。
- 查找/配置优先级：**CLI 显式参数 > `<workspace>/.crystal/config.json` > 默认值**；运行期经 `crystal_config` 修改立即生效并持久化。

### 1. 构建与自检

```bash
npm install        # 运行时依赖仅 @modelcontextprotocol/server + /node（官方 SDK v2）
npm test           # 373/373 全量单测（startup 自检/工作区布局/README 双区/config 往返/debug 捕获评估）
npm run build      # 产出 dist/server.js（单文件 ESM，含 shebang）
npm run doctor     # ★ 人类/CI 自检通道：打印 JSON 健康报告（bin 依赖/工作区/数据）后退出
npm run solve:real # 真实数据端到端：HNO3_auto.ins/.hkl → SHELXS 求解（2 非Q原子 + 60 Q峰；需 bin/shelxs.exe）
npm run e2e:mcp    # MCP 协议级端到端（手写 JSON-RPC 客户端，51 项断言，含真实 solve_xt/solve_xs 与 4 个新工具）
npm run session    # ★ 完整会话记录器：LLM 角色驱动全流程，双向每帧 JSON-RPC 全量落盘
```

### 2. 挂到你的 agent

```json
{
  "mcpServers": {
    "crystal": {
      "command": "node",
      "args": [
        "D:/Crystal Agent Research/crystal-mcp/dist/server.js",
        "--workspace", "D:/你的数据目录"
      ],
      "env": { "SHELX_DIR": "D:/Crystal Agent Research/crystal-mcp/bin" }
    }
  }
}
```

启动参数：

| 参数 | 说明 |
|---|---|
| `--workspace <dir>` | **你的项目文件夹（沙箱根）**：crystal-mcp 在其下创建并维护 `.crystal/` 项目工作区（`origindata/cache/output/backup/logs/projects` + `README.md` + `config.json`，见 §3.1）；项目日志/缓存/产物**只落这里**，绝不写进包本体目录。默认 CWD。 |
| `--data <dir>` | 数据文件目录；默认 config.json `dataDir`，其次 `<workspace>`（origindata 有数据而根目录没有时自动改用 origindata）。 |
| `--name <basename>` | 数据基名（如 `HNO3_auto`）。默认 config.json `name`，其次自动探测：数据目录里唯一的 `*.ins`（其次 `*.res`）基名。 |
| `--shelx-dir <dir>` | SHELX 二进制目录；默认 config.json `shelxDir`，其次 `SHELX_DIR` 环境变量，其次本仓库 `./bin`。 |
| `--gui <path>` | crystal-mcp-gui 包/可执行文件路径（可选人类观看窗口），持久化到 config.json。 |
| `--debug` | debug 模式（默认关）：失败响应记录问题并要求 LLM 写评估；`crystal_debug` 工具可运行期开关。 |
| `--doctor` | 只跑启动自检：打印 JSON 健康报告后退出（exit 0/1），人类/CI 用。 |

### 3. LLM 怎么用（入口：`crystal_menu` + 5 个配套工具）

> **文档三层**（LLM 按环节用 `crystal_docs` 工具自取）：**参考手册（wiki）** [`docs/wiki/00_index.md`](docs/wiki/00_index.md)——全部 option/参数/返回字段/解读规则/已知边界；**操作手册（skills）** [`skills/00_index.md`](skills/00_index.md)——按情境触发的分步 playbook（缺件修复/新数据/续跑）；**实例（examples）** [`examples/README.md`](examples/README.md)——真实数据完整走读。三者随包分发（`files` 含 `docs/wiki`、`skills`、`examples`）。

**启动自检（每连接一次）**：第一次调用任何工具，返回 JSON 会多一个 `startup` 字段——bin 依赖（shelxt/shelxl 必需，shelxs/shelxd/platon 可选）、工作区布局、数据在位情况与紧凑摘要。`ok:false` 时同一字段给 `guidance`：**本地发现目录（discoveredDirs）→ 优先复用；否则请用户从官方站下载（SHELX 学术免费需注册；禁止再分发/非官方镜像）→ `crystal_config {"action":"set","shelxDir":"…"}` 持久化 → `crystal_health` 复检**。这与运行期 `resolveShelx` 同序，自检结论=真实行为。

`crystal_menu` 四个动作：

- `show` — 展示当前菜单层：流程路线 + **当前可执行项**（稳定 `option` id + 位置序号 + 锁定标记）
- `select` — 按 **稳定字符串 `option` id** 执行（推荐；整数 `index` 仅作位置参考，`0` 返回上级，`-1` 存快照，`-2` 结束会话）；带 `inputs` 传参，必填参数缺失会在入口被硬门禁拦截
- `perceive` — 当前层披露文本
- `log` — 操作审计历史

`analysis` 子菜单暴露全部领域能力（`structure_overview` 给周期性全局数据块：HM 空间群/对称操作/每胞成分/不对称单元标注）：

```
structure_overview / structure_summary / structure_focus(原子焦点配位球+坐标证据) / structure_extend(沿键延拓+环识别)
geometry_coordination / disorder_merge / ins_decision / ins_edit / hkl_health / symmetry_expand
template_match / structure_query / structure_panel / mark_fragment / task_notes ...
```

**输出契约（docs/49 §6 分层改造）**：`message` 是单行程序摘要（不重复出现在 result 内）；`result` 是数据通道（坐标/距离/表格/结构化对象）；`verdict`（可选项）是程序观点独立通道——规则分类/启发式标注，每项带 `rule`+`threshold` provenance，LLM 可整体忽略并按数据重算。server `instructions` 只描述能力与不变量，不预设工作路线；方法优劣评价（如哪个求解程序"更好"）由 LLM 自行判断。`solve_xt` 支持 `inputs.hand: 'a'|'b'|'auto'` 择手拍板（默认 auto=程序规则给默认值，两手数据含 Flack 解读标注全量回传）。

#### 3.1 配套工具（项目工作区与环境治理）

| 工具 | 作用 |
|---|---|
| `crystal_health` | 环境自检完整报告 + 缺件修复引导（本地发现/下载指引）+ 复检。 |
| `crystal_config` | 读写 `<workspace>/.crystal/config.json`（shelxDir/dataDir/name/gui）；`set` 即刻生效并持久化。 |
| `crystal_workspace` | 工作区维护：`status` / `refresh_readme` / `backup {label}`（快照→backup/）/ `finalize {label}`（交付→output/）/ `import_data {from}`（收数→origindata 并切换 dataDir/name）。 |
| `crystal_docs` | 读三层文档：`list` 全目录；`read {path}` 取正文（仅 docs/wiki、skills、examples 白名单内）。 |
| `crystal_debug` | 可选 debug 模式（**默认关**）：开启后失败响应自动记录问题并**要求 LLM 写一段评估**（`note` 提交落盘）；`status`/`report` 读回；`enable/disable` 运行期开关。 |
| `crystal_gui` | 人类观看窗口（无头优先，可选）。 |

#### 3.2 项目工作区（`<workspace>/.crystal/`）

server 首次启动即自动创建，**项目产生的日志/缓存/产物一律只在这里**（绝不写进 MCP 安装目录；误指时 startup 有 `isPackageDir` 警告）：

```
<workspace>/
└── .crystal/
    ├── README.md      ★ 拓扑+环境+项目进度+续跑指引：自动区程序维护（启动/项目变动/task_finish 后刷新），
    │                     自由区 LLM/人类手写且刷新时保留 → 「程序+LLM 结合维护」
    ├── config.json    ★ 运行期配置（CLI > config.json > 默认）
    ├── origindata/    ← 原始数据规范位置（import_data 收数处）
    ├── cache/         ← SHELX 运行临时区（cache/conn-*/tmp+out，每连接隔离）
    ├── output/        ← 最终交付归档（finalize / task_finish 自动归档）
    ├── backup/        ← 阶段快照（backup）
    ├── logs/          ← 会话日志 logs/<日期>/session-<连接>.jsonl（新窗口续跑的一手材料）
    └── projects/      ← 任务级隔离：index.json + <项目>/<任务>/{账本,notes,ops,产物}（wiki 06）
```

新窗口接手：读 README → `crystal_health` → `project_list`/`task_switch`（skills/resume-session.md）。

#### 3.3 debug 模式（可选，默认关闭，可剥离）

为测试/排障准备。开启（`--debug` / `CRYSTAL_DEBUG=1` / `crystal_config set debug:true` / 运行期 `crystal_debug {action:"enable"}`）后：

- **程序捕获**：任何失败信号（`error` / `success:false` / 环境不完整）落盘 `<workspace>/.crystal/logs/debug/debug-<日期>.jsonl`，该次响应附加 `debug` 字段**要求 LLM 输出一段问题评估**（做了什么/失败信号/可能原因/下一步）；
- **LLM 评估**：`crystal_debug {action:"note"}` 提交并落盘——与问题条目配对，新窗口用 `crystal_debug {action:"report"}` 读回；
- 逐调用追踪流 `trace-<日期>.jsonl` 诊断慢/卡；`crystal_debug status` 看状态与最近问题；
- **关闭即无痕**：默认关，关闭时零开销、零落盘、响应无任何额外字段；彻底剥离 = 删 `src/debug.ts` + grep `[debug]` 标记行（契约见 wiki 08 §6）。

设计哲学（继承自 crystal-plugin）：**不喂 3D 图给 LLM**——确定性代码把晶体结构算成语义摘要（键长/配位/对称置信/无序提示），LLM 专注做无序/孪晶/策略的语义判断；原子指认（Q 峰判元素）由 LLM 主导，程序只给证据。

---

## 人类 GUI（crystal-mcp-gui）：LLM 调用即自动唤醒的独立窗口

`crystal_menu` 保持无头；人类观看走配套的**原生 GUI**（`../crystal-mcp-gui/`，Rust/egui 独立窗口）：

- **自动唤醒**：LLM 第一次调用本 server 的工具时，事件桥（`src/gui-bridge.ts`）惰性启动 127.0.0.1 事件 hub，写 `<workspace>/.crystal/gui-link.json`（端口+令牌），并拉起已配置的 GUI 独立窗口。
- **实时双面板**：GUI 里 `LLM → MCP`（每次调用的动作/参数）与 `MCP → LLM`（server 返回的完整信息）两条实时 feed；每次 `select`（解单晶步骤）后自动重读当前结构文件推送 3D 刷新。
- **异步解耦**：GUI 是纯只读旁路，人类旋转/缩放/翻日志不影响求解循环；GUI 不存在/崩溃也零影响。
- **双向配置**：
  - LLM 侧：`crystal_gui {action:"configure", path:"<GUI 包目录或可执行文件>"}`（也可启动参数 `--gui` / 环境变量 `CRYSTAL_GUI`）。
  - 人类侧：手动启动 `crystal-mcp-gui --link <workspace>/.crystal/gui-link.json`，或在 GUI 里填 link 文件路径。

GUI 路径相关启动参数：

| 参数 | 说明 |
|---|---|
| `--gui <path>` | GUI 包目录（自动探测 `target/release/crystal-mcp-gui(.exe)` 原生二进制或 `dist/server.js`）或直接给可执行文件路径；持久化到 `<workspace>/.crystal/gui.json`。 |

---

## 目录结构

```
crystal-mcp/
├── src/
│   ├── server.ts        # MCP stdio server（唯一接口层；会话/沙箱/工具注册/startup 注入/README 联动）
│   ├── doctor.ts        # 启动自检：bin 依赖/工作区/数据检查 + 本地发现扫描 + 缺件修复引导
│   ├── workspace.ts     # 项目工作区：布局/README 双区/config.json/会话日志/收数/归档
│   ├── olex2/           # 领域核心（33 模块：解析/几何置信/对称/SQUEEZE/菜单/项目任务…）零修改迁入
│   │   └── __tests__/   # 单测（351 条）
│   ├── adapter/         # SHELX / 在线 CheckCIF / FCF / HKL 适配器（零修改迁入）
│   └── __tests__/       # system 单测：doctor/workspace/debug（22 条）
├── docs/wiki/           # 参考手册（LLM 手册，8 页：契约/菜单/流水线/分析/项目/解读/工作区与自检）
├── skills/              # 操作手册（playbook：environment-setup / new-dataset / resume-session）
├── examples/            # 实例（真实数据完整走读，配 samples/ 可复跑）
├── scripts/
│   ├── solve-real.ts    # 真实数据 SHELXS 端到端验证
│   └── e2e-mcp-client.mjs # MCP 协议级 E2E（手写 JSON-RPC over stdio，44 断言）
├── samples/             # 真实晶体评测数据（Cu-BTB、HNO3_auto）
└── bin/                 # SHELX 二进制（git-ignored，用户自备）
```

## 测试通道：完整会话转录（`npm run session`）

`scripts/session-driver.ts` 是给"看清程序与 LLM 之间所有信息"用的测试通道：一个规则化策略驱动器扮演 LLM（与真实 agent 完全相同的信息位），经 MCP stdio 跑一轮真实会话（原始数据 → SHELXT 求解 → 收集 → 领域分析 → 报告 → 退出），并把：

- ▶ 每条 LLM→server 的 JSON-RPC 请求（工具名 + 完整参数）
- ◀ 每条 server→LLM 的完整返回（菜单文本/结构摘要/焦点坐标数组/可靠性提示/错误，一字不落）
- 🤖 每个「LLM 决策点」：当时看到的依据 + 所做的决策
- ⏱ 每次调用耗时

全量写入控制台与 `.crystal-test/transcripts/session-<时间戳>.md`（不截断）。这是审查"LLM 到底看到了什么"的一手材料，也是未来接 orchestrator（路线 B）的行为基线。

对首份转录的系统性评估（引导分层/数据 vs 断言/周期性概念缺口与改造方向）见 **[docs/archive/49_mcp_interaction_assessment.md](docs/archive/49_mcp_interaction_assessment.md)**；按其 §6 规划完成的改造实施记录（输出分层/择手参数化/周期性数据块/去引导/响应瘦身）见 **[docs/archive/50_interaction_refactor_impl.md](docs/archive/50_interaction_refactor_impl.md)**。

## 已知边界（诚实声明，继承自 crystal-plugin docs/48）

1. ~~**`solve_xt`（SHELXT）产物收集断裂**~~ **已修复（2026-09-11）**：`collectResults` 现识别 SHELXT 的 `<name>_a/_b.res + <name>.lxt` 双手解产物，解析 .lxt 末尾对照表（R1/空间群/Flack_x/化学式），按可解释规则择手（双手都有 Flack → 取 |Flack|→0 的绝对构型手；否则取低 R1），规整为 `<name>.res` 供下游分析/refine 使用，双手文件保留供化学复核，messages 完整披露对照表与择手理由。8 条回归测试（`solve-xt.test.ts`）+ e2e 真实 SHELXT 验证（A R1=0.247 Im-3 | B R1=0.23 I23 Flack=0.49 → 选 B）。**注意：择手是程序给证据，化学式不同的双手（如本例 C41N4O11Cu2 vs C33N12O11Cu2）应由 LLM 复核。** docs/49 §6.2 后择手已参数化：`inputs.hand='a'|'b'` 由 LLM 拍板，`auto` 为程序默认值；双手 Flack≈0.5（无绝对结构信息）与中心对称空间群自动标注。
2. **`perceive` 实为"当前层披露文本"**而非结构摘要（旧形态继承的命名歧义）：真正的结构摘要在 `analysis → structure_summary`。
3. **SQUEEZE 溶剂数值是粗线索**：体积/电子数未与 PLATON/cctbx 对拍校准（方向正确，数值不可作发表依据）。
4. **在线 CheckCIF 走明文 HTTP 到 IUCr**：会外发未发表结构数据；MCP 化后建议在 agent 侧加确认策略（后续版本内置治理）。
5. ~~**solve→refine 的模型交接未自动化**~~ **已修复（2026-09-15）**：refine 现自动检测「.ins 无原子而 .res 有解出模型」并提升（.res→.ins 剥 TREF，messages 披露）；`refine n cycles` 的 L.S. 参数真正写入精修输入（此前被静默丢弃）。
6. SHELXT/SHELXL/SHELXS/PLATON 各有其许可条款，本包不随附、不再分发任何二进制。
7. **本机 shelxl 不写 ACTA CIF（checkcif 端到端受限）**：实测 crystal-mcp/bin 与 OLEX2 自带的 shelxl 2019/3 multi-CPU 构建都只产 .fcf 不产 .cif（ACTA 位置正确亦然；OLEX2 GUI 的 CIF 由其内部生成器产出）。`checkcif` 现会给出带指引的明确错误（换用会写 CIF 的 shelxl 构建，或用外部工具产出 `<name>.cif` 后重试），不再静默失败。
8. ~~**真实工作流反馈的五类缺陷（TPB20260916 MicroED 任务 debug 日志）**~~ **已修复（2026-09-16，v0.4.0）**，20 条回归测试（`debug-workflow-fixes.test.ts`）逐条对应：
   - **SHELXL 致命输入错误被包装成 success**：指令行 >80 列、DELU/SIMU 误用 `">"` 范围等中止曾被报成 `success:true` "Refinement converged: R1=n/a" 且空间群误报 P-1；现 .lst 健康解析（错误横幅 + 0 精修圈）改判 `Refinement aborted: <横幅原文>`、不产空间群名，非致命横幅降级为 `[shelxl] warnings:`。
   - **refine_n 输入覆盖（A/B 对照静默失效）**：默认每次从 dataDir 重拷 .ins，任务目录改模型被静默覆盖（真实事故：Zn/Cu 两轮 R1 四位小数一致）；现 `refine_n {inputs:{insText|insPath}}` 显式模型输入，响应回显 `[model] sha1=` 指纹，任务目录 .ins 较新且内容不同时给覆盖警告；精修门禁放宽（含模型原子的 .ins 即可，无需先 cp .res 种子）。
   - **特殊位置金属 CN 欠计**：邻居枚举曾按标签去重（2 次轴上的 ZN1 得 CN=3，真实 6，CSoM 退化成 C2）；现逐镜像枚举 + 按镜像计数 CN + `op` 给真实对称操作表达式，简并镜像去重，CSoM 用展开后的完整配位球。
   - **约束手写事故**：新增 `constraints_gen` 生成器——环 SADI 仅相邻 1-2 键、DELU/SIMU 显式原子列表按连通片段分块、每行 ≤80 列；配套 skills/rebuild.md（劈裂合并→重指认→约束→精修→读 Q 峰循环 playbook）。
   - **ED/指标提示与导航摩擦**：CELL 波长 <0.1 Å 提示 ED 散射因子、GooF≪1+高 R1 的 σ 偏大解读提示、structure_overview 校验 UNIT 一致性（SHELXL 不查）；`refine_n {stay:true}` 留在当前层、project 节点可直达 analysis 子菜单。

## 与旧实例的关系

| | crystal-plugin（旧） | crystal-mcp（本仓库） |
|---|---|---|
| 形态 | DeepSeek Harness bundle/cordis 插件 | 标准 MCP server（stdio） |
| 可用宿主 | 仅 DeepSeek Harness | 任何 MCP agent |
| 领域核心 | src/olex2 + src/adapter | **同一份，零修改** |
| 交付纪律 | lib/ 进 git 手工同步 + peer 组合拳 | 常规 npm 构建，无宿主包 |
| 并发 | 全局单例菜单状态 | 每连接独立会话 |
| 开发文档 | docs/00-48（HANDOFF/USER_GUIDE/40 评估/48 MCP 化） | 本 README（深度文档指向旧仓库） |

- 架构与设计文档：`../crystal-plugin/docs/`（00 插件标准 → 48 评估与 MCP 化方案）
- 整体评估（稳定性/可用性/缺陷清单）：`../crystal-plugin/docs/40`、`../crystal-plugin/docs/48`
- 用户手册：`../crystal-plugin/docs/USER_GUIDE.md`（领域模块逐一参考；工具描述以本仓库 `crystal_menu` 为准）

## License

MIT（与 crystal-plugin 一致；OLEX2 派生代码遵循其 BSD 许可，见旧仓库 docs/06）。
