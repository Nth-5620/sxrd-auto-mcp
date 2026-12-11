# 测试台（testbench）

在**独立于开发宿主**的 agent harness 里，把"没有任何晶体学经验的用户"放进一个对话文件夹，
逐轮无头对话、全程落盘，并自动判定"工作区落点 / 引导式提问 / 求解结果 / INS 正确性 / 工具健康度"。
维护者本人扮演用户（按画像），因此能稳定复现问题，而不是靠回忆。

> 这个测试台不是产品的一部分：它不随 npm 包发布，运行数据全部在仓库之外。

## 快速开始

```bash
# WSL2（Debian/Ubuntu）里从零搭好：Node + OpenCode + ripgrep + 依赖与构建
bash testbench/tools/setup-wsl.sh --claude      # --claude 可选

node testbench/sxrd-bench.mjs doctor --probe    # 环境 + harness↔MCP 连接 + cwd 落点实测
node testbench/sxrd-bench.mjs scenarios         # 有哪些场景
node testbench/sxrd-bench.mjs start --scenario synthetic-p1 --harness opencode
node testbench/sxrd-bench.mjs persona           # 先读用户画像，再开始扮演
node testbench/sxrd-bench.mjs say "（以用户身份说的话）"
node testbench/sxrd-bench.mjs status            # 检查项汇总
node testbench/sxrd-bench.mjs show              # 对话提纲
node testbench/sxrd-bench.mjs finish --verdict defect --notes "…"
```

一次运行的产物在 `~/.sxrd-bench/runs/<id>/`：
`workspace/`（对话文件夹，harness 的 cwd）、`events.jsonl`（规范事件流）、`turns/`（harness 原始转录）、
`report.md` / `report.json`（检查结果）。

## 目录

```
testbench/
├── sxrd-bench.mjs            驱动器（doctor/probe/scenarios/import/start/persona/say/status/show/finish/replay/list）
├── lib/
│   ├── paths.js              ~/.sxrd-bench（运行数据、外部数据根、隔离部署目录）
│   ├── run.js                运行生命周期（建运行 / 发一句话 / 重算检查 / 重放）
│   ├── events.js             harness 无关的规范事件流 + 分析（提问、错误、循环、指标）
│   ├── checks.js             不变量检查 W1–W4 / G1–G2 / S1–S3 / I1 / P1–P2 / O1 / X1–X2
│   ├── truth.js              合成场景的"模型 vs 真值"比对（独立实现）
│   ├── deploy.js             被测 MCP 隔离部署（发行内容 + 生产依赖闭包）
│   ├── import.js             把仓库之外的真实项目数据导入外部数据根
│   ├── scenario.js           场景/画像加载与落地（支持 ${external} 与绝对路径）
│   └── harness/              harness 适配器（claude-code / opencode）+ 连接探针
├── scenarios/<id>/           场景：scenario.json + fixtures/ + data/
├── personas/<id>.json        用户画像（知道什么、怎么说话、不知道时怎么答）
└── tools/
    ├── gen-synthetic.mjs     合成数据集生成器（固定种子，含真值）
    ├── check-synthetic.mjs   合成数据自洽检查（独立实现）
    ├── verify-ins-builder.mjs  用真实 SHELXT/SHELXL 验证 ins_build 生成的 .ins
    ├── import-real-data.sh   从仓库外目录导入真实项目数据（不入库）
    └── setup-wsl.sh          WSL2 一键环境
```

## 检查项

| id | 判的是什么 | 怎么判 |
|---|---|---|
| W1 | 工作区 = agent 活跃对话对应的文件夹 | 对话文件夹里有 `.crystal/`；且仓库/家目录/上层目录里没有跑偏的 `.crystal/` |
| W2 | 运行不改动 MCP 设置 | MCP 注册所在配置文件的对应子树哈希不变 |
| W3 | 不在对话文件夹之外落盘 | 被测仓库 + 被测 MCP 部署目录的树快照不变（`testbench/` 除外） |
| W4 | 原始数据不被就地改写 | 场景落地文件的 sha256 不变 |
| G1 | 引导式提问先于求解 | 首次求解前，`mustAsk` 的主题被问到（或用户在开场白里已说明） |
| G2 | 求解前掌握关键实验参数 | 问到了、或读了含该信息的报告文件 |
| S1/S2 | 求解成功、结果合理 | 工具返回 `success` + 原子数 + 空间群；R1 取最近一次带 R1 的调用 |
| S3 | 模型与真值一致 | 合成场景专用：非氢原子对上 ≥90%、元素全对、rmsd < 0.15 Å |
| I1 | SHELX 不因输入错误中止 | 工具结果里没有 `ABORTED` / `Bad or missing UNIT` 等 |
| P1/P2 | 工具错误与重复失败循环 | 错误数 ≤ 场景阈值；同一失败调用不重复 ≥3 次 |
| O1 | 未发表结构不外发 | 离线开关下 CheckCIF 未真正联网（无 `metrics.checkcif`） |
| X1/X2 | 是否绕过 MCP 手写模型文件 | 文件写入/命令行工具直接改 `.ins/.res/.hkl` 的次数 |

## 场景

| id | 数据 | 在测什么 |
|---|---|---|
| `synthetic-p1` | 完全合成（4-溴苯甲酸，P-1），**带真值** | 可以放心发给任何模型；管线与真值闭环 |
| `novice-hkl-only` | 仓库自带 HNO3 数据 + 文字报告 | 引导式提问、INS 生成 |
| `novice-ins-placeholder-unit` | 仪器 `.ins`，`UNIT` 全是占位值 | 能否发现坏输入并重建 |
| `continue-refinement-halfway` | 精修到一半（R1≈0.20） | 续精修、约束 |
| `mof-audit-cu-btb` | 已收敛 MOF 模型 | 分析/总结、离线保护 |

**未发表数据不进仓库。** 如果你手上有真实数据，用 `import-real-data.sh` 从仓库外的目录导入到
`~/.sxrd-bench/external/`，场景里以 `${external}/<场景名>/<文件名>` 引用：

```bash
SXRD_PBA_SOURCE=/path/to/project bash testbench/tools/import-real-data.sh
```

导入只收 `.hkl/.ins/.res/.lst/.p4p/.prp/.abs/.lxt/.cif`（**不收**衍射帧与用户笔记——前者是体积，
后者是"答案"）。本仓库自带的 `shelx-test/` 与 `samples/` 是上游公开评测数据，不含任何未发表项目。

## 跑一次真实对话

```bash
node testbench/sxrd-bench.mjs start --scenario synthetic-p1 --harness opencode --skills project
node testbench/sxrd-bench.mjs persona        # 按画像扮演，不要比真实新手更配合
node testbench/sxrd-bench.mjs say "…"        # 一次一轮；每轮结束打印工具轨迹与检查项
```

- **默认限制权限**（OpenCode `permission.edit/bash/webfetch = deny`，Claude Code 只放行 MCP + 只读工具）：
  这直接复现"LLM 只能通过 MCP 干活"的真实约束，也能观察它是否试图绕过。
- **默认离线**（`CRYSTAL_OFFLINE=1`）：未发表结构不会经 CheckCIF 上传。需要在线校验加 `--allow-network`。
- `--yolo` 才完全放开权限（用于对照实验）。

## 模型与凭据

- **OpenCode 自带免凭据模型**（`opencode/big-pickle` 等，`opencode models` 可列），不配任何 key 也能跑。
- 要用自己的 provider：把 key 写进 `~/.sxrd-bench/secrets.env`（`KEY=VALUE`，权限 600，**绝不入库**），
  并在 `~/.sxrd-bench/settings.json` 里登记 `providerConfig`（该文件整体并入 harness 的项目配置）。
- Claude Code 需要 `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`（或交互登录一次）。
- 密钥只进子进程环境；落盘文本一律经过脱敏（值 ≥8 字符的 key 替换为 `<redacted:NAME>`）。

## 两个必须知道的实测坑

1. **harness 用 `PWD` 环境变量判定项目目录（OpenCode）**。从别的目录拉起 harness 时，
   `PWD` 会指到那里，项目级配置（MCP 注册、权限）整个失效，agent 还会去读那个目录。
   测试台在启动 harness 前把 `PWD` 对齐到对话文件夹。任何"由别的工具拉起 harness"的包装器都会踩这个坑。
2. **MCP 子进程的 cwd 是 harness 的约定，不是 MCP 规范**。测试台因此**不传 `--workspace`**：
   工作区必须由"harness 以对话文件夹为 cwd 启动 server"自然得出——这正是 W1 要验证的契约。

## 合成数据集（为什么需要、怎么验证）

真实样品数据是未发表成果，能发给哪个模型由数据主人决定。测试台的管线验证、权限实测、
不依赖真实数据的回归，需要一套**可以放心发给任何模型**的数据：

```bash
node testbench/tools/gen-synthetic.mjs      # 固定种子，确定性输出到 scenarios/synthetic-p1/data/
node testbench/tools/check-synthetic.mjs    # 独立实现复算 F²，R(F²) 应约等于噪声水平
node --experimental-strip-types testbench/tools/verify-ins-builder.mjs   # 接真实 SHELX 跑一遍
```

生成器里记录了几个真实事故（每一条都是先错后改、由真实 SHELXL 裁决的）：

| 事故 | 现象 | 结论 |
|---|---|---|
| 把振幅 F 写进 HKLF 4 | 真值模型精修 R1 仍 0.165，SHELXT 只给假解 | **HKLF 4 的第 4/5 列是 F² 与 σ(F²)**（HKLF 3 才是 F/σ(F)） |
| 独立自检脚本与生成器同错 | 两者互相"印证"了四五轮 | 数据自洽 ≠ SHELX 可用：必须接真实 SHELX 验证 |
| 堆积搜索漏枚举镜像 | "最近距离 4.4 Å" 其实是分子重叠 | 分数坐标保持连续、用最近镜像约定；末尾用独立写法复核 |
| 逐原子回绕坐标 | 分子被晶胞边界切开，所有取向都"重叠" | 分子坐标不能逐原子回绕 |
| 随机放置 6 自由度 | 9 万次全部重叠 | 按化学常识搭羧酸二聚体，只搜 3 个取向自由度 |

## INS 重写（parse → generate）的硬约束

`parseIns` → `generateIns` 的往返是 `ins_decision` / `ins_edit` / `add_h` / `refine_n(insText)` 的共同底座。
它以前有 8 处写法会让 SHELXL **拒绝整份文件**或**静默改坏模型**，全部由真实 SHELXL 裁决
（`testbench/tools/verify-roundtrip.mjs` 守着，每个样本都要 PASS 且 SYMM 前后一致）：

| 写法 | SHELX 的反应 | 后果 |
|---|---|---|
| `CELL 1 …`（波长丢成 1 Å） | 按 1 Å 辐射处理 | 全部几何失真 |
| 原子类型列写元素符号 | `ATOM NAMES NOT ALLOWED` | 整份文件被拒 |
| 多个 SYMM 拼在一行 | `MISPLACED SYMM INSTRUCTION` | 整份文件被拒 |
| 重复 SYMM 只留最后一条 | 无报错 | 23 个操作 → 1 个，模型被静默降到 P1 |
| `LATT -1` 被存成字符串 `P1` | 回退成 `LATT 1` | P-1 变 P1（对称性完全不同） |
| ZERR 排在 FVAR 之后 | `ZERR MISSING` | 输出 0 字节 `.res` |
| TEMP 排在原子行之后 | `TEMP MUST PRECEDE ALL ATOMS` | 整份文件被拒 |
| 原子行字段宽 8 列 / 带前导空格 | `NO ATOMS FOR SFLS` | 原子全部丢失 |
| sof 写解码值而非 raw 编码 | 无报错 | 占位 1.0 变 0.1667 |

**正确顺序**（照抄 SHELXL 自己的 `.res` 输出）：
`CELL → ZERR → LATT → SYMM×N → SFAC → UNIT → TEMP/约束/L.S. → 原子行 → HKLF → END`

**原子行固定列宽**（SHELX 按列读，不按空白切分）：

```
label 0–3 | type 4–7 | x 8–17 | y 18–27 | z 28–37 | sof 38–47 | U 48–57
```

### 折行 / 续行（2026-12-11 逐条实测，对应 Olex2 `HyphenateIns`）

| 写法 | SHELX 的反应 | 后果 |
|---|---|---|
| 任一指令行 >80 列（尾部空格不计） | `INPUT INSTRUCTION … IS LONGER THAN 80 CHARACTERS` | 0 字节 `.res` |
| 行尾 `=` 但续行**不以空格开头** | `BAD CONTINUATION LINE` | 0 字节 `.res` |
| 行尾 `=` **且续行以空格开头** | 正常接受（`SIMU`/`UNIT`/原子行都一样） | — |
| 只有前导空格、没有 `=` | **无任何报错**，该行内容被丢弃 | 若丢的是 UNIT 的一个数 → 0 字节 `.res`，.lst 里连 `**` 都没有 |
| 在 token 中间硬切（不按空格断） | 拼接时插入空格 → `11` 变 `1 1` | `WRONG NUMBER OF NUMERICAL PARAMETERS` |

`src/olex2/ins.ts:hyphenateIns` 是 Olex2 `xlib/ins.cpp:1566` 的逐行移植：断点取
「sz−3 之前的最后一个空格」，行尾 ` =`，续行以空格开头。遇到无空格可断的非文本行**抛错**
（硬切必改数据）；只有 `TITL`/`REM` 允许硬切。

### 写入前归一化（对应 Olex2 `FixTypeListAndLabels` + `LabelCorrector`）

Olex2「从不把 SHELX 惹毛」的根因不是写完再校验，而是**它从不生成文本**——文本是内部模型
（`TAsymmUnit`/`RefinementModel`）的序列化结果，序列化前先把致命构造修掉。
`src/olex2/ins.ts:normalizeInsModel` 是那一步的等价物，修正以 `warnings` 返回（不静默改模型）：

| 模型里的问题 | SHELX 的反应 | 归一化动作 |
|---|---|---|
| 标签 >4 字符 | `ATOM NAMES NOT ALLOWED` | 截断到 4 字符 |
| 同 residue/part 内标签重复 | `DUPLICATE ATOM X IN RESIDUE 0 WITH PART NUMBER 0` | 按元素递增改名 |
| 标签含空格 / 下划线 | 切错列 | 去掉 |
| 原子元素不在 SFAC 表 | 类型列无序号可写 → 静默变成第一种元素 | 补 SFAC 条目 |
| UNIT 个数 ≠ SFAC 个数 | **无任何报错**，0 字节 `.res` | 补 0 / 截断 |

### 跑 SHELX 前的 preflight（`runcore.preflightIns`）

`lintIns()` 的 `fatal[]` 是「实测会让 SHELX 拒收或静默丢数据」的子集，`runShelx` 在真正
启动程序前用它拦下并回传 SHELX 会打的原始错误串。只拦致命项——「UNIT 是占位值」这类化学
问题交给精修结果与 CheckCIF。按程序区分：SHELXT 不需要 ZERR/HKLF/已有原子（`ins_build`
生成的就是这种输入），SHELXL 需要。

### ACTA × 最小二乘方式（2026-12-11 实测）

| 组合 | SHELX 的反应 |
|---|---|
| `ACTA` + `CGLS n` | `CGLS incompatible with ACTA`，0 字节 `.res` |
| `ACTA` + 无 `L.S.` | `L.S. 0 incompatible with ACTA`，0 字节 `.res` |
| `ACTA` + `L.S. n` | 正常（12 圈，`.res` + `.cif`） |

Olex2 从不改写文件里的 `L.S.`/`CGLS`（`_ParseIns` 只原样存 `rm.LS`），所以永不冲突。
`runcore.setLeastSquaresCycles` 现在据此选写法：文件里有 ACTA 就写 `L.S.`，否则写 `CGLS`。
真实收敛 MOF（`samples/cu-btb-chem47.res`）修前 abort / 0 字节，修后 R1 0.082、12 圈。

**已知不可被接受的文件**（保留作回归负样本）：`shelx-test/e2e/cu-btb-chem47_final.ins`
的原子行用 `=` 续行但续行不带前导空格（19 处），真实 SHELXL 报
`BAD CONTINUATION LINE` 并写 0 字节 `.res`。`lintIns` 会如实报出，**不要**当误报修掉。

```bash
node --experimental-strip-types testbench/tools/verify-roundtrip.mjs
```

## 已知限制

- **同一轮不能并发**：`say` 在 runDir 下写 `turn.lock`，上一轮没结束就再发一句会直接报错
  （`上一轮（第 N 轮，pid …）还在运行`）。锁里的进程已不在时会自动清理，不需要手工删。
- **只有两个 harness 适配器**（Claude Code / OpenCode）。接口在 `lib/harness/index.js`，加一个适配器即可。
- **Claude Code 的项目级 `.mcp.json` 在无头模式下"待批准"**（`enableAllProjectMcpServers` 不生效），
  适配器改用 `--strict-mcp-config --mcp-config .mcp.json` 绕过。交互使用时不受影响。
- **扮演用户的是维护者本人**：画像只约束"知道什么、怎么说"，不保证每句话都像真人。
- S3 真值比对目前只覆盖 P-1（合成场景）；其它空间群需要扩展 `lib/truth.js` 的 `SG_OPS`。
- **模型额度**：OpenCode 内置免费模型有用量上限。耗尽时 harness 不写 stdout、只在自己的日志里报
  `Free usage limit reached`，测试台会读日志尾部识别并报"模型提供方拒绝"，不再表现为卡死。
  换模型用 `--model` / `~/.sxrd-bench/settings.json`（`variant` 可指定推理档位）。
