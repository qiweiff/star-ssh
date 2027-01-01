#!/usr/bin/env bash
# Source from the helper and sync-server builds. Rust links its own musl;
# Zig cross-compiles their C dependencies (OpenSSL or bundled SQLite).
prepare_musl_toolchain() {
  local tool_dir
  export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/$1/$(pwd | sha256sum | cut -c1-16)}"
  mkdir -p "$CARGO_TARGET_DIR"
  CARGO_TARGET_DIR=$(cd "$CARGO_TARGET_DIR" && pwd)
  if [[ -z "${ZIG:-}" ]]; then
    ZIG="$HOME/.local/share/starssh-zig/ziglang/zig"
    if ! test -x "$ZIG"; then ZIG="$(command -v zig || true)"; fi
  fi
  if ! test -x "$ZIG"; then
    echo 'Set ZIG to the Zig 0.14.1 executable (Linux or WSL).' >&2
    return 1
  fi
  export ZIG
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
}

build_musl_binary() {
  local arch="$1" bin="$2" dest="$3" target="$1-unknown-linux-musl"
  local tool_dir="$CARGO_TARGET_DIR/tools-cc"
  export ZIG_TARGET="$arch-linux-musl"
  export "CC_${target//-/_}=$tool_dir/cc" "AR_${target//-/_}=$tool_dir/ar"
  cargo rustc --release --locked --target "$target" --bin "$bin" -- -C linker=rust-lld
  cp "$CARGO_TARGET_DIR/$target/release/$bin" "$dest"
}
