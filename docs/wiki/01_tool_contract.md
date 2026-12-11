# 01 · 调用契约（crystal_menu 工具）

> 全部操作通过唯一工具 `crystal_menu` 完成。本页定义调用参数、响应信封与错误语义。功能细节见后续各页。

## 1. 输入

| 字段 | 类型 | 说明 |
|---|---|---|
| `action` | `show` \| `select` \| `perceive` \| `log` | 必填。见 §2。 |
| `option` | string | **主路径**：稳定字符串菜单项 id（如 `"prep"`、`"solve_xt"`、`"structure_focus"`）。仅在 `action:"select"` 下有效，且只在**当前菜单层**解析。 |
| `index` | integer | 兼容/参考路径：正整数=当前可见项位置（**会随前置条件漂移**）；`0`=返回上级；`-1`=保存产物快照；`-2`=结束会话。 |
| `inputs` | object | 菜单项参数，值为 string/number/boolean。各菜单项的参数名见对应功能页。必填参数缺失在入口即被拦截。 |

规则：
- `option` 与 `index` 都缺省（select）→ `error: "select needs option (string id, recommended) or index (integer, reference)"`。
- 无效 option → `error: "No option 'x' at this level; available: <当前层全部 id>"`。
- 无效 index → `error: "No integer index 'N' at this level; available: ..."`。
- 越界 id/index **不会误执行**；硬门禁项即使字符串 id 直选也会被拦（双保险）。

## 2. 四个 action

| action | 作用 | 返回 |
|---|---|---|
| `show` | 渲染当前菜单层（流程路线 + 当前可执行项 + 元操作） | `{node, menu, visibleOptions:[{option,index}]}` |
| `select` | 按 option/index 选择并执行 | 见 §3 |
| `perceive` | 当前层披露文本（该层上下文一句话描述） | `{node, perceive}` |
| `log` | 本连接的完整操作历史（审计） | `{node, history:[{ts,menu,action,index?,option?,result?,error?}], count}` |

`show` / `perceive` **不携带**任何上一次调用残留（无 lastResult）；历史状态只从 `log` 取。

## 3. select 响应信封

成功（常规菜单项）：

```json
{
  "node":    "analysis",
  "option":  "structure_focus",
  "index":   4,
  "message": "…单行短摘要…",
  "result":  { "…数据通道…" },
  "verdict": { "…程序观点通道（可选，仅规则分类类操作有）…" },
  "warning": "…（可选，仅 suggest 门禁跳过前置时）…"
}
```

导航型菜单项（如 `solve`、`analysis`）执行后 `node` 已切换到子菜单，返回的 `menu`/上下文属于**新层**。

### 3.1 三层语义（必须遵守的解读纪律）

| 层 | 内容 | 用法 |
|---|---|---|
| `message` | 单行程序摘要；**同一文本不会在 result 里再出现** | 快速确认发生了什么 |
| `result` | **数据通道**：测量值、坐标（frac+cart+dist+对称操作码）、对照表、结构化对象 | 一切解释/推理的依据 |
| `verdict` | **程序观点通道**：规则分类、启发式标注；每项带 `rule`（规则名）与 `threshold`（实际阈值 vs 观测值） | 参考线索；可整体忽略；与 result 冲突时以 result 重算 |

verdict 典型形态（structure_focus）：

```json
"verdict": {
  "reliability": {
    "confidence": 0.8,
    "flags": [
      { "kind": "solvent-contact", "severity": "notice",
        "detail": "O9(O) @ 2.87Å from CU1A",
        "rule": "contactClass: dist > covalent-sum × 1.25 + 0.2 (bonded upper), dist ≤ vdW-sum + 0.5 (weak upper)",
        "threshold": "bonded ≤ 2.81 Å; weak ≤ 3.61 Å; observed 2.87 Å" }
    ],
    "attention": "…规则陈述文本，无祈使句…"
  },
  "qpeakHints": [ { "id": "Q1", "dist": 2.1, "element": "O/N/C", "interpretation": "…规则解释…" } ]
}
```

### 3.2 失败与警告形态（全部走顶层字段，按 `error` 是否存在区分）

| 情形 | 返回 | 处置 |
|---|---|---|
| 无效 option/index | `{error}` | `show` 后用列出的合法值重试 |
| 缺必填参数 | `{error:"Missing required parameter(s): atom"}` | 补 `inputs` 重试 |
| hard 门禁未满足 | `{error:"Prerequisite unmet: Missing .res …"}` | 先完成前置步骤（如先 solve） |
| suggest 门禁未满足 | 照常执行 + `{warning:"(suggested step, prerequisite unmet but skipped) …"}` | 知悉即可 |
| 执行抛异常 | `{node, error:"Execution failed: …"}` | 读错误文本（如缺文件/缺可执行） |
| 领域操作软失败 | `{node, result, error, message}`（error=领域错误文本） | 同上；`result` 可能仍带部分数据 |
| 返回上级（index 0） | `{node, menu, message:"Returned to parent: …"}` | — |
| `-1` 存快照 | `{node, result:{products:[…]}, message:"Products saved: …"}` 或 `"No products to save…"` | — |
| `-2` 结束会话 | `{node, result:{exit:true}, message:"Session ended…"}` | 之后应停止调用 |

## 4. 会话与状态模型

- **一个 MCP 连接 = 一个会话**。会话内持续维护：当前菜单层 `node`、导航栈、操作历史、上次结果、活动任务。不同连接互不可见。
- **首调用注入**：每个连接第一次工具调用的返回会多一个 `startup` 字段（环境自检：bin 依赖/工作区/数据；只注入一次）——见 [08](08_workspace_and_doctor.md) §3.1。
- `-2`（exit）只返回结束标志；真正断开由你关闭连接完成。断开后状态全部丢弃（持久化内容见 [05](05_data_ins_ledger.md)/[06](06_projects.md)/[08](08_workspace_and_doctor.md)：账本、笔记、项目索引、会话日志落盘于 workspace）。
- 活动任务切换（`task_switch`/`project_new`）后，后续所有菜单项的文件读写都指向该任务目录（数据目录、temp、产物输出全部随之切换），直到再次切换或断开。
- workspace 沙箱：server 以 `--workspace` 启动，一切读写限制在其下的 `<workspace>/.crystal/`；你的数据文件应放 workspace（或用 `--data` 指定；建议 `crystal_workspace import_data` 收进 `origindata/`）。

## 5. 服务器启动参数（供装配方参考，LLM 一般不需要）

```
crystal-mcp --workspace <dir> [--data <dir>] [--name <basename>] [--shelx-dir <dir>] [--gui <path>] [--doctor]
```

- `--name` 缺省自动探测数据目录里唯一的 `*.ins`（其次 `*.res`）基名。
- **配置优先级：CLI 显式参数 > `<workspace>/.crystal/config.json` > 默认/自动探测**；运行期可用 `crystal_config` 工具改 config.json 立即生效（见 [08](08_workspace_and_doctor.md) §3.2）。
- SHELX 可执行查找顺序：`--shelx-dir`/config.json `shelxDir` → 包自带 `bin/` → 环境变量 `SHLEXE` → `PATH`。
- SHELX 工作区在 `<workspace>/.crystal/cache/`（每连接独立 `conn-*/tmp+out`）；收集（collect）把 `.res/.lst/.cif/fcf/mat/pdb` 拷回输出目录（无任务时=连接 out 目录；有任务时=任务目录）。
- `--doctor`：只跑自检、打印 JSON 报告后退出（人类/CI 通道，不启动 stdio 服务）。
- 除 `crystal_menu` 外的配套工具（`crystal_health` / `crystal_config` / `crystal_workspace` / `crystal_docs` / `crystal_gui` / 可选的 `crystal_debug`）见 [08](08_workspace_and_doctor.md) §5。
