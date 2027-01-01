"""Isolated Linux CLI, procfs, program service and upgrade tests. Use core.sh."""
import json
import os
from pathlib import Path
import socket
import subprocess
import time


def cli(*args, payload="", fails=False, exe="/helper", **options):
    p = subprocess.run([exe, *args], input=payload, text=True, capture_output=True,
                       timeout=15, **options)
    assert bool(p.returncode) == fails, (args, p.returncode, p.stderr[:350])
    if not fails and p.stdout:
        return json.loads(p.stdout)
    if fails:
        assert (p.stdout or p.stderr) and "panicked" not in p.stderr


def host():
    for invalid in [(), ("invalid",), ("process-kill", "--pid", "0"),
                    ("process-kill", "--pid", "-1"), ("process-kill", "--pid", "9999999999999"),
                    ("process-kill", "--pid", "2", "--signal", "INVALID")]:
        cli(*invalid, fails=True)
    version = cli("version")
    assert version["goos"] == "linux" and version["name"] == "star-ssh-helper"
    info = cli("system-info", "--json")
    assert version.items() <= info.items()
    assert info["uid"] == "0" and info["cpu"]["threads"] and info["memoryTotalKb"]
    assert cli("programs", "list", user=65534)["canManage"] is False
    for args in [(), ("--details",)]:
        view = cli("overview", *args, "--json")
        assert bool(args) == ("details" in view)
        assert view["cpu"]["total"] and view["memory"]["total"] and view["uptime"]
    with socket.socket() as listener, subprocess.Popen(["sleep", "20"]) as child:
        try:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            rows = cli("process-list", "--json")["processes"]
            parent = next(r for r in rows if r["pid"] == os.getpid())
            assert any(x["port"] == listener.getsockname()[1] for x in parent["listeningPorts"])
            assert next(r for r in rows if r["pid"] == child.pid)["ppid"] == os.getpid()
            assert cli("process-kill", "--pid", str(child.pid), "--signal", "TERM")["ok"]
            assert child.wait(timeout=3) == -15
        finally:
            if child.poll() is None:
                child.kill()


def programs():
    # Mock the init manager only. The real runner writes logs, signals its
    # child process group, and removes boot registration on a normal exit.
    for directory in ["/run/openrc", "/etc/runlevels/default", "/tmp/data dir"]:
        Path(directory).mkdir(parents=True)
    Path("/run/openrc/softlevel").write_text("default\n")
    Path("/var/lib/star-ssh/_data_location.json").write_text('{"path":"/tmp/data dir"}')
    os.environ["PATH"] = "/tmp:" + os.environ["PATH"]
    for name, contents in {
        "rc-service": """
case "$2" in
  start|restart) test ! -f /tmp/fail || exit 1; touch /run/"$1" ;;
  stop) rm -f /run/"$1" ;;
  status) test -f /run/"$1" || exit 3 ;;
  *) exit 1 ;;
esac
""",
        "rc-update": """
case "$1" in
  add) touch /etc/runlevels/default/"$2" ;;
  del) rm -f /etc/runlevels/default/"$2" ;;
  *) exit 1 ;;
esac
""",
    }.items():
        path = Path("/tmp", name)
        path.write_text("#!/bin/sh\nset -eu\n" + contents)
        path.chmod(0o755)
    pid = "23221111-1100-4100-8000-112233445566"
    svc = "star-ssh-program-" + pid
    boot = Path("/etc/runlevels/default", svc)
    config = Path("/tmp/data dir/programs", pid + ".json")
    definition = dict(name="程序", command="pwd; echo stderr-ok >&2", workingDirectory="/tmp")
    def action(verb, **opts):
        return cli("programs", verb, pid, **opts)
    def current():
        return cli("programs", "list")["programs"]
    def save(verb, **opts):
        return action(verb, payload=json.dumps(definition), **opts)
    assert not current()
    cli("programs", "create", "../unsafe", fails=True)
    for malformed in ["", "{", " " * 131073, '{"name":"a","command":"x","workingDirectory":"."}']:
        action("create", payload=malformed, fails=True)
    save("create", exe="/previous")
    assert config.is_file() and config.stat().st_mode & 0o777 == 0o600
    assert current()[0]["name"] == definition["name"]
    save("create")
    definition["note"] = "changed"
    save("create", fails=True)
    save("update")
    assert cli("programs", "list", exe="/previous")["programs"][0]["note"] == "changed"
    action("run", fails=True)
    Path("/tmp/fail").touch()
    action("start", fails=True)
    assert not boot.exists()
    Path("/tmp/fail").unlink()
    action("start")
    assert boot.exists() and current()[0]["state"] == "running"
    action("restart")
    action("run", env=dict(os.environ, RC_SVCNAME=svc))
    assert not boot.exists()
    assert "stderr-ok" in action("logs")["text"] and "/tmp" in action("logs")["text"]
    definition["command"] = "echo ready-runner; exec sleep 60"
    save("update")
    with subprocess.Popen(["/helper", "programs", "run", pid], env=dict(os.environ, RC_SVCNAME=svc)) as runner:
        try:
            for _ in range(60):
                if "ready-runner" in action("logs")["text"]:
                    break
                time.sleep(.05)
            else:
                raise AssertionError("runner failed to start")
            runner.terminate()
            assert runner.wait(timeout=8) == 0
        finally:
            if runner.poll() is None:
                runner.kill()
    action("stop")
    assert not boot.exists() and current()[0]["state"] == "stopped"
    action("delete")
    action("delete")
    assert not current() and not config.exists()
    config.symlink_to("/tmp/rc-service")
    save("create", fails=True)
    assert config.is_symlink()


if __name__ == "__main__":
    assert Path("/.dockerenv").exists() and os.getpid() == 1
    host()
    programs()
    print("Core commands, live procfs, signals, OpenRC lifecycle and program upgrade passed.")
