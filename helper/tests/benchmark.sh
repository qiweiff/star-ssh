#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
image="${STAR_SSH_TEST_IMAGE:-python:3.12-bookworm}"
docker run --rm --pull missing --network none --cpus 1 --memory 512m --read-only \
  --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 \
  --tmpfs /tmp:exec,size=128m --tmpfs /var/lib/star-ssh:uid=65534,gid=65534,mode=0700 \
  -v "$(realpath "$1"):/original:ro" -v "$(realpath "$2"):/candidate:ro" \
  -v "$here:/tests:ro" --entrypoint sh "$image" -ec '
    cd /tmp
    cp /original base
    cp /candidate new
    chmod +x base new
    cc -O2 -Wall -Werror -o bench /tests/bench.c
    exec python3 /tests/bench.py
  '
