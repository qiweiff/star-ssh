"""Offline Docker CLI integration (requires an empty disposable DinD daemon).
STARSSH_DISPOSABLE_DIND=1 python3 tests/docker_dind.py ./star-ssh-helper [redis-image]
The image must already be loaded. No image or package downloads are needed.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def check(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def run(*args):
    result = subprocess.run(args, text=True, capture_output=True, timeout=150)
    check(result.returncode == 0, f"unexpected exit {result.returncode} for {args[:3]} {result.stderr[-160:]}")
    return result.stdout.strip()


def docker(*args):
    return run("docker", *args)


def action(command, *args):
    output = json.loads(run(helper, "docker", command, *args))
    calls.add(command)
    return output


def exercise():
    check(action("engine-status")["state"] == "running", "missing Docker Engine")
    check(action("dashboard")["containerTotal"] == 0, "expected no containers")
    check(action("image-list"), "missing test image")
    check(action("system-df")["images"]["total"] > 0, "df image count")
    volume = "starssh-ops-data"
    network = "starssh-ops-net"
    container = "starssh-ops-container"
    tag = "starssh-ops:local"
    docker("tag", image, tag)
    action("volume-create", volume, "--driver", "local")
    check(any(v["name"] == volume for v in action("volume-list")), "missing new volume")
    check(action("volume-inspect", volume)["name"] == volume, "volume inspection")
    action("network-create", json.dumps({"name": network, "driver": "bridge"}))
    check(any(n["name"] == network for n in action("network-list")), "missing new network")
    request = {"image": tag, "name": container, "env": ["APP=two words"], "volumes": [volume + ":/data"],
               "entrypoint": "sh", "command": ["-c", "echo started; exec sleep 600"]}
    action("container-run", json.dumps(request))
    check(action("container-list", "--no-stats")[0]["name"] == container, "container list")
    check(action("container-list")[0]["state"] == "running", "container state")
    check("APP=two words" in action("container-inspect", container)["env"], "environment")
    check("started" in action("container-logs", container, "--tail", "1")["logs"], "logs")
    action("network-connect", network, "--container", container)
    check(action("network-inspect", network)["containers"][0]["name"] == container, "network attachment")
    action("network-disconnect", network, "--container", container)
    for operation in ("restart", "stop", "start", "kill"):
        action("container-control", container, "--action", operation)
    action("container-delete", container, "--force")
    action("network-delete", network)
    action("volume-delete", volume)
    with tempfile.TemporaryDirectory() as tmp:
        compose = Path(tmp, "compose.yaml")
        spec = {"services": {"db": {"image": tag, "pull_policy": "never",
                                    "entrypoint": ["sh", "-c", "echo started; exec sleep 600"]}}}
        compose.write_text(json.dumps(spec))
        target = (str(compose), "--project", "starssh-ops")
        action("compose-control", *target, "--action", "up")
        check(any(p["name"] == "starssh-ops" for p in action("compose-list")), "missing Compose project")
        check(action("compose-ps", *target)[0]["name"] == "db", "project labels")
        check(action("compose-ps", str(compose), "--project", "starssh-ops")[0]["status"] == "running", "Compose service")
        check("started" in action("compose-logs", *target)["logs"], "Compose logs")
        action("compose-control", *target, "--action", "recreate", "--service", "db")
        action("compose-control", *target, "--action", "down")
    action("image-delete", tag)
    check(not docker("ps", "-aq"), "expected empty daemon after cleanup")
    action("prune", "--kind", "container")
    action("prune", "--kind", "volume")
    check(not docker("volume", "ls", "-q"), "expected no remaining volumes")
    action("image-prune")
    print("Docker integration passed", len(calls), "commands", sorted(calls))


if __name__ == "__main__":
    check(os.environ.get("STARSSH_DISPOSABLE_DIND") == "1" and os.geteuid() == 0, "requires disposable DinD")
    check(Path("/.dockerenv").exists() and any(p.read_text().strip() == "dockerd"
          for p in Path("/proc").glob("[0-9]*/comm") if p.exists()), "missing private daemon")
    check(not os.environ.get("DOCKER_HOST") and not os.environ.get("DOCKER_CONTEXT"), "unexpected context")
    check(docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}") == "unix:///var/run/docker.sock", "requires default socket")
    check(not docker("ps", "-aq") and not docker("volume", "ls", "-q"), "requires empty daemon")
    helper = str(Path(sys.argv[1]).resolve(strict=True))
    image = sys.argv[2] if len(sys.argv) > 2 else "redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe"
    docker("image", "inspect", image)
    calls = set()
    exercise()
