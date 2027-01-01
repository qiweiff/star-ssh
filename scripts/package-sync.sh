#!/usr/bin/env bash
# Run from the repository root with Rust, Zig, binutils, GNU tar, Node.js and Docker Compose.
set -euo pipefail

tag=$(node scripts/check-release.mjs "$@")
image="ghcr.io/${GITHUB_REPOSITORY:-qiweiff/star-ssh}-sync"
image="${image,,}:$tag"
stage="$PWD/tmp/sync-stage"
out="$PWD/tmp/sync-release"
mkdir -p "$stage" "$out"

# Only copy distributable files. Never package a developer's .env or database.
cp LICENSE backend/README.md backend/README_EN.md "$stage/"
node scripts/build-notices.mjs --sync "$stage/dependencies.txt"
source scripts/musl-toolchain.sh
cd backend
prepare_musl_toolchain star-ssh-sync
backend_dir="$PWD"
for arch in amd64 arm64; do
  cd "$backend_dir"
  case "$arch" in
    amd64) cpu=x86_64; machine="Advanced Micro Devices X86-64" ;;
    arm64) cpu=aarch64; machine=AArch64 ;;
  esac
  build_musl_binary "$cpu" star-ssh-sync "$stage/star-ssh-sync"
  headers=$(LC_ALL=C readelf -lW -h "$stage/star-ssh-sync")
  if [[ $headers != *"$machine"* || $headers == *INTERP* ]]; then
    echo "Expected a static Linux $arch server" >&2
    exit 1
  fi
  archive="$out/star-ssh-sync-linux-$arch.tar"
  tar --owner=0 --group=0 --mode=0755 -cf "$archive" -C "$stage" star-ssh-sync
  tar --owner=0 --group=0 --mode=0644 -rf "$archive" -C "$stage" \
    LICENSE README.md README_EN.md dependencies.txt
  gzip -fn "$archive"
done

sed "s|ghcr.io/qiweiff/star-ssh-sync:latest|$image|" deploy/compose.yaml > "$out/compose.yaml"
test "$(docker compose -f "$out/compose.yaml" config --images)" = "$image"
echo "Built Linux archives and compose.yaml for $image"
