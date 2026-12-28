#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${1:?Usage: package-vsix.sh <linux-x64|linux-arm64|darwin-x64|darwin-arm64|win32-x64>}"

bash "$ROOT/scripts/build-helper.sh" "$TARGET"

cd "$ROOT"
VERSION="$(node -p "require('./package.json').version")"
OUT="rsibox-vscode-${TARGET}-${VERSION}.vsix"

npx @vscode/vsce package --target "$TARGET" --no-dependencies -o "$OUT"

if [ "$TARGET" = "win32-x64" ]; then
  EXPECTED="extension/bin/rsibox.exe"
else
  EXPECTED="extension/bin/rsibox"
fi

LISTING="$(unzip -l "$OUT")"
if ! grep -Fq "$EXPECTED" <<< "$LISTING"; then
  echo "ERROR: $OUT is missing bundled helper $EXPECTED" >&2
  exit 1
fi

echo "Verified $OUT contains $EXPECTED"
