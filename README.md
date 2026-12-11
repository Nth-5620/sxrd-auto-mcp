# SxrdAuto-MCP

**让 LLM agent 真正解单晶结构的 MCP server。**

把「确定性晶体学脚手架 + 三维结构语义化」接在 LLM 后面：agent 通过披露式菜单驱动**真实的
SHELXT / SHELXL** 完成求解与精修，并且能**读懂**解出来的三维结构——而不是让模型凭记忆手写 `.ins`。

- 一个 stdio MCP server，任何支持 MCP 的 agent 都能挂载
- 需要自备 SHELX 可执行文件（学术免费，**不随包分发**，见 [DEPLOY.md](DEPLOY.md)）
- Node.js ≥ 22.7，零宿主依赖，领域核心不引入第三方库

---

## 它解决什么问题

把晶体解析交给 LLM 时，失败几乎都发生在**格式层**而不是化学层：

| 真实失败模式 | 本项目的处理 |
|---|---|
| `CELL` 的波长被写成 `1`、`SFAC` 里混进仪器模板的 Cd/Cl、`UNIT` 全填占位值 `266` | `ins_build` 由「元素组成 + 晶胞 + 空间群 + Z」**确定性生成** `.ins`，写盘前静态体检 |
| 原子行类型列写成元素符号、多条 `SYMM` 挤在一行、行超 80 列 | 按 SHELX 固定列宽与指令顺序渲染；SHELX 会拒收的构造在启动前拦下 |
| SHELX 被拒时**写一个 0 字节 `.res` 然后正常退出**，LLM 误读成"精修不收敛" | 解析 SHELXL 原文错误串，区分"文件被拒"与"真的不收敛" |
| `HKLF 4` 的第 4/5 列被当成 F 与 σ(F)（实际是 F² 与 σ(F²)） | 内置数据体检，含导出截断检测（F² 顶在 9999.99 这类字段上限） |
| LLM 拿到 `.res` 只看到一串分数坐标，无法判断化学是否合理 | 服务端派生结构语义：环构象、配位对称性、异常键长、金属簇识别 |

---

## 功能

### 求解与精修

| 能力 | 说明 |
|---|---|
| 求解 | SHELXT（dual-space，自动定空间群，产双手解）/ SHELXS（direct methods） |
| 精修 | SHELXL 全流程，含收敛控制、阻尼、刚体约束、异常中止识别 |
| 加氢 | `add_h`：HFIX 43/137/147 riding 模型，写入模型并立即精修一轮 |
| 无序 | PART 拆分、无序位点归并、SQUEEZE 溶剂遮蔽分析 |
| 质检 | 本地结构分析 + 可选在线 CheckCIF（默认离线，未发表数据不外发） |

### 输入文件构建

- `ins_build`：从化学信息确定性生成 `.ins`（详见 [docs/wiki/03_pipeline.md](docs/wiki/03_pipeline.md) §1.1）
- INS 指令级编辑（增 / 删 / 列）、结构化决策编译、约束片段生成
- 数据体检：反射数、完整度、分辨率、观测比、F² 导出截断

### 结构语义化（LLM 如何"看懂"三维结构）

模型不需要自己算二面角、认椅子构象、判断配位多面体偏不偏离理想点群——服务端已经派生好了。
一次真实输出（Cu-BTB MOF 模型）：

```
33 atoms → 45 bonds → 31 fragments → 1 complex
  ring-5  type=chair   conf=1.00  pucker{q2=0.0012, q3=0.0625}
  ring-6  type=planar  conf=1.00  pucker{q2=0.0000, q3=1.6544}
  complex-1 kind=cluster  center=CU1A+CU2A  ligands=4
```

| 能力 | 产出 |
|---|---|
| 四级语义树 | Atom → Bond → Fragment → Complex，附 `anomalies`（键长 vs 理想值）与 `focusHints` |
| 环构象 | Cremer–Pople 折叠坐标 → chair / boat / planar… |
| 配位对称性 | CSoM（连续对称度量）：配位多面体偏离理想点群多远。方法见 [Nielsen & Sørensen, *Nat. Commun.* **16**, 11122 (2025)](https://doi.org/10.1038/s41467-025-66054-7) |
| 化学模板 | 14 个模板（Zr6 / Ce12 / Zr8 / CdZn 金属簇、杂环、稠环）的 CShM 匹配 |
| 周期性 | HM 空间群、对称操作、每胞成分、不对称单元、Z′ 估计 |
| 片段还原 | 从任一原子沿键跨晶胞还原完整化学片段（芳环、取代基） |
| 标注账本 | 程序建议 vs 人工采信分层记录，覆盖率自动重算 |

### 面向没有晶体学知识的用户

- 菜单首屏要求先确认**预期化合物与目标**，不允许凭空猜测元素
- 接续中断项目时，自动从文件夹里已有的 `.cif` / `.res` / `.ins` 读取化学信息，不必重问
- **绝不覆盖**用户的原始数据文件：已有同名 `.ins` 时改写 `<name>_rebuilt.ins`
- 随包 Agent Skill（`agent-skills/sxrd-single-crystal/`）写清何时用、按什么顺序用、常见陷阱

---

## 快速开始

```bash
git clone https://github.com/Nth-5620/sxrd-auto-mcp.git
cd sxrd-auto-mcp
npm install && npm run build

# 自检（未配置 SHELX 时会给出修复指引，不会崩）
node dist/server.js --doctor
```

然后挂到你的 agent，或让 agent 自己部署（下一节）。

---

## 让 agent 自己部署

部署通常由 agent 执行。把下面这段连同仓库地址一起发给它即可：

```
帮我部署这个 MCP server：https://github.com/Nth-5620/sxrd-auto-mcp

请先读仓库里的 DEPLOY.md：
https://raw.githubusercontent.com/Nth-5620/sxrd-auto-mcp/main/DEPLOY.md

按它执行，逐条验证，不要跳过验证步骤。
```

> **SHELX 需要你本人准备**（学术免费，但需在 <https://shelx.uni-goettingen.de/> 注册后下载，
> 许可不允许第三方代为分发）。部署到这一步时，让 agent 引导你完成下面任一种方式：
>
> - **你自己下载并放好**：把 `shelxt` / `shelxl`（Windows 上是 `.exe`）放进仓库的 `bin/` 目录，
>   或任意一个目录，然后把位置告诉 agent；
> - **让 agent 帮你搬**：如果你机器上已经有 SHELX（比如 OLEX2 自带的 `olex2/shelx*`），
>   或你已经下载到了某个文件夹，把那个路径告诉 agent，它可以帮你**复制**到 `bin/` 并验证能否执行。
>
> 它只做复制与验证，不会替你下载，也不会从非官方来源获取二进制。

[DEPLOY.md](DEPLOY.md) 是**给 agent 的可执行 runbook**：每步都有验证命令与失败处理，
包含各客户端的配置写法、skills 安装、以及"哪些事不能替用户做"（下载 SHELX 二进制）。

同目录的 `llms.txt` 提供同一套入口的精简索引。

---

## 挂到你自己的客户端

通用写法（`<repo>` 换成实际路径）：

```json
{
  "mcpServers": {
    "sxrd": {
      "command": "node",
      "args": ["<repo>/dist/server.js"],
      "env": { "SHELX_DIR": "<shelx-bin-dir>" }
    }
  }
}
```

- **不写 `--workspace`**：工作区默认取 agent 启动 server 时的 cwd，即当前对话所在文件夹。
  只有需要固定在别处时才显式指定。
- 各客户端的配置文件位置、以及 Claude Code 无头模式下的 `--mcp-config` 注意点，见 [DEPLOY.md](DEPLOY.md)。

### 启动参数

| 参数 | 说明 |
|---|---|
| `--workspace <dir>` | 项目文件夹（沙箱根），其下创建 `.crystal/`。默认 CWD。 |
| `--data <dir>` | 数据文件目录。默认 config.json `dataDir`，其次 `<workspace>`。 |
| `--name <basename>` | 数据基名。默认自动探测唯一的 `*.ins`。 |
| `--shelx-dir <dir>` | SHELX 二进制目录。优先级：本参数 > config.json > `SHELX_DIR` > `./bin`。 |
| `--install-skills` | 把随包 Agent Skills 装进已安装 harness 的全局技能目录，装完退出。 |
| `--skills-dir <dir>` | 装到指定目录（可重复；隐含 `--install-skills`）。 |
| `--gui <path>` | 可选的人类观看窗口。 |
| `--debug` | debug 模式（默认关）。 |
| `--doctor` | 只跑自检，打印 JSON 报告后退出。 |
| `--version` | 打印版本。 |

---

## 它怎么工作

MCP 只暴露 7 个工具，流水线集中在 `crystal_menu` 的披露式菜单里——每层只显示当前可执行的选项，
避免让模型面对全状态空间。

| 工具 | 作用 |
|---|---|
| `crystal_menu` | 唯一流水线入口：`show` / `select` / `perceive` / `log` |
| `crystal_health` | 环境自检 + 缺件修复引导 |
| `crystal_config` | 读写 `.crystal/config.json`，运行期即刻生效 |
| `crystal_workspace` | 工作区维护：status / refresh_readme / backup / finalize / import_data |
| `crystal_docs` | 读三层文档（参考手册 / playbook / 实例） |
| `crystal_gui` | 人类观看窗口（纯只读旁路，可选） |
| `crystal_debug` | 可选 debug 模式（默认关） |

**常规闭环**：

```
prep → solve (solve_xt / solve_xs) → refine (refine_n) → collect
     → analysis（结构语义 / 几何 / 无序 / 数据体检 / 对称性 / 模板）→ report
```

**只有 `.hkl`、没有 `.ins` 时**（新手最常见）：

```
ins_build {spaceGroup, cell, formula, Z} → prep → solve → refine_n → add_h → report
```

`ins_build` 的硬约定（`HKLF 4` 的列含义、`CELL`/`LATT` 符号、`SYMM` 只写正当操作、
`SFAC`/`UNIT` 对应关系等）写在 [docs/wiki/03_pipeline.md](docs/wiki/03_pipeline.md) §1.1，
每条都由真实 SHELXL 裁决过。

---

## 已知限制

1. **SHELX 需自备**：许可不允许随包再分发；缺件时自检会给出修复引导，不会静默失败。
2. **在线 CheckCIF 走明文 HTTP** 到 IUCr，会外发未发表结构。默认离线（`CRYSTAL_OFFLINE=1`），需显式开启。
3. **本机 SHELXL 不写 ACTA CIF**：实测只产 `.fcf`，因此 `checkcif` 端到端受限（会给出明确错误）。
4. **SQUEEZE 的溶剂数值是粗线索**，未与 PLATON/cctbx 对拍，不可作发表依据。
5. **全局环枚举是几何启发式**，可能把配位环误判为构象环（低置信度会标出）。结论请走焦点层 + 账本。
6. **`structure_summary` 体积较大**（约 25 KB）；需要按需取数用 `structure_query`。

**真实衍射数据夹具不入库**：测试用的 `.hkl/.ins/.res` 来自真实样品，已移到仓库外的
`fixtures-private/`（见该目录的 README）。缺失时相关测试自动跳过——全新 clone 的
`npm test` 是 459 项 / 362 pass / 0 fail / 97 skipped，不是失败。

MCP 协议层面的已知偏差（错误语义、隐式状态等）见
[docs/MCP-COMPLIANCE-BACKLOG.md](docs/MCP-COMPLIANCE-BACKLOG.md)。

---

## 文档地图

| 你想… | 看这里 |
|---|---|
| 部署到某个 agent | [DEPLOY.md](DEPLOY.md) |
| 了解全部 option / 参数 / 返回字段 | [docs/wiki/00_index.md](docs/wiki/00_index.md) |
| 按情境查操作步骤 | [skills/00_index.md](skills/00_index.md) |
| 跟着真实数据走一遍 | [examples/hno3-solve-walkthrough.md](examples/hno3-solve-walkthrough.md) |
| 看真实用户路径的端到端测试方法 | [testbench/README.md](testbench/README.md) |
| 改代码 / 发版 / 命名约定 | [CONTRIBUTING.md](CONTRIBUTING.md) |
| 版本变更 | [CHANGELOG.md](CHANGELOG.md) |

---

## 致谢与许可

### 方法学引用

**CSoM 配位对称度量**（`geometry_coordination`、`structure_summary` 的 `complexes[].coordination`）
依据以下论文实现：

> Nielsen, V. R. M. & Sørensen, T. J. **Determining molecular structure, coordination geometry,
> and molecular symmetry using a continuous symmetry operation measure software.**
> *Nature Communications* **16**, 11122 (2025).
> <https://doi.org/10.1038/s41467-025-66054-7>

论文比较了 CSM / CShM / CSoM 三种连续对称度量，指出 CSoM 不受另两种方法的限制。本项目的实现
按论文 Eq. 3（原子置换下的最近邻匹配）与 Eq. 4（对点群非恒等操作取平均）编写，
并实现了论文强调的**最佳主轴搜索**——绕主对称轴的方向需最优化的那一步。

若你在研究中使用本项目的配位对称性分析，请一并引用上述文献。

### 其他

- 本项目：MIT（见 [LICENSE](LICENSE)）
- OLEX2 派生部分遵循其 BSD 许可
- **SHELX / SHELXL / SHELXT / PLATON 各有独立许可，不随本包分发**
