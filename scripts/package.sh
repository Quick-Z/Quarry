#!/usr/bin/env bash
# 把当前工作区打成可直接解压加载的扩展包，统一输出到 dist/。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v zip >/dev/null 2>&1 || {
  echo "需要 zip 命令来打包" >&2
  exit 1
}

VERSION="$(awk -F'"' '/"version"/ { print $4; exit }' manifest.json)"
if [ -z "$VERSION" ]; then
  echo "没能从 manifest.json 读到版本号" >&2
  exit 1
fi

OUT="dist/Quarry-${VERSION}.zip"
mkdir -p dist
rm -f "$OUT"

zip -r -q "$OUT" \
  manifest.json \
  background.js \
  app \
  assets \
  content \
  rules \
  shared \
  README.md \
  -x '*.DS_Store' -x '__MACOSX/*'

echo "已生成 $OUT"
