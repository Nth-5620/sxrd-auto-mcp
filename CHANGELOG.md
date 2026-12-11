# Changelog

本文件格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

版本号的唯一来源是 `package.json`。

## [Unreleased]

### Changed（文档按读者拆分）

README 原先混装三类读者：功能、部署、以及"工具名为什么保留 `crystal_*`""README 双区标记
不得改名""从 crystal-mcp v0.4.0 改名而来"这类维护者约定。对外读者看到内部笔记，而来部署的 agent
又缺少可执行步骤。现拆为：

- `README.md`（552 → 221 行）：问题、功能、用法、已知限制。首屏点明需自备 SHELX。
- `DEPLOY.md`：给执行部署的 agent 的 9 步 runbook，每步带验证命令与失败处理；
  含四类 harness 的配置位置、skills 安装、SHELX 不可代为下载、常见故障表。
- `CONTRIBUTING.md`：原维护者章节迁入并重编号（拓扑 / 命名规范 / 版本管理 /
  开发工作流 / 项目沿革）。
- `llms.txt`：给 agent 的精简索引。

三者均加入 `package.json` 的 `files`，npx 安装的用户也能读到部署指南。

### Fixed（INS 写入保真 —— 移植 Olex2 xlib/ins.cpp）

起因：本仓库生成的 `.ins` 会被真实 SHELXL 拒收（0 字节 `.res`），而 Olex2 导出的几乎不会。
逐行读 Olex2 源码后的结论：**Olex2 从不"写文本再校验"，它写的是内部模型的序列化结果，
序列化前 `FixTypeListAndLabels()` 已把致命构造修掉**。据此移植等价机制，并补上跑前的输入体检。
每条规则都用仓库自带 `bin/shelxl.exe`（SHELXL-2019/3）实测确认，测试固化在
`src/olex2/__tests__/ins-writer-fidelity.test.ts`。

- **折行**（`ins.ts:hyphenateIns`，Olex2 `HyphenateIns` 逐行移植）：断在空格、行尾 ` =`、
  续行以空格开头。旧实现按 80 列硬切且续行无前导空格 → 实测 `BAD CONTINUATION LINE` /
  `IS LONGER THAN 80 CHARACTERS`。`renderIns` 里后插的决策片段（如 20 原子 `SIMU`）现在
  也经过折行（旧实现以 91 列落盘）。
- **写入前归一化**（`ins.ts:normalizeInsModel`，对应 `FixTypeListAndLabels` + `LabelCorrector`）：
  标签超 4 字符/重名/含空格、SFAC 未覆盖原子元素、UNIT 个数≠SFAC——全部在写出前修正，
  并以 `generateInsEx().warnings` 披露（不静默改模型）。
- **`lintIns` 规则表**：按实测补齐 80 列、`=` 续行前导空格、孤立缩进行、标签长度/重名、
  类型列必须是 SFAC 序号、ZERR/SFAC/UNIT/LATT/SYMM/TEMP 顺序、UNIT 个数、未知元素；
  结果拆为 `errors` / `fatal`（真正会让 SHELX 拒收的子集）/ `warnings`。
- **`runcore.preflightIns`**：`runShelx` 启动前用 `fatal` 拦截并回传 SHELX 原始错误串；
  按程序区分（SHELXT 不需要 ZERR/HKLF/已有原子，否则会误拦 `ins_build` 的合法输出）。
- **`refine` 的 ACTA × 最小二乘方式**：真实收敛 MOF 上实测 `ACTA`+`CGLS n` →
  `CGLS incompatible with ACTA`（0 字节 `.res`），`ACTA`+`L.S. n` 正常。`setLeastSquaresCycles`
  据此选写法。修复前 `samples/cu-btb-chem47.res` 精修必然中止，修复后 R1 0.082 / 12 圈。
- **`applyDecisions` 丢失模型字段**：深拷贝漏了 `wavelength`/`title`/`fvar` →
  `add_h`（HFIX + refine）会把 Cu 辐射的 CELL 改写成 0.71073、占位解码回 1.0。
- **`generateIns` 丢失 TITL**：写死 `TITL ...`，每次往返都丢标题；现保留原文。
- **Q 峰**：不再混进原子表（会被当成真原子，或逼出并不存在的 `Q` 元素 SFAC），
  改按 Olex2 `SaveToStrings` 写在 `END` 之后。
- **lint 误报**：`SFAC` 的大写元素（实测 `ZN` 合法）、MicroED 波长（0.025 Å 合法）、
  Olex2 的多行 TITL 标题块——这三类不再判为致命。

### Planned

对照 MCP 规范 2026-07-28 的改进事项（详见 [docs/MCP-COMPLIANCE-BACKLOG.md](docs/MCP-COMPLIANCE-BACKLOG.md)）：

- **P0-1** `crystal_menu` 的错误响应补 `isError: true`
- **P0-2** 引入显式 `sessionId` handle，替代隐式连接态
- **P1-1** 校验 `name`，禁止路径穿越（沙箱逃逸，**安全**）
- **P1-2** 补 `outputSchema` + `structuredContent`，`structure_query.detail` 去双重编码
- **P1-3** 补 tool annotations（只读 / 破坏性 / 外发）
- **P1-4** 支持 `notifications/cancelled` 与 `notifications/progress`
- **P2-1** `tools/list` 增加缓存提示（`ttlMs`）
- **P2-2** `structure_summary` 瘦身（25 KB → ~2 KB）
- **P2-3** 修正输出契约重复（`message` 不再出现在 `result`）
- **P2-4** GUI hub 收紧 CORS
- **P2-5** `prep` 返回真实拷贝文件名
- **P2-6** 修正 `perceive` 工具描述文案

## [0.5.0] - 2026-12-11

项目更名为 `SxrdAuto-MCP`（原 `crystal-mcp` 0.4.0）。同一条代码历史线，领域核心未重写。

### Changed

- **包标识**：npm 包名 `@crystal-agent/crystal-mcp` → `@sxrd-auto/mcp`；
  可执行名 `crystal-mcp` → `sxrd-auto-mcp`；`serverInfo.name` 同步。
  版本号 → `0.5.0`。
- **版本号来源**：`src/doctor.ts` 的 `SERVER_VERSION` 改为运行时读取 `package.json`。
  此前硬编码 `0.3.1` 而 `package.json` 为 `0.4.0`，导致 `serverInfo.version` 不可信。
- **包目录守卫**：`looksLikePackageDir()` 同时识别新旧包名，避免改名后
  "工作区误指安装目录"警告静默失效。
- `src/server.ts` 的 `--version` 输出与 stderr 日志前缀改用新 bin 名。

### Fixed

- `.gitignore` 曾把 `shelx-test/`（测试夹具）列入忽略，导致**全新 clone 后 `npm test` 必挂 1 条**
  （`decodeSof` 测试读不到 `shelx-test/e2e/sample_pmmm.res`）。该目录改为必须入库。

### Added

- `docs/MCP-COMPLIANCE-BACKLOG.md`：对照 MCP 规范 2026-07-28 的完整评估
  （13 项 P0/P1/P2，含实测证据与落地顺序）。
- `README.md` 重写：版本管理、命名规范、文件拓扑、发布检查清单。
- `CHANGELOG.md`、`LICENSE`。
- `docs/archive/README-crystal-mcp-v0.4.0.md`：0.4.0 时期的 README 存档。

### Preserved（刻意不改，保证兼容）

- **MCP 工具名** `crystal_*`：工具名是协议契约，改名只带来风险。
- **环境变量** `CRYSTAL_WORKSPACE` / `CRYSTAL_GUI` / `CRYSTAL_DEBUG`。
- **工作区目录** `<workspace>/.crystal/`：用户数据已按此落盘。
- **README 双区标记** `<!-- crystal-mcp:auto:begin -->`：已写入用户工作区，
  改串会导致 `regenerateReadme()` 抹掉用户手写的自由区。已在 `src/workspace.ts` 加注释锁定。

### Verified

- `npm test` → **397/397** 通过
- `npm run e2e:mcp` → **51/51** 通过（含真实 SHELXT/SHELXS 求解）
- `node dist/server.js --version` → `sxrd-auto-mcp 0.5.0`
