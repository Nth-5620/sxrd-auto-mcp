#!/usr/bin/env bash
# setup-wsl.sh —— 在 WSL2（Debian/Ubuntu）里把测试台从零搭起来，可重复执行。
#
# 这个脚本把 2026-12-11 手工搭平台时踩过的每一步固化下来。它只装**测试台需要的东西**：
#   Node（到 ~/.local，不碰系统包）、OpenCode（主 harness）、可选 Claude Code、ripgrep（OpenCode 的 glob/grep 依赖）。
# SHELX 二进制不进 WSL：直接用仓库 bin/ 里的 Windows 版（WSL interop 可执行），
# 所以这里不下载、不再分发 SHELX（SHELX 不可再分发，需在 shelx.uni-goettingen.de 注册获取）。
#
# 用法（在 WSL 里）：bash /mnt/d/SxrdAuto-MCP/testbench/tools/setup-wsl.sh [--claude] [--node v24.24.0]
set -euo pipefail

NODE_VERSION="v24.24.0"
WITH_CLAUDE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --claude) WITH_CLAUDE=1; shift ;;
    --node) NODE_VERSION="$2"; shift 2 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# ---------- 0. 基础包 ----------
say "0/5 系统基础包"
if ! have curl || ! have xz || ! have git; then
  if sudo -n true 2>/dev/null; then
    sudo apt-get update -qq && sudo apt-get install -y -qq curl xz-utils git ca-certificates
  else
    echo "缺少 curl/xz-utils/git，且 sudo 需要密码。请先手动执行：" >&2
    echo "  sudo apt-get update && sudo apt-get install -y curl xz-utils git ca-certificates" >&2
    exit 1
  fi
fi

# ---------- 1. Node（装到 ~/.local，PATH 只改 ~/.bashrc 里标记过的那一段）----------
say "1/5 Node.js $NODE_VERSION"
if have node && [ "$(node -v)" = "$NODE_VERSION" ]; then
  echo "已安装：$(command -v node) $(node -v)"
else
  mkdir -p "$HOME/.local/lib" "$HOME/.local/bin"
  ARCH=$(uname -m); case "$ARCH" in x86_64) NA=x64 ;; aarch64) NA=arm64 ;; *) echo "unsupported arch $ARCH" >&2; exit 1 ;; esac
  TMP=$(mktemp -d)
  echo "下载 node-$NODE_VERSION-linux-$NA…"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-$NA.tar.xz" -o "$TMP/node.tar.xz"
  tar -xJf "$TMP/node.tar.xz" -C "$HOME/.local/lib"
  rm -rf "$TMP"
  ln -sfn "$HOME/.local/lib/node-$NODE_VERSION-linux-$NA" "$HOME/.local/lib/node-current"
  for b in node npm npx; do ln -sf "$HOME/.local/lib/node-current/bin/$b" "$HOME/.local/bin/$b"; done
  npm config set prefix "$HOME/.local" >/dev/null
fi
export PATH="$HOME/.local/bin:$PATH"
node -v && npm -v

# ---------- 2. harness ----------
say "2/5 harness"
if have opencode; then
  echo "OpenCode 已安装：$(opencode --version)"
else
  npm install -g opencode-ai   # v1。v2 是 @opencode/cli（Rust），适配器会按版本自动切换配置格式
  echo "OpenCode：$(opencode --version)"
fi
if [ "$WITH_CLAUDE" = 1 ]; then
  if have claude; then echo "Claude Code 已安装：$(claude --version 2>&1 | head -1)"; else npm install -g @anthropic-ai/claude-code; fi
fi

# ---------- 3. ripgrep（OpenCode 的 glob/grep 走 rg；缺了会报 "ripgrep execution failed"）----------
say "3/5 ripgrep"
if have rg; then
  echo "已安装：$(rg --version | head -1)"
else
  npm install -g @vscode/ripgrep >/dev/null
  RG=$(find "$(npm root -g)" -path '*ripgrep-linux-*/bin/rg' -type f | head -1)
  [ -n "$RG" ] && ln -sf "$RG" "$HOME/.local/bin/rg" && echo "链接 $(rg --version | head -1)"
  [ -n "$RG" ] || { echo "未找到 rg 二进制，请手动安装 ripgrep" >&2; exit 1; }
fi

# ---------- 4. 仓库依赖与构建 ----------
say "4/5 仓库依赖与构建"
REPO=$(cd "$(dirname "$0")/../.." && pwd)
cd "$REPO"
npm install --no-audit --no-fund
npm run build
echo "dist/server.js 就绪：$(ls -l dist/server.js | awk '{print $5}') bytes"

# ---------- 5. 自检 ----------
say "5/5 测试台自检"
node testbench/sxrd-bench.mjs doctor
cat <<'EOF'

—— 下一步 ——
  node testbench/sxrd-bench.mjs probe            # 验证两个 harness 能连上 MCP、且 .crystal/ 落在对话文件夹
  node testbench/sxrd-bench.mjs import <目录> --as <名字>   # 导入仓库之外的真实项目数据（可选）
  node testbench/sxrd-bench.mjs start --scenario synthetic-p1 --harness opencode

外部模型（可选）：把 key 写进 ~/.sxrd-bench/secrets.env，例如
  GLM_API_KEY=…
并在 ~/.sxrd-bench/settings.json 里登记 providerConfig。
不配置也能跑：OpenCode 自带免凭据的 opencode/* 模型。
EOF
