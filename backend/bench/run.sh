#!/usr/bin/env bash
# Run only compiled local binaries in an offline, disposable Linux container.
set -euo pipefail
driver=$(realpath -e "$1")
old=$(realpath -e "$2")
new=$(realpath -e "${3:-$2}")
mode=compare
if [[ $# == 2 ]]; then mode=smoke; fi
image="${STAR_SSH_BENCH_IMAGE:-python:3.13-trixie}"
docker run --rm --network none --read-only --cpuset-cpus 0-3 --memory 1g \
  --security-opt no-new-privileges --tmpfs /tmp:exec,size=128m -v /work \
  -v "$driver:/client:ro" -v "$old:/base:ro" -v "$new:/candidate:ro" \
  --entrypoint sh "$image" -ec '
    chown 65534:65534 /work
    chmod 700 /work
    cp /base /tmp/go-sync
    cp /candidate /tmp/rust-sync
    cp /client /tmp/sync-bench
    for name in go rust; do
      printf "#!/bin/sh\nexec taskset -c 0,1 /tmp/%s-sync\n" "$name" > "/tmp/$name"
    done
    chmod 755 /tmp/go /tmp/rust /tmp/*-sync /tmp/sync-bench
    python3 - "$1" <<PY
import hashlib, json, platform, sys
from pathlib import Path
def info(path):
    data = Path("/tmp",path).read_bytes()
    return dict(bytes=len(data),sha256=hashlib.sha256(data).hexdigest())
cpu = next(l.split(":",1)[1].strip() for l in Path("/proc/cpuinfo").read_text().splitlines() if l.startswith("model name"))
print(json.dumps(dict(mode=sys.argv[1],kernel=platform.release(),arch=platform.machine(),cpu=cpu,
                      server_cpus=[0,1],client_cpus=[2,3],driver=info("sync-bench"),
                      go=info("go-sync"),rust=info("rust-sync") if sys.argv[1]=="compare" else None)))
PY
    exec setpriv --reuid=65534 --regid=65534 --clear-groups taskset -c 2,3 /tmp/sync-bench "$1"
  ' sh "$mode"
