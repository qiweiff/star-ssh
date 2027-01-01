#!/usr/bin/env bash
# Use the same musl and C toolchain on Linux and WSL, including for vendored OpenSSL.
set -euo pipefail
cd "$(dirname "$0")"
helper_dir="$PWD"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/star-ssh-helper/$(pwd | sha256sum | cut -c1-16)}"
mkdir -p "$CARGO_TARGET_DIR"
if [[ -z "${ZIG:-}" ]]; then
  ZIG="$HOME/.local/share/starssh-zig/ziglang/zig"
  if ! test -x "$ZIG"; then ZIG="$(command -v zig || true)"; fi
fi
export ZIG
if ! test -x "$ZIG"; then
  echo 'Set ZIG to the Zig 0.14.1 executable (Linux or WSL).' >&2
  exit 1
fi
tool_dir="$CARGO_TARGET_DIR/tools-cc"
mkdir -p "$tool_dir"
cat > "$tool_dir/cc" <<'WRAPPER'
#!/usr/bin/env bash
# cc-rs detects Clang and supplies an LLVM triple. Zig takes its own triple.
args=()
for arg in "$@"; do
  case "$arg" in --target=*-unknown-linux-musl) continue ;; esac
  args+=("$arg")
done
exec "$ZIG" cc -target "$ZIG_TARGET" "${args[@]}"
WRAPPER
printf '%s\n' '#!/bin/sh' 'exec "$ZIG" ar "$@"' > "$tool_dir/ar"
chmod 755 "$tool_dir/cc" "$tool_dir/ar"
out=../src-tauri/resources
mkdir -p "$out"
for arch in x86_64 aarch64; do
  # WSL can lose a long-lived cwd on a Windows drive during a cold build.
  cd "$helper_dir"
  case "$arch" in
    x86_64) suffix=amd64 ;;
    aarch64) suffix=arm64 ;;
  esac
  target="$arch-unknown-linux-musl"
  export ZIG_TARGET="$arch-linux-musl"
  export "CC_${target//-/_}=$tool_dir/cc" "AR_${target//-/_}=$tool_dir/ar"
  # Use Rust's own linker even when building for a different CPU. System cc
  # typically only understands object files for the build host.
  cargo rustc --release --locked --target "$target" --bin star-ssh-helper -- -C linker=rust-lld
  cp "$CARGO_TARGET_DIR/$target/release/star-ssh-helper" "$helper_dir/$out/star-ssh-helper-linux-$suffix"
done
