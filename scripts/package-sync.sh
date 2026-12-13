#!/usr/bin/env bash
# Run from the repository root with GNU tar, Go and Node.js.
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
for arch in amd64 arm64; do
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go -C backend build -mod=readonly \
    -trimpath -ldflags="-s -w" -o "$stage/star-ssh-sync" ./cmd
  archive="$out/star-ssh-sync-linux-$arch.tar"
  tar --owner=0 --group=0 --mode=0755 -cf "$archive" -C "$stage" star-ssh-sync
  tar --owner=0 --group=0 --mode=0644 -rf "$archive" -C "$stage" \
    LICENSE README.md README_EN.md dependencies.txt
  gzip -fn "$archive"
done

sed "s|ghcr.io/qiweiff/star-ssh-sync:latest|$image|" backend/deploy/compose.yaml > "$out/compose.yaml"
test "$(docker compose -f "$out/compose.yaml" config --images)" = "$image"
echo "Built Linux archives and compose.yaml for $image"
