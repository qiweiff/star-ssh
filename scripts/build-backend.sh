#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
BACKEND_DIR="$ROOT_DIR/backend"

OUTPUT=${OUTPUT:-"$BACKEND_DIR/bin/star-ssh-backend"}
mkdir -p "$(dirname -- "$OUTPUT")"
OUTPUT="$(cd "$(dirname -- "$OUTPUT")" && pwd)/$(basename -- "$OUTPUT")"
cd "$BACKEND_DIR"

# Preserve Linux cross-build invocations of the previous script.
if [[ -n "${GOOS:-}${GOARCH:-}" ]]; then
  case "${GOOS:-linux}/${GOARCH:-$(uname -m)}" in
    linux/amd64|linux/x86_64) arch=x86_64 ;;
    linux/arm64|linux/aarch64) arch=aarch64 ;;
    *) echo 'Supported cross-builds: linux/amd64 or linux/arm64' >&2; exit 1 ;;
  esac
  source "$SCRIPT_DIR/musl-toolchain.sh"
  prepare_musl_toolchain star-ssh-sync
  build_musl_binary "$arch" star-ssh-sync "$OUTPUT"
else
  target_dir=${CARGO_TARGET_DIR:-target}
  cargo build --release --locked --bin star-ssh-sync --target-dir "$target_dir"
  binary="$target_dir/${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}release/star-ssh-sync"
  case "${CARGO_BUILD_TARGET:-$(rustc -vV | sed -n 's/^host: //p')}" in
    *-windows-*) binary+=.exe ;;
  esac
  cp "$binary" "$OUTPUT"
fi

echo "Built: $OUTPUT"
