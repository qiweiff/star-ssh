"""Real store smoke test. Run only in an empty, disposable Docker-in-Docker
container with docker, compose, cron and Python installed. No host socket.

STARSSH_DISPOSABLE_DIND=1 python3 tests/store_dind.py ./star-ssh-helper
Use --sync-upgrade to exercise in-place updates and rollback with two real
Sync images in a fresh daemon instead of running the regular store suite.
Pass --catalog catalog.json to use a reviewed local catalog instead of the
pinned images below. Delete the entire test container after the run.
"""
import argparse
import json
import os
import selectors
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
from urllib.request import urlopen


def run(*args, stdin="", fail=False, env=None):
    result = subprocess.run(args, input=stdin, capture_output=True, timeout=620, text=True, env=env)
    if bool(result.returncode) != fail:
        # Never print SQL, connection information or raw Docker diagnostics.
        if args[0] == helper:
            raise RuntimeError(f"unexpected helper exit {result.returncode}: {result.stderr[-400:]}")
        raise RuntimeError(f"unexpected {args[0]} exit {result.returncode}")
    return result.stderr if fail else result.stdout.strip()


def check(ok, what):
    if not ok:
        raise RuntimeError(what)


def recipes():
    versions = {
        "redis": ("7.4.12-alpine", 6379, "/data", "7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe"),
        "mysql": ("8.4.13.1", 3306, "/var/lib/mysql", "40cbe63f35f4ebcf8261d4bf3eceabce8a7d0043fef38b36315206a0c91a60ea"),
        "postgres": ("17.12-bookworm", 5432, "/var/lib/postgresql/data", "b05ed042e6779f57c6a9b67eb475035c254a7ac8b6dfb1280491aa5bd83da3b8"),
    }
    result = {key: dict(database=key, image="docker.io/library/"+key, tag=tag, port=port,
                        dataPath=path, digest="sha256:"+digest, environment={})
              for key, (tag, port, path, digest) in versions.items()}
    result["sync"] = dict(image="ghcr.io/qiweiff/star-ssh-sync", tag="v0.2.22", port=14403,
                          dataPath="/app/data", healthPath="/health",
                          environment={"STAR_SSH_SYNC_ADDR": ":14403", "STAR_SSH_SYNC_DATA_DIR": "/app/data"},
                          digest="sha256:7b822225b25604b120b11eb85728a6bc1e913cabd567899d5678162d9c24b876")
    return result


def exercise_upgrade():
    old = recipes()["sync"]
    new = {**old, "tag": "v0.2.33", "digest": "sha256:7b81c89bf209519164f007ddd49626af8fda6c05c8bfc95f403acc4ddb46c5cb"}
    app = "compose-star-ssh-sync"
    command = [helper, "app-store", "compose"]

    def payload(template, action, **args):
        return json.dumps(dict(id=app, template=template, request=dict(type=action, **args)))

    def call(template, action, fail=False, **args):
        response = run(*command, stdin=payload(template, action, **args), fail=fail)
        return response if fail else json.loads(response)

    def container():
        cid = run("docker", "ps", "-aq", "--filter", "label=com.starssh.store.instance="+instance)
        check(cid and "\n" not in cid, "expected exactly one application container")
        return cid

    def verify(tag, state):
        status = call(new, "status")
        for key in ("binding", "volume", "network", "instance", "dir"):
            check(status[key] == initial[key], f"unexpected change to {key}")
        check(status["state"] == state and status["tag"] == tag, "wrong state or tag")
        check(run("docker", "network", "inspect", "--format", "{{.Id}}", status["network"]) == network,
              "network was replaced")
        if state == "healthy":
            check(run("docker", "exec", container(), "cat", "/app/data/qa-marker") == "preserved", "data lost")
        return status

    def disrupt(fault):
        # Wait for creation of the target container. Then either interrupt the
        # helper or stop the new service before it can pass its health check.
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, bufsize=0) as proc:
            try:
                proc.stdin.write(payload(new, "upgrade", **args).encode())
                proc.stdin.close()
                with selectors.DefaultSelector() as events:
                    events.register(proc.stderr, selectors.EVENT_READ)
                    for percent in ([90, 97] if fault == "rollback" else [90]):
                        while True:
                            check(events.select(300), "timed out waiting for health check")
                            line = proc.stderr.readline()
                            check(line, "helper exited before health check")
                            if line.startswith(b"starssh-progress:") and json.loads(line.split(b":", 1)[1])["percent"] == percent:
                                break
                        if fault == "interrupt":
                            proc.kill()
                        else:
                            run("docker", "stop", "-t", "1", container())
                check(proc.wait(timeout=220) != 0, "fault was not detected")
                if fault != "interrupt":
                    expected = "自动回滚也失败" if fault == "rollback" else "已自动回滚至 " + old["tag"]
                    check(expected in proc.stderr.read().decode(), "unexpected rollback outcome")
            finally:
                if proc.poll() is None:
                    proc.kill()

    for running in (True, False):
        binding = {"mode": "none"} if running else {"mode": "local", "port": 14403}
        call(old, "install", binding=binding)
        initial = call(new, "status")
        check(initial["updateTag"] == new["tag"], "update not offered")
        instance = initial["instance"]
        network = run("docker", "network", "inspect", "--format", "{{.Id}}", initial["network"])
        run("docker", "exec", container(), "sh", "-c", "echo preserved >/app/data/qa-marker")
        args = dict(instance=instance, previous=binding, running=running, fromTag=old["tag"])
        if running:
            call(new, "upgrade", fail=True, **{**args, "running": False})
            call(new, "upgrade", fail=True, **{**args, "fromTag": "v0.2.21"})
            run("docker", "network", "create", "extra")
            run("docker", "network", "connect", "extra", container())
            check("容器网络" in call(new, "upgrade", fail=True, **args), "extra network was not detected")
            run("docker", "network", "disconnect", "extra", container())
            verify(old["tag"], "healthy")
            disrupt("health")
            verify(old["tag"], "healthy")
            print("PASS failed health check rolled back", flush=True)
            for fault in ("interrupt", "rollback"):
                disrupt(fault)
                pending = call(new, "status")["pendingUpgrade"]
                check(pending == {"running": True, "to": new["tag"], "from": old["tag"]}, "wrong recovery plan")
                call(new, "uninstall", instance=instance, fail=True)
                call(new, "recoverUpgrade", instance=instance, pendingUpgrade={**pending, "running": False}, fail=True)
                call(new, "recoverUpgrade", instance=instance, pendingUpgrade=pending)
                verify(old["tag"], "healthy")
                print(f"PASS {fault} fault and explicit recovery", flush=True)
        else:
            call(old, "stop", instance=instance)
        call(new, "upgrade", **args)
        if not running:
            verify(new["tag"], "stopped")
            call(new, "start", instance=instance, previous=binding)
        check("updateTag" not in verify(new["tag"], "healthy"), "same-version update offered")
        check("updateTag" not in call(old, "status"), "downgrade offered")
        call(old, "upgrade", fail=True, **{**args, "fromTag": new["tag"], "running": True})
        call(new, "stop", instance=instance)
        call(new, "uninstall", instance=instance)
        if running:
            # Reinstallation from a stale catalog must not silently downgrade a volume.
            call(old, "install", binding=binding)
            restored = call(old, "status")
            instance = restored["instance"]
            check(restored["tag"] == new["tag"] and restored["state"] == "healthy", "silent downgrade")
            check(run("docker", "exec", container(), "cat", "/app/data/qa-marker") == "preserved", "reinstall lost data")
            call(new, "stop", instance=instance)
            call(new, "uninstall", instance=instance)
        call(new, "deleteVolume", instance=instance, confirm=initial["volume"])
        print("PASS upgrade of", "running" if running else "stopped", "Sync", flush=True)


def exercise(engine, recipe):
    app = "compose-star-ssh-sync" if engine == "sync" else "compose-" + engine
    project = "starssh-" + app
    volume = project + "_data"
    task = Path("/etc/cron.d") / project
    check(not task.exists(), "existing Cron entry")
    instance = ""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        binding = dict(mode="local", port=s.getsockname()[1])

    def call(action, *, fail=False, env=None, **kwargs):
        nonlocal instance
        if action not in ("status", "install"):
            kwargs.setdefault("instance", instance)
        body = json.dumps(dict(id=app, template=recipe, request=dict(type=action, **kwargs)))
        op = kwargs.get("operation", {}).get("kind", action)
        print(engine, op, "(expect rejection)" if fail else "", flush=True)
        response = run(helper, "app-store", "compose", stdin=body, fail=fail, env=env)
        if fail:
            return response
        status = json.loads(response)
        check(not status.get("blocked") and status["engine"]["state"] == "running", "Docker unavailable")
        if action == "status":
            instance = status.get("instance", "")
        return status

    def db(kind, **kwargs):
        return call("database", operation=dict(kind=kind, **kwargs))["database"]

    def exec_db(command, *args, stdin="", fail=False):
        container = run("docker", "ps", "-q", "--filter", "label=com.starssh.store.instance="+instance)
        check(container and "\n" not in container, "expected one database")
        return run("docker", "exec", "-i", container, "sh", "-ec", command, "db", *args, stdin=stdin, fail=fail)

    check(not call("status")["installed"], "unexpected existing installation")
    call("install", binding=binding)
    check(call("status")["state"] == "healthy", "health check failed")
    call("stop", instance="a" * 32, fail=True)
    call("restart", previous=binding)
    call("rebind", previous=binding, binding={"mode": "none"})
    check(call("status")["binding"] == {"mode": "none"}, "failed rebind")
    call("rebind", previous=binding, binding={"mode": "none"}, fail=True)
    call("rebind", previous={"mode": "none"}, binding=binding)
    if engine == "sync":
        def healthy():
            with urlopen(f"http://127.0.0.1:{binding['port']}/health", timeout=10) as r:
                check(r.status == 200, "sync endpoint unreachable")
        healthy()
        st = call("status")
        check(st["network"] == project + "_default" and st["containerPort"] == 14403, "missing network details")
        call("logs")
        call("database", operation={"kind": "password"}, fail=True)
        call("stop")
        call("rebind", previous=binding, binding={"mode": "none"})
        check(call("status")["state"] == "stopped", "rebind started stopped app")
        call("rebind", previous={"mode": "none"}, binding=binding)
        call("start", previous=binding)
        healthy()
        call("stop")
        call("uninstall")
        check(call("status")["retained"], "volume not retained")
        call("install", binding=binding)
        check(call("status")["state"] == "healthy", "reinstall failed")
        call("stop")
        call("uninstall")
        call("status")
        call("deleteVolume", confirm=volume)
        check(not call("status")["retained"], "retained record not removed")
        print("sync passed", flush=True)
        return
    password = db("password")["password"]
    overview = db("overview")
    check(len(password) == 48 and overview.get("connections") and not overview.get("warning"), "overview failure")
    check(password not in call("logs").get("logs", ""), "credentials in logs")
    params = {}
    redis = engine == "redis"
    mysql = engine == "mysql"
    redis_cli = """export REDISCLI_AUTH="$(cut -d ' ' -f 2 /run/starssh/access)"; redis-cli --raw """
    if redis:
        exec_db(redis_cli + "set starssh_test 42")
        db("backup")
        exec_db(redis_cli + "del starssh_test")
    else:
        name = "shop_db"
        db("create", name=name)
        grant = db("grant", name=name)
        check(len(grant["password"]) == 48 and grant["username"].startswith("ss_shop_db_"), "grant failure")

        def as_app(target, sql, fail=False):
            cli = ('read -r MYSQL_PWD; export MYSQL_PWD; exec mysql --batch -h 127.0.0.1 -u "$1" "$2"'
                   if mysql else 'read -r PGPASSWORD; export PGPASSWORD; exec psql -XqAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$1" -d "$2"')
            return exec_db(cli, grant["username"], target, stdin=grant["password"]+"\n"+sql+"\n", fail=fail)

        as_app(name, "CREATE TABLE entries (n int); INSERT INTO entries VALUES (42);")
        db("create", name="shopxdb")
        as_app("shopxdb", "SELECT 1;", fail=True)
        db("drop", name="shopxdb")
        call("database", operation={"kind": "drop", "name": name}, fail=True)
        db("revoke", name=name)
        as_app(name, "SELECT 1;", fail=True)
        admin = ('export MYSQL_PWD="$(cat /run/starssh/access)"; exec mysql -uroot --batch --skip-column-names "$1"'
                 if mysql else 'exec psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$1"')
        if mysql:
            exec_db(admin, name, stdin="CREATE EVENT starssh_demo ON SCHEDULE EVERY 1 DAY STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO SELECT 1;\n")
        db("backup", name=name)
        params["name"] = "restored"
    backups = db("overview")["backups"]
    check(len(backups) == 1, "backup missing")
    params["file"] = backups[0]["file"]
    if redis:
        # Simulate losing the result immediately after a successful RDB swap.
        with tempfile.TemporaryDirectory() as tmp:
            shim = Path(tmp) / "docker"
            shim.write_text("""#!/bin/sh
case "$*" in
    "run "*"mv -f .starssh-incoming dump.rdb") "$TEST_DOCKER" "$@" || exit 1; exit 42 ;;
esac
exec "$TEST_DOCKER" "$@"
""")
            shim.chmod(0o700)
            env = dict(os.environ, PATH=tmp+":"+os.environ["PATH"], TEST_DOCKER=shutil.which("docker"))
            result = call("database", operation=dict(kind="restore", **params), fail=True, env=env)
            check("已回退" in result and exec_db(redis_cli+"exists starssh_test") == "0", "failed Redis rollback")
    db("restore", **params)
    if redis:
        check(exec_db(redis_cli+"get starssh_test") == "42", "missing Redis value")
        db("rotate")
        next_password = db("password")["password"]
        check(next_password != password, "password rotation failed")
        password = next_password
    else:
        check(exec_db(admin, "restored", stdin="SELECT n FROM entries;\n") == "42", "missing SQL data")
        if mysql:
            file = Path(call("status")["dir"]) / "backups" / params["file"]
            check(b"starssh_demo" in file.read_bytes(), "missing event definition")
            count = exec_db(admin, "restored", stdin="SELECT COUNT(*) FROM information_schema.events WHERE event_schema='restored';\n")
            check(count == "0", "scheduled events must not be duplicated")
        db("drop", name="restored")
    db("removeBackup", file=params["file"])
    original = overview["config"]
    value = {"redis": 0, "mysql": 151, "postgres": 100}[engine]
    new = original.replace(str(value), str(value+32), 1)
    db("configure", text=new, expected=original)
    call("database", operation=dict(kind="configure", text=new, expected=original), fail=True)
    db("schedule", hour=3, keep=2)
    run(helper, "app-store", "backup", app, instance)
    check(any(b["automatic"] for b in db("overview")["backups"]), "no scheduled backup")
    call("stop")
    call("uninstall")
    check(not task.exists() and call("status")["retained"], "uninstall failure")
    call("install", binding=binding)
    call("status")
    check(password == db("password")["password"], "password changed on reinstall")
    if not redis:
        db("drop", name=name)
    call("stop")
    call("uninstall")
    call("clearVolumeRecord", confirm=volume, fail=True)
    call("deleteVolume", confirm="wrong", fail=True)
    call("deleteVolume", confirm=volume)
    check(not call("status")["retained"] and not instance, "retained record still present")
    check(not run("docker", "volume", "ls", "-q", "--filter", "name=^"+volume+"$"), "volume still present")
    call("install", binding=binding)
    call("status")
    check(password == db("password")["password"] and db("overview")["backups"], "lost credentials or independent backups")
    if redis:
        check(exec_db(redis_cli+"exists starssh_test") == "0", "Redis volume was not cleaned")
    call("stop")
    call("uninstall")
    run("docker", "volume", "rm", volume)
    call("clearVolumeRecord", confirm=volume)
    check(not call("status")["retained"], "record not cleared")
    print(engine, "passed", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("helper")
    parser.add_argument("engines", nargs="*")
    parser.add_argument("--catalog", type=Path)
    parser.add_argument("--sync-upgrade", action="store_true")
    args = parser.parse_args()
    helper = str(Path(args.helper).resolve(strict=True))
    check(os.geteuid() == 0 and os.environ.get("STARSSH_DISPOSABLE_DIND") == "1", "only for disposable DinD")
    check(Path("/.dockerenv").exists() and any(p.read_text().strip() == "dockerd" for p in Path("/proc").glob("[0-9]*/comm") if p.exists()), "expected DinD")
    check(not os.environ.get("DOCKER_HOST") and not os.environ.get("DOCKER_CONTEXT"), "expected default local socket")
    check(not run("docker", "ps", "-aq") and not run("docker", "volume", "ls", "-q"), "expected empty Docker daemon")
    root = Path("/var/lib/star-ssh")
    root.mkdir(mode=0o700, exist_ok=True)
    check(not any(root.iterdir()), "expected empty data directory")
    Path("/etc/cron.d").mkdir(exist_ok=True)
    if args.sync_upgrade:
        exercise_upgrade()
        raise SystemExit(0)
    catalog = recipes()
    if args.catalog:
        catalog = {a["compose"].get("database", "sync"): a["compose"] for a in json.loads(args.catalog.read_text())["apps"]
                   if a.get("compose", {}).get("database") or a["id"] == "compose-star-ssh-sync"}
        check(catalog, "missing Compose catalog entries")
    for engine in args.engines or list(catalog):
        check(engine in recipes(), "unknown Compose application")
        exercise(engine, catalog[engine])
