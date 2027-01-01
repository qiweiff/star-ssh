"""Store transaction tests against a static Linux helper, no real services.

Run with root only inside an isolated, disposable container, for example

docker run --rm --network none --read-only --tmpfs /tmp:exec \
    -v "$(realpath "$helper"):/helper:ro" -v "$PWD/tests:/tests:ro" \
    python:3.12-bookworm python3 /tests/store_native.py /helper

The helper runs in a fresh chroot with private service units, an empty data
directory and stand-ins for systemctl, systemd-run and journalctl. It never
executes an uploaded binary. Requires openssl, chroot, /bin/sh and ldd.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile


SYSTEMCTL = """#!/bin/sh
set -eu
case "$1" in
    show)
        case "$2" in
            --property=FragmentPath,*)
                path=/etc/systemd/system/$3
                if [ -f "$path" ]; then
                    echo LoadState=loaded; echo FragmentPath="$path"
                else
                    echo LoadState=not-found; echo FragmentPath=
                fi
                echo DropInPaths=
                ;;
            --property=ActiveState)
                if [ -s "/run/$4.state" ]; then echo active; else echo inactive; fi
                ;;
            --property=NeedDaemonReload) echo no;;
            *) exit 3;;
        esac
        ;;
    daemon-reload) ;;
    is-enabled) if [ -s "/run/$2.boot" ]; then echo enabled; else echo disabled; exit 1; fi;;
    enable) echo on >"/run/$2.boot";;
    disable) : >"/run/$2.boot";;
    stop) : >"/run/$2.state";;
    restart)
        if [ -s /run/fail ]; then : >/run/fail; exit 1; fi
        echo running >"/run/$2.state"
        ;;
    *) exit 4;;
esac
"""
VERIFY = """#!/bin/sh
set -eu
case "$*" in
    *PrivateNetwork=yes*DynamicUser=yes*ProtectSystem=strict*RuntimeDirectoryMode=0700*) ;;
    *) exit 41;;
esac
read -r version </run/version
case "$*" in
    */xray\\ version) echo "Xray $version (fixture)";;
    */frp?\\ -v) echo "$version";;
    *-c\\ /run/star-ssh-*-check/config.json)
        if [ -s /run/reject ]; then echo 'private-config' >&2; exit 2; fi;;
    *) exit 42;;
esac
"""


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def fixture(root):
    for path in ["bin", "dev", "etc/systemd/system", "tmp", "proc/1",
                 "run/systemd/system", "var/lib/star-ssh"]:
        (root / path).mkdir(parents=True)
    (root / "proc/1/comm").write_text("systemd\n")
    (root / "dev/null").touch()
    shutil.copy("/bin/sh", root / "bin/sh")
    for lib in subprocess.check_output(["ldd", "/bin/sh"], text=True).split():
        if lib.startswith("/"):
            target = root / lib.lstrip("/")
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(lib, target)
    for name, script in {"systemctl": SYSTEMCTL, "systemd-run": VERIFY,
                         "journalctl": "#!/bin/sh\nprintf '\\033[31mred\\033[0m\\n'\n"}.items():
        exe = root / "bin" / name
        exe.write_text(script)
        exe.chmod(0o755)
    cert = root / "var/lib/star-ssh/certs/demo"
    cert.mkdir(parents=True)
    (cert / "record.json").write_text(json.dumps(dict(name="demo", certType="public")))
    subprocess.run(["openssl", "req", "-new", "-x509", "-newkey", "ec",
                    "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
                    "-subj", "/CN=example.test", "-out", cert / "server.crt",
                    "-keyout", cert / "server.key"], capture_output=True, check=True)
    shutil.copy(sys.argv[1], root / "helper")
    (root / "helper").chmod(0o755)


def exercise(root):
    chroot = shutil.which("chroot")

    def call(*args, body=None, fail=False):
        result = subprocess.run([chroot, root, "/helper", "app-store", *args],
                                input=json.dumps(body) if body is not None else "",
                                env={"PATH": "/bin"}, capture_output=True, timeout=25, text=True)
        check("private-config" not in result.stderr, "leaked diagnostics")
        check(bool(result.returncode) == fail, f"unexpected result {args[:3]} {result.stderr[-300:]}")
        return result.stderr if fail else json.loads(result.stdout)

    def install(app, version, *, fail=False):
        info = call(app, "prepare")
        directory = root / info["dir"].lstrip("/")
        sh = (root / "bin/sh").read_bytes()
        suffix = {"xray": ".zip", "frp": ".tar.gz"}.get(app, ".bin")
        file = directory / ("upload-" + "a" * 32 + suffix)
        if app == "xray":
            with zipfile.ZipFile(file, "w", zipfile.ZIP_DEFLATED) as z:
                for name in ("xray", "geoip.dat", "geosite.dat"):
                    z.writestr(name, sh)
        elif app == "frp":
            with tarfile.open(file, "w:gz") as archive:
                for name in ("frpc", "frps"):
                    record = tarfile.TarInfo(f"frp_{version}_linux_{info['arch']}/{name}")
                    record.size = len(sh)
                    archive.addfile(record, io.BytesIO(sh))
        else:
            file.write_bytes(sh)
        (root / "run/version").write_text(version + "\n")
        digest = hashlib.sha256(file.read_bytes()).hexdigest()
        call(app, "install", file.name, version, digest, info["version"]+"@"+info["state"], fail=fail)
        check(not file.exists(), "upload not removed")
        check(call(app, "status")["version"] == (info["version"] if fail else version), "version mismatch")
        return directory

    def service(app, role, conf):
        def act(action, *args, **kw):
            return call(app, role, action, *args, **kw)

        def status():
            return call(app, "status")["services"][role]

        old = act("read")
        if app == "xray":
            check(not old["text"], "fresh install should not generate Xray rules")
        if role == "frps":
            check(len(json.loads(old["text"])["auth"]["token"]) == 48, "missing initial token")
        else:
            act("start", fail=True)
        act("validate", old["revision"], body=conf)
        reject = root / "run/reject"
        reject.write_text("1")
        act("apply", old["revision"], body=conf, fail=True)
        check(act("read") == old, "failed validation changed active config")
        reject.unlink()
        new = act("apply", old["revision"], body=conf)
        check(json.loads(new["text"]) == conf and status()["configured"], "configuration not saved")
        act("apply", old["revision"], body=conf, fail=True)
        act("enable")
        check(status()["boot"], "enable failed")
        act("start")
        act("start", fail=True)
        check(status()["state"] == "running", "not running")
        check(act("logs")["text"] == "red", "unexpected journal")
        call(app, "uninstall", fail=True)
        if app == "xray":
            active = root / call(app, "status")["dir"].lstrip("/") / "active"
            key = active / "starssh-tls-ZGVtbw.key"
            check(key.read_bytes() == (root / "var/lib/star-ssh/certs/demo/server.key").read_bytes(), "TLS deployment")
            current = act("read")
            (root / "run/fail").write_text("1")
            act("apply", current["revision"], body={"inbounds": []}, fail=True)
            check(act("read") == current and key.exists(), "failed restart must restore TLS and config")
            (root / "run/fail").write_text("1")
            install(app, "1.2.4", fail=True)
            check(key.exists() and act("read") == current, "failed upgrade must restore active release")
            install(app, "1.2.4")
            check(status()["state"] == "running" and key.exists(), "live upgrade")
            check(act("read")["text"] == current["text"], "upgrade changed Xray config")
        else:
            call(app, "prepare", fail=True)
        act("restart")
        act("stop")
        act("disable")
        check(status()["state"] == "stopped" and not status()["boot"], "shutdown")
        print(app, role, "passed", flush=True)

    install("tool-example", "1.0.0")
    call("tool-example", "uninstall")
    prefix = "/run/star-ssh-xray/app/starssh-tls-ZGVtbw"
    pair = {"certificateFile": prefix+".crt", "keyFile": prefix+".key"}
    xray = install("xray", "1.2.3")
    firewall = [{"action": "allow", "network": "tcp", "port": 443}, {"action": "block"}]
    service("xray", "xray", {
        "inbounds": [{"streamSettings": {"tlsSettings": {"certificates": [pair]}}}],
        "outbounds": [{"protocol": "freedom", "settings": {"firewall": firewall}}],
    })
    call("xray", "uninstall")
    check((xray / "config.json").exists() and not (xray / "active").is_symlink(), "Xray uninstall")
    install("xray", "1.2.4")
    restored = json.loads(call("xray", "xray", "read")["text"])
    check(restored["outbounds"][0]["settings"]["firewall"] == firewall, "reinstall changed firewall")
    call("xray", "uninstall")
    frp = install("frp", "0.73.0")
    auth = dict(method="token", token="fixture")
    service("frp", "frps", dict(auth=auth, bindPort=7000))
    service("frp", "frpc", dict(auth=auth, serverAddr="example.test", serverPort=7000, proxies=[]))
    path = root / "etc/systemd/system/star-ssh-frpc.service"
    original = path.read_bytes()
    path.write_text("overridden")
    check(call("frp", "status")["external"], "foreign service not recognized")
    call("frp", "uninstall", fail=True)
    path.write_bytes(original)
    call("frp", "uninstall")
    check((frp / "frps.json").exists() and not path.exists(), "frp uninstall")
    print("Store service transactions passed")


if __name__ == "__main__":
    check(os.geteuid() == 0 and Path("/.dockerenv").exists(), "use a disposable container")
    with tempfile.TemporaryDirectory() as tmp:
        target = Path(tmp)
        fixture(target)
        exercise(target)
