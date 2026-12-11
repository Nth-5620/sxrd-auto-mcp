# MCP 规范符合性评估与改进事项

> **文档类型**：工程改进跟踪（Backlog）　**适用读者**：本仓库维护者　**不是** LLM 运行时手册
> **评估基线**：MCP 规范 **2026-07-28**（当前最新修订，2026-07-28 发布；上一版 2025-11-25）
> **代码基线**：从 `crystal-mcp` v0.4.0 复制而来，本仓库起点 **0.5.0**
> **评估方法**：静态代码审查 + 真实协议探针（手写 JSON-RPC over stdio）+ `npm test`(397) + `npm run e2e:mcp`(51)
> **评估结论时间**：2026-12-11（对应本仓库初始提交）

---

## 0. 结论速览

**领域内核与菜单治理是可靠的**：397/397 单测、51/51 协议级 E2E 全绿，真实 SHELXT/SHELXS 求解跑通，
`message / result / verdict` 三层输出契约、稳定 `option` id、硬门禁、审计日志、只读旁路 GUI 均在实现与文档间一致。

**接口层停留在"能用"而非"合规"**。对照 2026-07-28 有 4 项 P0/P1 级落差，以及 1 项安全缺陷（沙箱逃逸）。
其中 **安全缺陷应优先于一切功能项**。

| 级别 | 数量 | 是否阻塞使用 | 代表问题 |
|---|---|---|---|
| **P0** | 2 | 否，但影响所有客户端 | 错误不带 `isError`；状态是隐式连接态（规范 2026-07-28 明确要求改） |
| **P1** | 4 | 2 项影响正确性 | 沙箱逃逸（**安全**）、`structure_summary` 25KB 破坏按需取数、无 annotations、无 cancellation |
| **P2** | 7 | 否 | `ttlMs:0`、输出契约重复、GUI CORS、无 LICENSE… |

**预估工作量**：P0 半天 / P1 1–2 天 / P2 随手 —— 全部改完 3–4 天，**不需要改动 `src/olex2/` 的任何领域逻辑**。

---

## 1. 评估范围与方法

### 1.1 规范基线

| 项 | 值 |
|---|---|
| 最新修订 | `2026-07-28` |
| 已安装 SDK | `@modelcontextprotocol/{server,node,core}` **2.0.0** |
| SDK 最新版 | **2.5.0**（2026-12-08 发布） |
| 关键变化 | 详见 [§2](#2-2026-07-28-关键变化与本仓库的关系) |

### 1.2 验证手段（均为实测，非推断）

```bash
npm test          # 397 单测（领域核心 + system 模块）
npm run e2e:mcp   # 51 项协议级断言（手写 JSON-RPC 客户端，含真实 SHELX 求解）
node dist/server.js --doctor   # 人类/CI 自检通道
```

另有一次性协议探针（未入库），逐项验证：

- `server/discover` 在现代（无 `initialize`）流程下是否工作
- `tools/list` / `tools/call` 的 `resultType`、`ttlMs`、`isError` 实际取值
- 各工具错误路径的返回形态（是否区分协议错误与执行错误）
- 沙箱边界（路径穿越写入是否逃出 `<workspace>/.crystal/`）
- 响应体积（`structure_summary` 的 payload 组成）

### 1.3 实测通过的项（不需要改）

- `server/discover`：**已由 SDK 自动实现**，返回 `supportedVersions: ["2026-07-28"]`、`resultType`、`ttlMs`、`cacheScope`
- 纯现代流程（不调 `initialize`，只在 `_meta` 里带协议版本）：`tools/list` / `tools/call` 全部正常
- `tools/call` 响应自带 `resultType: "complete"`
- 未知工具 → JSON-RPC `-32602`（符合规范：协议错误走 JSON-RPC error）

---

## 2. 2026-07-28 关键变化与本仓库的关系

只列与本仓库**实际相关**的条目。

| 变化 | 规范要求 | 本仓库现状 | 结论 |
|---|---|---|---|
| **移除协议级 session** | 服务器要用**显式 handle** 跨调用关联状态 | 用连接态（`MenuToolState`） | ❌ **P0-2** |
| **`server/discover` 必须实现** | Servers **MUST** implement | SDK 2.0.0 已自动实现 | ✅ 已满足 |
| **`resultType` 必填** | 所有 result 带 `complete`/`input_required` | SDK 已填 `complete` | ✅ 已满足 |
| **`ttlMs`/`cacheScope` 必填** | 可缓存结果需带 | SDK 填默认 `ttlMs:0, cacheScope:private` | ⚠️ **P2-1**（合法但不可缓存） |
| **`inputSchema`/`outputSchema` 放宽到完整 2020-12** | 支持任意关键字 | 只用最基础 object schema；无 `outputSchema` | ⚠️ **P1-2** |
| **`structuredContent` 可为任意 JSON** | 鼓励结构化返回 | 完全没有使用 | ⚠️ **P1-2** |
| **工具注解（annotations）** | 可选但强烈建议 | 完全未设置 | ⚠️ **P1-3** |
| **取消（`notifications/cancelled`）** | 收到后 SHOULD 尽快停止、MUST NOT 再发消息 | 无任何支持 | ⚠️ **P1-4** |
| **确定性工具顺序** | **SHOULD** 返回稳定顺序以利缓存 | 注册顺序固定，天然满足 | ✅ 已满足 |
| **Roots / Sampling / Logging 废弃** | 新实现不应再采用 | 未使用（日志写文件、目录走参数） | ✅ 方向正确 |
| **Tasks 扩展移出核心** | 变为 `io.modelcontextprotocol/tasks` 扩展 | 未使用 | ✅ 无需引入（见 §5） |

---

## 3. P0 —— 影响所有客户端，建议第一优先

### P0-1　`crystal_menu` 的错误不带 `isError`

**问题**：规范把工具错误分两类——协议错误（JSON-RPC `error`）与**工具执行错误**（`isError: true`）。
后者是"模型可据此自我纠正并重试"的唯一通道。本仓库唯一主入口 `crystal_menu` 把所有错误都报成**成功结果**。

**实测**（同一台 server）：

```
crystal_menu  bad option      → isError=undefined  body.error="No option 'zzz'..."
crystal_menu  missing param   → isError=undefined  body.error="Missing required parameter(s): atom"
crystal_config bad dir        → isError=true       ← 正确
crystal_docs  bad path        → isError=true       ← 正确
crystal_debug note off        → isError=true       ← 正确
```

**影响**：Claude Desktop 一类客户端只对 `isError: true` 做错误呈现与重试引导；
对 `crystal_menu` 的"选错 option / 缺参 / 门禁未过"会当正常返回静默吞掉，LLM 也失去纠错信号。
这直接削弱了本项目最核心的"硬门禁"设计。

**根因**：`src/server.ts` 的 `finishTool()` 已有 `opts.isError` 参数，但 `crystal_menu` 的调用点从不依据
`payload.error` 传它（其余 5 个工具都传了）。

**修法**（一处改完全部工具一致）：

```ts
// src/server.ts  finishTool()
const isError = opts.isError || typeof payload.error === 'string'
```

同时确认：`warning`（suggest 门禁跳过）**不应**触发 `isError`——它不是失败。

**验收**：新增 E2E 断言——`select {option:"nonexistent"}` 的 `result.isError === true`；
`suggest` 门禁跳过时 `isError` 为 `undefined`。

---

### P0-2　整套状态是"隐式连接态"，正是 2026-07-28 要改掉的做法

**规范原文**（Stateful Tools，非规范性但有明确导向）：

> MCP has no protocol-level session, so a server cannot rely on implicit per-connection state
> to relate one tool call to the next. Servers that need to maintain state across calls should
> do so by returning an explicit handle from a creation tool and accepting that handle as an
> argument on subsequent calls.

**现状**：`MenuToolState`（`currentNodeId` / `navStack` / `activeTaskKctx` / `history`）全部挂在连接上
（`src/server.ts` 的 `Session`）。

**为什么现在还能用**：stdio 下"一连接 = 一个 agent 会话"成立，所以本地场景没问题。
但它直接排除三类场景：

1. **进程重启 / 新窗口续跑** —— 菜单层与活动任务全部丢失，只能靠 README + 文件重建
   （这正是 `skills/resume-session.md` 存在的原因）；
2. **同连接并发** —— 两个 `select` 同时改 `currentNodeId` 必然互踩；
3. **网关/代理多路复用** —— 一个 server 实例转发给多个 agent 时状态串台。

**修法**（规范给的解法很轻）：

- `crystal_menu {action:"show"}` 在结果里返回 `sessionId`（不透明串，如 `ses_<uuid>`）；
- `select` / `perceive` / `log` 接受**可选** `sessionId`；缺省时回退到连接态（完全向后兼容）；
- 服务端用 `sessionId` 索引状态：内存 Map + 落盘 `.crystal/sessions/<id>.json`；
- 声明生命周期（规范要求"在创建工具描述里说明保留期"），如"会话 24h 无活动后过期"；
- 过期/未知 handle 返回**工具执行错误**并说明原因，让模型能重建。

**收益**：`resume-session` 从"读 README 猜状态"变成"带 handle 精确续跑"；并发安全；可上代理。

**注意**：这是本清单里唯一**需要改协议契约**的项，会牵动 `docs/wiki/01_tool_contract.md` 与
`02_menu_governance.md`。建议先做 P0-1（低风险），再单独一个 PR 做此项。

---

## 4. P1 —— 正确性与安全问题

### P1-1　`name` 未校验 → 沙箱逃逸（**安全问题，优先修**）

**实测复现**：

```jsonc
// 1) 把数据基名改成带穿越的名字
crystal_config {"action":"set","name":"../../zz"}
// 2) 正常 prep
crystal_menu   {"action":"select","option":"prep"}
// → "Inputs prepared: .ins, .hkl"
// → 实际写入 <workspace>/.crystal/cache/zz.ins     （应为 .crystal/cache/conn-*/tmp/zz.ins）
```

**根因**：`src/olex2/runcore.ts` 的 `prepareWorkspaceEx()` 用
`join(ctx.tempDir, ctx.name + '.ins')`，**不做 normalize/前缀校验**。解析验证：

```
name = "../../zz"
insDst → <ws>/.crystal/cache/zz.ins          ← 逃出按连接隔离的 tmp/
name = "../../../../zz"
insSrc → D:\<仓库根>\zz.ins                   ← 逃出 workspace 本身
```

`crystal_config` 的 `set` 对 `name` 完全不做校验（`shelxDir` 有 `isDirectory` 检查，`name` 没有）。

**同一类问题**：`crystal_workspace {action:"import_data", from:"<workspace 外的任意目录>"}` 实测可从外部
目录拷入。这条**可能是有意设计**（用户数据常在别处），但与 README/wiki 08 反复承诺的
"一切读写限制在 `<workspace>/.crystal/`"矛盾，且构成任意目录读取原语。

**修法**：

1. `crystal_config` set 时校验 `name`：`^[A-Za-z0-9._-]+$` 且不含 `..`；
2. `prepareWorkspaceEx()` 所有 `join` 之后统一 `assertInside(baseDir, resolvedPath)`——
   宁可抛错也不静默写到沙箱外；
3. `import_data.from` 二选一：
   - **收紧**：限制在 workspace 内（推荐，符合沙箱承诺）；
   - **知情放宽**：保留外部读取能力，但在工具描述里明说"会读取 workspace 外目录"，
     并作为 `openWorldHint: true` 的注解项。

**验收**：新增回归测试——`name` 为 `../../x` 时 `crystal_config set` 必须拒绝；
`prep` 在恶意 `name` 下不得在 `.crystal/cache/` 之外产生任何文件。

> 这条与其余项独立，**建议立刻单独提交修复**，不要等 P0 一起发。

---

### P1-2　无 `outputSchema` / `structuredContent`，且部分字段双重编码

**现状**：`tools/list` 里 7 个工具只有 `name / title / description / inputSchema`
（实测）。所有返回是 **JSON 字符串塞进 `content[0].text`**，客户端只能当不透明文本。

**具体损害**：

- `structure_query` 的 `result.detail` 是**字符串形态的 JSON**（`typeof === 'string'`，需二次 `JSON.parse`）
  ——16.6 KB 双重转义，白白多一层引号开销与解析负担；
- 客户端无法按 schema 路由/校验/生成 UI；
- 规范建议"返回 structured content 时同时保留序列化 JSON 的 TextContent 块"——本仓库只有后者。

**修法**：

1. 给 `crystal_menu` 定 `outputSchema`（字段：`node / option / index / message / result / verdict / warning / error`）；
2. 返回时同时给 `structuredContent`（保留 text 备用，符合规范的双轨建议）；
3. `structure_query.detail` 改为真正的数组/对象，不要预序列化。

**注意**：`result` 的形态随 option 变化，`outputSchema` 只能描述外层信封，
内层用 `additionalProperties: true` 放开——这是合法且常见的做法，不要试图穷举所有 option。

---

### P1-3　没有任何 tool annotations → 客户端无法区分"只读 / 破坏性 / 外发"

**规范默认值**：`readOnlyHint=false`、`destructiveHint=true`、`openWorldHint=true`。

**现状**：7 个工具全部未设置 ⇒ 等于告诉客户端"**全都可能破坏环境、全都连外网**"。
这在本 server 上后果很具体：

| 工具 / 动作 | 应设注解 | 理由 |
|---|---|---|
| `crystal_docs` | `readOnlyHint: true` | 只读文件 |
| `crystal_health` | `readOnlyHint: true` | 纯 stat 检查 |
| `crystal_menu` 的 `show`/`perceive`/`log` | `readOnlyHint: true`（若拆分） | 不改状态 |
| `structure_*` / `hkl_health` | `readOnlyHint: true` | 纯分析 |
| `checkcif` | `openWorldHint: true` + 需确认 | **明文 HTTP 外发未发表结构到 `vm02.iucr.org`** |
| `import_data` / `finalize` / `task_finish` | `destructiveHint: true` | 写盘、可持续化 |

**关键点**：现状把最重要的那个"要确认"的信号淹没了。`checkcif` 是唯一真正需要人类确认的操作
（`src/adapter/checkcif.ts` 的 `DEFAULT_ENDPOINT` 是 `http://`，非加密），却和 `show` 享受同样的默认注解。

**修法**：工具级注解只能粗粒度（`crystal_menu` 一个工具承载 4 个 action + 20+ option）。
两个选择：

- **保守**：`crystal_menu` 设 `openWorldHint: true`（因为内含 checkcif），其余工具按上表；
- **更好**：把 `checkcif` 拆成独立工具 `crystal_checkcif`，单独标注 `openWorldHint + destructiveHint`，
  主菜单里保留一个指向它的提示。这也是唯一值得拆出来的 option。

---

### P1-4　无 progress / 无 cancellation，且内部超时比客户端默认超时更久

**事实**：

- SHELX 子进程 `timeout: 120000`（`src/olex2/runcore.ts`）；
- SDK 侧 `DEFAULT_REQUEST_TIMEOUT_MSEC = 60000`；
- 全仓库 `grep -rn "cancelled\|AbortSignal\|progressToken"` → **零命中**。

**后果**：若客户端用 SDK 默认值，**refine 会在 60s 被判超时，而 SHELX 仍在后台跑并继续写 temp**。
规范要求收到 `notifications/cancelled` 后 SHOULD 尽快停止、MUST NOT 再为该请求发消息——当前完全无法响应。

**修法**：

1. `registerTool` 回调接 `extra.signal`，透传给 `execFile` 的 `AbortSignal`
   （已有 `killRunningShelx()`，接上即可）；
2. `solve_*` / `refine_n` 用 `notifications/progress` 报"第 n 圈 / R1=…"，
   让客户端能把超时重置（`resetTimeoutOnProgress`）；
3. 把内部 120s 超时做成 `crystal_config` 可配项，并在工具描述里写明**预期耗时**
   （例如"典型 refine 5–40s，大结构可达 2min"），避免客户端先超时。

---

## 5. P2 —— 贴合度改进（随手可做）

| # | 问题 | 证据 / 落点 | 修法 |
|---|---|---|---|
| **P2-1** | `ttlMs: 0` → `tools/list` 不可缓存，每轮重取 9.3 KB | 探针实测；SDK 已提供 `cacheHints` 选项 | `new McpServer(...,{cacheHints:{'tools/list':{ttlMs:3_600_000,cacheScope:'private'}}})` |
| **P2-2** | `structure_summary` 单次 25 KB，`semantics.atoms` 10.5 KB + `fragments` 9.1 KB 全量内联 | 实测 payload 组成 | `semantics` 只留 `summary/cell/spaceGroup/overview/anomalies/focusHints`；`atoms/bonds/fragments` 移到 `structure_query` 按需取。预期 25 KB → 2 KB |
| **P2-3** | 输出契约"`message` 不重复"被违反 | `structure_panel`：`message === result.panel === result.messages[0]`（393 字符三份）；`constraints_gen` 同 | 从 `result` 里移除 `messages[]`/`panel`，只留数据通道 |
| **P2-4** | GUI hub `access-control-allow-origin: *`，token 走 query，广播完整 args/result | `src/gui-bridge.ts` | 去掉 `*`（或限制为 `null` origin）；token 改 Header |
| **P2-5** | 错误/提示文案不一致：`prep` 返回 `copied:[".ins",".hkl"]`，看不出拷了哪个基名 | `src/olex2/runcore.ts` | 改回真实文件名 |
| **P2-6** | `perceive=structure summary` 文案错误（实际返回 `node.disclose`） | `src/server.ts` 工具描述 | 改为 `perceive=current-level disclosure text` |
| **P2-7** | 仓库无 `LICENSE` 文件（README 声明 MIT，`files` 也未包含） | `ls LICENSE*` → 0 | 补 MIT LICENSE，加入 `package.json` 的 `files` |
| **P2-8** | `crystal_docs` 整篇返回，无锚点/分页 | 512 KB 上限但单篇最大 7 KB，实际不触发 | 低优先；可选加 `#section` 锚点参数 |
| **P2-9** | 无 `Prompts` | `prompts/list → -32601`（实测） | 可选：把两个 playbook 注册成 Prompt 卡片 |
| **P2-10** | 无 `icons` | — | 纯装饰，可跳过 |

---

## 6. 建议**不**做的事（避免过度设计）

| 不建议 | 理由 |
|---|---|
| **把 `crystal_docs` 拆成 MCP Resources** | 2026-07-28 对 `resources/read` 强制 `ttlMs`/`cacheScope`，且 Resources 是"客户端主动挂载"语义，与"agent 按需自取 playbook"不符 |
| **接入 Tasks 扩展** | `refine_n` 最长 120s，progress + signal 就够；Tasks 会把简单流程复杂化 |
| **把 `crystal_menu` 拆成 7 个独立工具** | 单入口 + 稳定 option id 是本设计最大价值（参数格子 + 审计 + 硬门禁）。规范不要求"一功能一工具" |
| **接 Sampling / Roots / Logging** | 2026-07-28 已把这四者**标记废弃**（SEP-2577）。当前"日志写文件、目录走参数"恰是规范建议的迁移方向 |
| **升级 SDK 到 2.5.0 以外的新大版本** | 2.0.0 已支持 2026-07-28（`server/discover` 都是 SDK 自动实现的）。升 2.5.0 可选，但**不是合规前提**；先做 P0/P1 收益更大 |

---

## 7. 落地顺序建议

```
第 1 步  P1-1 沙箱逃逸（安全，独立 PR，立刻）
第 2 步  P0-1 isError（一处改，配 E2E 断言）
第 3 步  P1-3 annotations（纯声明，零风险）
第 4 步  P2-6 / P2-5 / P2-7 / P2-1（文案 + LICENSE + 缓存，半天）
第 5 步  P1-2 outputSchema + structuredContent
第 6 步  P2-2 / P2-3 输出瘦身与契约修正
第 7 步  P1-4 progress + cancellation
第 8 步  P0-2 显式 handle（单独 PR，改协议契约，需同步两份 wiki）
```

**每步的完成定义（DoD）**：

1. 代码改动 + 至少 1 条新增回归测试；
2. `npm test` 全绿、`npm run e2e:mcp` 全绿；
3. 若改动了 LLM 可见的契约，同步更新 `docs/wiki/` 对应页；
4. `CHANGELOG.md` 按 [Keep a Changelog](https://keepachangelog.com/) 增加条目；
5. 版本号按 §8 的规则递增（patch 修复 / minor 新增）。

---

## 8. 待决问题（需要产品决策）

1. **`import_data.from` 要不要保留外部目录读取能力？**
   收紧符合"沙箱"承诺；放宽符合真实使用（用户数据常在别处）。建议：默认收紧，
   需要外部路径时要求显式 `allowOutside: true`，并在返回里披露读取了哪些外部路径。

2. **`checkcif` 要不要拆成独立工具？**
   拆了注解更准确（唯一需要人类确认的操作），但会增加工具数量、破坏"单入口"叙事。
   建议拆——它是唯一真正 `openWorld` 的操作。

3. **`sessionId` 过期策略**取多久？
   规范化建议"在创建工具描述里说明保留期"。建议 24h 无活动过期，与大多数 IDE 会话一致。

4. **是否升级 SDK 到 2.5.0？**
   2.0.0 已满足合规。2.5.0 带来的是 SDK 内部改进与更完整的现代协议 API。
   建议：P0/P1 做完后单独评估，不要与功能改动混在一个 PR。

---

## 附录 A　规范条目 → 本仓库落点速查

| 规范条目 | 本仓库落点 | 状态 |
|---|---|---|
| Tool `name`（1–128 字符，`[A-Za-z0-9_.-]`） | 7 个工具名均合规 | ✅ |
| `inputSchema` 必须是合法 JSON Schema | `fromJsonSchema()` + `additionalProperties:false` | ✅ |
| 无参数工具用 `{type:"object",additionalProperties:false}` | `crystal_health` / `crystal_debug` 等均如此 | ✅ |
| 工具顺序确定性 | 注册顺序固定 | ✅ |
| `tools/call` 错误分两类 | 协议错误 ✅ / 执行错误见 **P0-1** | ⚠️ |
| `outputSchema` / `structuredContent` | 未使用 → **P1-2** | ❌ |
| `annotations` | 未使用 → **P1-3** | ❌ |
| `ttlMs` / `cacheScope` | 默认 `0`/`private` → **P2-1** | ⚠️ |
| 取消通知 | 不支持 → **P1-4** | ❌ |
| Progress 通知 | 不支持 → **P1-4** | ❌ |
| 显式状态 handle | 连接态 → **P0-2** | ❌ |
| stdio：stdout 只写 MCP 消息 | 日志全走 stderr | ✅ |
| stdio：消息不含内嵌换行 | SDK 序列化保证 | ✅ |

## 附录 B　实测探针输出摘录

```
server/discover            → supportedVersions: ["2026-07-28"], resultType: "complete"
tools/list                 → 7 tools, ttlMs=0, 无 annotations/outputSchema/icons
tools/call(resultType)     → "complete"
unknown tool               → JSON-RPC -32602 "Tool ... not found"
menu bad option            → isError=undefined   ← P0-1
config bad dir             → isError=true
structure_summary payload  → 25,756 chars（semantics 24,722）
structure_panel            → message === result.panel === result.messages[0]
name="../../zz" + prep     → 写入 .crystal/cache/zz.ins（逃出 conn-*/tmp）
```
