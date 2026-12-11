#!/usr/bin/env bash
# import-real-data.sh —— 把外部的真实项目数据导入测试台的外部数据根。
#
# 真实、未发表的数据绝不入库：本脚本只从仓库外的目录读取，导入根默认在 ~/.sxrd-bench/external/。
#
# 为什么需要脚本而不是一条命令：
#   - 目录名可能含非 ASCII 字符，经 WSL/Windows 互传命令行参数会被转义吃掉，
#     所以这里只用 ASCII 后缀 *ZCS 定位目录，路径本身不经过任何 shell 边界；
#   - 导入只复制白名单扩展名（.hkl/.ins/.res/.lst/.p4p/.prp/.abs/.lxt），衍射帧（.sfrm/.raw/.cht）、
#     用户笔记（README/HANDOFF/*.md）和已经做好的 CIF 都被排除——前者是体积，后者是"答案"。
#
# 用法（在 WSL 里）：
#   SXRD_PBA_SOURCE=/path/to/project bash testbench/tools/import-real-data.sh [--force]
# 必须显式给出 SXRD_PBA_SOURCE（脚本不再内置任何本机路径）。
set -euo pipefail
cd "$(dirname "$0")/../.." || exit 1

SRC_ROOT="${SXRD_PBA_SOURCE:-}"
if [ -z "$SRC_ROOT" ]; then
  echo "请先用 SXRD_PBA_SOURCE=<项目根目录> 指定真实数据所在目录（真实数据不入库）。" >&2
  exit 1
fi
FORCE="${1:-}"

count=0
while IFS= read -r -d '' d; do
  # 场景名由目录名派生：非 ASCII/特殊字符折成 '-'，去重复连字符，转小写。
  name="$(basename "$d" | sed 's/[^A-Za-z0-9._-]/-/g; s/--*/-/g; s/^-//; s/-$//' | tr 'A-Z' 'a-z')"
  if [ -z "$name" ]; then
    echo "跳过（目录名无法派生场景名）：$d" >&2
    continue
  fi
  echo "== 导入 $name ← $d"
  # shellcheck disable=SC2086
  node testbench/sxrd-bench.mjs import "$d" --as "$name" ${FORCE:+--force}
  count=$((count + 1))
done < <(find "$SRC_ROOT" -mindepth 2 -maxdepth 2 -type d -name '*ZCS' -print0 | sort -z)

if [ "$count" -eq 0 ]; then
  echo "没有在 $SRC_ROOT 下找到 *ZCS 目录（可用 SXRD_PBA_SOURCE 指定项目根目录）" >&2
  exit 1
fi
echo
node testbench/sxrd-bench.mjs externals
