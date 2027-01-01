#!/usr/bin/env bash
# Use the same musl and C toolchain on Linux and WSL, including for vendored OpenSSL.
set -euo pipefail
cd "$(dirname "$0")"
helper_dir="$PWD"
source ../scripts/musl-toolchain.sh
prepare_musl_toolchain star-ssh-helper
out=../src-tauri/resources
mkdir -p "$out"
for arch in x86_64 aarch64; do
  # WSL can lose a long-lived cwd on a Windows drive during a cold build.
  cd "$helper_dir"
  case "$arch" in
    x86_64) suffix=amd64 ;;
    aarch64) suffix=arm64 ;;
  esac
  build_musl_binary "$arch" star-ssh-helper "$helper_dir/$out/star-ssh-helper-linux-$suffix"
done
