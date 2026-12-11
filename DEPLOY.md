# 部署指南（面向执行部署的 agent）

> **这份文件是给 agent 看的**。人类读者请看 [README.md](README.md)。
>
> 你的任务：把 `SxrdAuto-MCP` 部署成一个可用的 MCP server，并让随包 Agent Skill 被 harness 识别。
> 每一步都有**验证命令**，验证不通过不要进入下一步。最后如实报告做了什么、缺什么。

---

## 0. 先做环境判断

```bash
node -v      # 需要 >= 22.7
npm -v
uname -s     # Linux / Darwin / MINGW64_NT(Windows Git Bash)
```

记录三个值。若 `node` 不存在或版本过低，向用户报告并停止——**不要擅自安装 Node**（可能污染用户环境）。

判断你的宿主机类型，后续命令据此选择：

| `uname -s` 结果 | 平台 | 路径注意 |
|---|---|---|
| `Linux` | Linux（含 WSL） | 直接用 |
| `Darwin` | macOS | 直接用 |
| `MINGW64_NT` / `MSYS_NT` | Windows（Git Bash） | 路径用 `D:/xxx` 风格，不要用 `/d/xxx` 写进配置文件 |

---

## 1. 取代码

优先用 git；没有 git 就用 tarball。

```bash
# 方式 A：git
git clone https://github.com/Nth-5620/sxrd-auto-mcp.git
cd sxrd-auto-mcp

# 方式 B：没有 git 时（有 GH_TOKEN 才用私有 tarball，公开时可直接用 codeload）
curl -L -o repo.tar.gz https://codeload.github.com/Nth-5620/sxrd-auto-mcp/tar.gz/refs/heads/main
mkdir -p sxrd-auto-mcp && tar -xzf repo.tar.gz -C sxrd-auto-mcp --strip-components=1
cd sxrd-auto-mcp
```

**验证**：`test -f package.json && test -f src/server.ts && echo OK`

---

## 2. 安装依赖并构建

```bash
npm install --no-audit --no-fund
npm run build
```

**验证**：

```bash
test -f dist/server.js && echo "BUILD OK"
node dist/server.js --version          # 应打印 sxrd-auto-mcp <version>
```

如果构建失败：把完整错误贴给用户，停止。常见原因是 Node 版本过低。

---

## 3. 跑自检，确认"除了 SHELX 之外都就绪"

```bash
node dist/server.js --doctor
```

这是一个 JSON 报告。**读取它**（不要只看 exit code）：

| 字段 | 含义 | 期望 |
|---|---|---|
| `ok` | 总体状态 | 无 SHELX 时可能为 `false`，**这是正常的** |
| `shelx.ok` | SHELX 二进制是否就位 | 可能 `false` |
| `shelx.steps[]` | 缺件时的修复指引 | 有内容说明引导生效 |
| `workspace.writable` | 工作区可写 | 应为 `true` |

**如果 `shelx.ok` 为 `false`**：**不要**自行下载 SHELX 二进制。SHELX 学术免费但需要用户本人
去 <https://shelx.uni-goettingen.de/> 注册获取，许可不允许第三方分发。把 `shelx.steps` 里的指引
原样转给用户，并说明其余步骤已完成。

---

## 4. 确定 SHELX 目录（若用户已提供）

若用户已把 SHELX 放在某处，或机器上已有 OLEX2 安装：

```bash
# 常见位置（找到就记下，别复制）
ls ~/OLEX2*/olex2/shelx* 2>/dev/null
ls /opt/*/shelx* 2>/dev/null
find "$HOME" -maxdepth 4 -name 'shelxt*' -type f 2>/dev/null | head -5
```

找到后先用 `crystal_config` 之外的方式验证它能执行：

```bash
"<shelx-dir>/shelxt" -h 2>&1 | head -3     # 应打印 SHELXT 横幅
```

在 Windows 上可执行文件是 `shelxt.exe`。注意：**从 WSL 调 Windows 的 .exe 是可以的**
（interop），但路径要写成 `/mnt/d/...`。

---

## 5. 写客户端配置

先确定用户用的是哪个 harness（问用户，或看已存在的配置目录）：

| harness | 配置文件 | 全局技能目录 |
|---|---|---|
| Claude Code | `~/.claude.json`（`mcpServers`）或项目级 `.mcp.json` | `~/.claude/skills/` |
| OpenCode | `~/.config/opencode/opencode.json`（`mcp.<name>`） | `~/.config/opencode/skills/` |
| Codex | `~/.codex/config.*` | `~/.codex/skills/` |
| 其它 | 按该客户端文档 | — |

**通用 MCP 条目**（把 `<repo>` 换成 `pwd` 的绝对路径，`<shelx-dir>` 换成第 4 步的结果）：

```json
{
  "mcpServers": {
    "sxrd": {
      "command": "node",
      "args": ["<repo>/dist/server.js"],
      "env": { "SHELX_DIR": "<shelx-dir>" }
    }
  }
}
```

三条硬要求：

1. **不要写 `--workspace`**。工作区应由 harness 以自己的 cwd（对话文件夹）启动 server 自然得出。
   写死路径会让所有对话共用同一个工作区，用户的数据会混在一起。
2. `command` 用 `node` 的**绝对路径**（`which node` 的结果）。很多 harness 不继承你的 shell PATH。
3. `SHELX_DIR` 用绝对路径。

改配置前**先备份**：`cp <config> <config>.bak.$(date +%s)`。

**验证**：用 JSON 解析器确认文件没写坏：

```bash
node -e "JSON.parse(require('fs').readFileSync('<config>','utf8')); console.log('JSON OK')"
```

---

## 6. 安装 Agent Skills

```bash
node dist/server.js --install-skills
```

它会自动找已安装 harness 的技能目录并写入 `sxrd-single-crystal`。
若输出 "No harness skill directory found"，用显式目录：

```bash
node dist/server.js --skills-dir ~/.claude/skills
```

**验证**：

```bash
test -f <skill-dir>/sxrd-single-crystal/SKILL.md && echo "SKILL OK"
```

**为什么必须做这步**：MCP 只提供工具，模型需要知道**何时用、按什么顺序用**。
Skill 就是把这份判断力交给模型（引导式提问、INS 硬约定、禁止越权手写文件）。

---

## 7. 端到端验证（不需要 SHELX）

仓库自带测试夹具，能在没有 SHELX 的情况下验证协议层：

```bash
npm test          # 单测，应 0 fail
npm run e2e:mcp   # 协议级 E2E，应 51 pass / 0 fail
```

这两个通过说明 server 本身是好的。如果失败，把输出给用户，停止。

---

## 8. 带 SHELX 的真实验证（可选，需要第 4 步成功）

```bash
node --experimental-strip-types testbench/tools/verify-ins-builder.mjs
```

期望输出形如（至少 synthetic-p1 那条要 PASS）：

```
PASS — synthetic-p1: SHELXT exit=0，解出 10 个原子，对上真值 10/10，rmsd 0.005 Å，SHELXL R1=0.0253
```

若这一步在 Windows 上因路径问题失败，尝试在 WSL 里跑同一条命令。

---

## 9. 交回给用户

报告必须包含：

1. **装在哪**：仓库绝对路径、Node 路径、SHELX 目录（或"未配置"）。
2. **改了哪些配置**：文件路径 + 备份文件路径。
3. **验证结果**：`--doctor` 的 `shelx.ok`、`npm test` 的 fail 数、E2E 的 pass 数。
4. **还缺什么**：如果 SHELX 没配好，把官网与注册说明给用户。
5. **怎么开始用**：让用户新开一个对话，把 `.hkl`（或 `.hkl` + `.ins`）放进该对话所在文件夹，
   然后说"帮我解这个单晶结构"。**同时提醒**：如果数据未发表，确认 MCP 处于离线模式
   （未设置 `--allow-network`，CheckCIF 不会外发数据）。

**不要**声称"已部署完成"如果 SHELX 未就位——那只能跑通协议层，解不了晶体。

---

## 附：常见故障

| 现象 | 原因 | 处理 |
|---|---|---|
| harness 报 `Connection closed` | `dist/server.js` 不存在或依赖缺失 | 重新 `npm install && npm run build` |
| `Cannot find package '@modelcontextprotocol/server'` | 在别处运行了 server（没有 node_modules） | 用仓库内的 `dist/server.js`，或 `npm ci` |
| 工具列表里没有 `crystal_*` | harness 未加载该 MCP 配置 | 检查配置路径是否是该 harness 真正读取的文件 |
| Claude Code 无头模式看不到工具 | 项目级 `.mcp.json` 需批准 | 用 `--strict-mcp-config --mcp-config .mcp.json`，或写入用户级配置 |
| OpenCode 会话目录不是当前文件夹 | OpenCode 用环境变量 `PWD` 判定项目目录 | 启动时确保 `PWD` 与 cwd 一致（包装脚本要显式设置） |
| `shelxt not found` | `SHELX_DIR` 未设或路径错 | 用 `--doctor` 的 `shelx.steps` 指引 |
| 解出来的化学式荒唐 | `.ins` 的 `SFAC` 缺元素或 `UNIT` 是占位值 | 改用 `ins_build` 由化学信息生成，不要手写 |

---

## 附：不要做的事

- ❌ 不要下载/镜像我方不提供的 SHELX 二进制（许可问题）
- ❌ 不要在 MCP 配置里写 `--workspace` 固定路径
- ❌ 不要覆盖用户的原始 `.hkl` / `.ins` / `.res`
- ❌ 不要在没有用户同意的情况下开启在线 CheckCIF（会外发未发表结构）
- ❌ 不要把用户的模型密钥写进仓库或配置文件
