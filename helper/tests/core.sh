#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
docker run --rm --network none --read-only --tmpfs /tmp:exec --tmpfs /run \
  --tmpfs /var/lib/star-ssh --tmpfs /var/log --tmpfs /etc/init.d:exec --tmpfs /etc/runlevels \
  -v "$(realpath "$1"):/helper:ro" -v "$(realpath "${2:-$1}"):/previous:ro" \
  -v "$here:/tests:ro" --entrypoint python3 "${STAR_SSH_TEST_IMAGE:-python:3.13-trixie}" /tests/core.py
