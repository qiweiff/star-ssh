#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
BACKEND_DIR="$ROOT_DIR/backend"

if ! command -v go >/dev/null 2>&1; then
  echo "go is required but was not found in PATH" >&2
  exit 1
fi

GOOS_VALUE=${GOOS:-$(go env GOOS)}
GOARCH_VALUE=${GOARCH:-$(go env GOARCH)}
CGO_ENABLED_VALUE=${CGO_ENABLED:-0}
OUTPUT=${OUTPUT:-"$BACKEND_DIR/bin/star-ssh-backend"}

mkdir -p "$(dirname -- "$OUTPUT")"

echo "Building backend for ${GOOS_VALUE}/${GOARCH_VALUE}"
(
  cd "$BACKEND_DIR"
  GOOS="$GOOS_VALUE" \
    GOARCH="$GOARCH_VALUE" \
    CGO_ENABLED="$CGO_ENABLED_VALUE" \
    go build -trimpath -ldflags "-s -w" -o "$OUTPUT" ./cmd
)

echo "Built: $OUTPUT"
