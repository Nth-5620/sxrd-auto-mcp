# Skill · environment-setup —— 环境缺件修复（SHELX 套件）

> **何时读**：startup 自检 `ok:false`；`crystal_health` 报缺件；solve/refine 报 `[runcore] shelx? not found`。
> **目标**：让 `crystal_health` 返回 `ok:true`（shelxt/shelxl 就位），并把配置持久化，使**之后的每个新会话**都直接 READY。

## 0. 背景事实（先知道，再动手）

- crystal-mcp **不随附** SHELX/PLATON 二进制——其许可禁止再分发。必需：`shelxt`（求解）、`shelxl`（精修）；可选：`shelxs`（直接法求解）、`shelxd`、`platon`。
- 二进制查找顺序（与运行期一致）：`ctx.shelxDir`（来自 CLI `--shelx-dir` > `<workspace>/.crystal/config.json` 的 `shelxDir`）→ 包自带 `bin/` → 环境变量 `SHLEXE` 所在目录 → `PATH`。
- 配置优先级：**CLI 显式参数 > config.json > 默认/自动探测**。运行期用 `crystal_config` 写 config.json 立即生效；但重启后 CLI 若显式传了 `--shelx-dir`，仍以 CLI 为准。

## 1. 读自检结果

调 `crystal_health`（无参），看返回：

- `report.binaries`：每个程序的 `ok/missing` 与命中路径；
- `guidance`：分步修复指示（与本文一致）；
- `discoveredDirs`：**本地扫描已发现的**含 SHELX 程序的目录（有这一项就直接走第 2 步）。

## 2. 优先复用本地已有程序（最常见：OLEX2 自带）

1. 从 `discoveredDirs` 挑一个含 `shelxt`+`shelxl` 的目录（典型：`<盘>:/OLEX2/olex2`、用户 Downloads 里下载的解包目录）。
2. 持久化：`crystal_config {"action":"set","shelxDir":"<该目录>"}`。返回会列出在该目录里实际找到的程序；写成功即刻生效。
3. 复检：再调 `crystal_health`，确认 `report.ok===true`。完成。

若没有 `discoveredDirs` 而你有 shell 权限，可自行在常见位置找（OLEX2 安装目录、`~/Downloads`、`/usr/local/bin`），找到目录后同样走 set → 复检。

## 3. 本地确实没有：请用户下载（不要用非官方镜像）

SHELX 学术免费，但需在官网注册接受许可后由**用户本人**下载：

- 下载站：`https://shelx.uni-goettingen.de/`（shelxt/shelxl/shelxs/shelxd 的官方可执行文件）。
- 放置位置二选一：crystal-mcp 包的 `bin/` 目录（对所有项目生效），或任意目录（随后用 `crystal_config set shelxDir` 指过去）。
- 明确告诉用户：这一步需要人工完成（许可注册），程序不代下载。

## 4. 数据侧的常见配套修复

- 数据目录/基名不对 → `crystal_config {"action":"set","dataDir":"...","name":"..."}`；或把散在 workspace 根的数据收进规范位置：`crystal_workspace {"action":"import_data"}`（拷入 `.crystal/origindata/` 并自动切换 dataDir/name）。
- 工作区本身建错了（落在 crystal-mcp 安装目录里，startup 有 `isPackageDir` 警告）→ 让宿主 agent 用 `--workspace` 指向**你的项目文件夹**重启 server；装配方参数见 wiki [01_tool_contract.md](../docs/wiki/01_tool_contract.md) §5。

## 5. 验收

`crystal_health` 返回 `report.ok===true`、`summary` 含 `READY`，且 `crystal_config get` 里 `effective.shelxDir` 指向你设定的目录——之后每个新连接的 startup 都会是 READY。
