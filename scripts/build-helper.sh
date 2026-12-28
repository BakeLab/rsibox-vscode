#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI_DIR="$ROOT/third_party/rsibox_sdk/cli"

detect_host_target() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux) os="linux" ;;
    Darwin) os="darwin" ;;
    MINGW*|MSYS*|CYGWIN*) os="win32" ;;
    *)
      echo "Unsupported host OS: $os" >&2
      exit 1
      ;;
  esac
  case "$arch" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *)
      echo "Unsupported host architecture: $arch" >&2
      exit 1
      ;;
  esac
  printf '%s-%s\n' "$os" "$arch"
}

TARGET="${1:-$(detect_host_target)}"

case "$TARGET" in
  linux-x64)    GOOS=linux;   GOARCH=amd64; BIN_NAME="rsibox" ;;
  linux-arm64)  GOOS=linux;   GOARCH=arm64; BIN_NAME="rsibox" ;;
  darwin-x64)   GOOS=darwin;  GOARCH=amd64; BIN_NAME="rsibox" ;;
  darwin-arm64) GOOS=darwin;  GOARCH=arm64; BIN_NAME="rsibox" ;;
  win32-x64)    GOOS=windows; GOARCH=amd64; BIN_NAME="rsibox.exe" ;;
  *)
    echo "Unsupported VS Code target: $TARGET (expected linux-x64|linux-arm64|darwin-x64|darwin-arm64|win32-x64)" >&2
    exit 1
    ;;
esac

if [ ! -d "$CLI_DIR" ]; then
  echo "Missing submodule directory: $CLI_DIR (run git submodule update --init --recursive)" >&2
  exit 1
fi

rm -rf "${ROOT:?}/bin"
mkdir -p "$ROOT/bin"
OUT="$ROOT/bin/$BIN_NAME"

(
  cd "$CLI_DIR"
  CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" \
    go build -trimpath -ldflags="-s -w" -o "$OUT" .
)

if [ "$GOOS" != "windows" ]; then
  chmod 0755 "$OUT"
fi

echo "Built bundled helper for $TARGET -> $OUT"
