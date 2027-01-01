#!/usr/bin/env bash
# Never point the CLI at the runner's real /var/lib/star-ssh.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
image="${STAR_SSH_TEST_IMAGE:-python:3.13-trixie}"
docker run --rm --network none --add-host test.example.org:127.0.0.1 --read-only --tmpfs /tmp:exec --tmpfs /var/lib/star-ssh:exec \
  --tmpfs /usr/local/share/ca-certificates --tmpfs /etc/cron.d \
  -v "$(realpath "$1"):/helper:ro" -v "$(realpath "$2"):/nginx:ro" \
  -v "$here:/tests:ro" --entrypoint python3 "$image" /tests/nginx.py
