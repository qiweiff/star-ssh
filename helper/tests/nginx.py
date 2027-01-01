"""Real CLI tests, including rollback and stale revisions. Only in nginx.sh."""
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import time
from acme_local import test_acme

root = Path("/var/lib/star-ssh")
assert Path("/.dockerenv").exists() and not list(root.iterdir())
count = 0


def run(*args, fail=False, init=False, data=None):
    global count
    env = os.environ.copy()
    if init:
        env["RC_SVCNAME"] = "star-ssh-nginx"
    r = subprocess.run(["/helper", "site-certs", *args], timeout=25, env=env,
                       input=json.dumps(data) if data else "", capture_output=True, text=True)
    assert (r.returncode == 0) != fail and r.returncode in (0, 1, 2), (
        args[:3], r.returncode, r.stderr[-500:])
    count += 1
    if fail:
        return r.stderr
    return json.loads(r.stdout) if r.stdout else None


def request(path, expected, body=None):
    for _ in range(30):
        c = http.client.HTTPConnection("127.0.0.1", 18120, timeout=1)
        try:
            c.request("GET", path, headers={"Host": "test.example.org", "Connection": "close"})
            res = c.getresponse()
            actual = res.read()
            if res.status == expected and (body is None or actual == body):
                return
        except OSError:
            pass
        finally:
            c.close()
        time.sleep(.1)
    raise AssertionError((path, expected))


ng = Path("/nginx")
version = re.search(r"nginx/(\S+)", subprocess.check_output(
    [ng, "-v"], stderr=subprocess.STDOUT, text=True))[1]
upload = root / "site-certs" / ("nginx-install-" + "1"*32)
upload.parent.mkdir(exist_ok=True)
digest = hashlib.sha256(ng.read_bytes()).hexdigest()
install = ("nginx", "install", "--source", "bundled", "--nginx-bin", str(upload),
           "--version", version, "--sha256")
assert not run("nginx", "status")["installed"]
shutil.copy(ng, upload)
run(*install, "0"*64, fail=True)
assert not upload.exists()
shutil.copy(ng, upload)
assert run(*install, digest)["installed"]
assert not run("nginx", "status")["running"]
run("nginx", "start", init=True)
assert run("nginx", "status")["running"]
run("nginx", "reload", init=True)
run("nginx", "validate-reload")
up = ("nginx", "upstream")
n = ("--name", "sample")
run(*up, "list")
assert run(*up, "status", *n)["revision"] == "absent"
apply = (*up, "apply", *n, "--server", "127.0.0.1:8001", "--expected-revision", "absent")
record = run(*apply)["current"]
run(*apply, fail=True)
run(*up, "apply", *n, "--server", "127.0.0.1:0", fail=True)
assert run(*up, "status", *n)["revision"] == record["revision"]
run(*up, "delete", *n, "--expected-revision", record["revision"])

web = Path("/tmp/www")
web.mkdir()
(web / "index.html").write_bytes(b"test")
domains = ("--domains", "test.example.org", "--http-port", "18120")
create = ("website", "create", *n, "--type", "static", "--static-root", str(web),
          "--http-enabled", *domains, "--nginx-options", "{}")
site = run(*create)
request("/index.html", 200, b"test")
run("website", "probe", "--target", "127.0.0.1:18120")
run("website", "probe", "--target", "invalid,host", fail=True)
assert run("website", "list")["websites"][0]["name"] == "sample"
run(*create, fail=True)
run(*create, "--allow-update", "--expected-revision", "wrong", fail=True)
run("website", "config-reset", *n, "--expected-revision", site["revision"])
run("website", "rewrite-paths")
run("cert", "challenge-config", *n, *domains)
token = ("--token", "starssh-test_01")
run("cert", "challenge-set", *n, *token, "--content", "proof")
request("/.well-known/acme-challenge/" + token[1], 200, b"proof")
run("cert", "challenge-clear", *n, *token)
request("/.well-known/acme-challenge/" + token[1], 404)
run("cert", "challenge-set", *n, "--token", "../bad", "--content", "bad", fail=True)
run("website", "delete", *n)
assert not run("website", "list")["websites"]

cert = "/tmp/local.crt"
key = "/tmp/local.key"
subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-subj", "/CN=test.example.org", "-addext", "subjectAltName=DNS:test.example.org",
                "-keyout", key, "-out", cert, "-days", "1"], check=True, capture_output=True)
pair = ("--cert-path", cert, "--key-path", key)
raw = Path(cert).read_bytes()
fingerprint = ("--ca-fingerprint", hashlib.sha256(raw).hexdigest())
assert not run("trust", "check", *fingerprint)["trusted"]
run("trust", "check", "--ca-fingerprint", "../test", fail=True)
run("trust", "install", "--ca-cert", "!", fail=True)
refresh = Path("/tmp/update-ca-certificates")
refresh.write_text("#!/bin/sh\nexit 1\n")
refresh.chmod(0o755)
os.environ["PATH"] = "/tmp:" + os.environ["PATH"]
install_ca = ("trust", "install", "--ca-cert", base64.b64encode(raw).decode())
run(*install_ca, fail=True)
assert not run("trust", "check", *fingerprint)["trusted"]
refresh.write_text("#!/bin/sh\nexit 0\n")
assert run(*install_ca)["trusted"]
assert run("trust", "check", *fingerprint)["fingerprintMatches"]
assert run("cert", "status", *pair)["ok"]
run("cert", "external-save", *n, *pair)
assert len(run("cert", "list")["records"]) == 1
run("cert", "external-delete", *n, *pair)
assert not run("cert", "list")["records"]
csr = run("cert", "csr-gen", *n, "--hosts", "test.example.org,*.example.org")
subprocess.run(["openssl", "req", "-in", csr["csrPath"], "-verify", "-noout"], check=True)
accounts = ("cert", "accounts", "--action")
assert not run(*accounts, "list")
for provider in ("cloudflare", "esa", "alidns", "tencentcloud", "huaweicloud"):
    account = dict(kind="dns", provider=provider, name="zone", zone="example.org",
                   secret="fixture-secret", accessId="fixture-access")
    run(*accounts, "save", data={**account, "zone": "*.example.org"}, fail=True)
    result = run(*accounts, "save", data=account)
    assert len(result) == 1 and "fixture-secret" not in json.dumps(result)
    run(*accounts, "save", data=account, fail=True)
    entry = result[0]
    stored = root / "acme/profiles" / (entry["id"] + ".json")
    assert stored.stat().st_mode & 0o077 == 0
    run(*accounts, "save", data={**entry, "name": "renamed"})
    assert json.loads(stored.read_text())["secret"] == account["secret"]
    assert "fixture-secret" not in json.dumps(run(*accounts, "list"))
    assert not run(*accounts, "delete", data={"id": entry["id"]})
    assert not stored.exists()
run(*accounts, "delete", data={"id":"../../illegal"}, fail=True)
test_acme(run)
run("cert", "auto-renew-install")
cron = Path("/etc/cron.d/star-ssh-cert-renew")
assert "cert renew-due --scheduled" in cron.read_text()
run("cert", "auto-renew-save", "--name", "local", "--enabled", "--renew-before-days", "90", fail=True)
run("cert", "auto-renew-save", "--name", "local", "--enabled", "--renew-before-days", "10")
run("cert", "auto-renew-save", "--name", "local", "--disabled")
leaf = root / "certs/local"
website = run(*create, "--https-enabled", "--https-port", "18443",
              "--cert-dir", str(leaf), "--cert-path", str(leaf / "server.crt"),
              "--key-path", str(leaf / "server.key"))
run("nginx", "stop", init=True)
assert not run("nginx", "status")["running"]
with socket.socket() as occupied:
    occupied.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    occupied.bind(("127.0.0.1", 80))
    occupied.listen()
    error = run("nginx", "start", init=True, fail=True)
    assert "80" in error and "PID" in error and "python" in error, error

# Copy exactly the persistent entries the desktop would move. A broken
# customized config must roll back the copy without touching the source.
dest = Path("/tmp/new data")
dest.mkdir()
for name in ("acme", "certs", "nginx", "websites"):
    shutil.copytree(root / name, dest / name, symlinks=True)
old_config = Path(website["configPath"])
conf = dest / old_config.relative_to(root)
old_bytes = conf.read_bytes()
conf.write_bytes(old_bytes + b"bad_test_directive;\n")
(root / "_data_location.json").write_text(json.dumps({"path": str(dest)}))
base_move = ("website", "rewrite-paths", "--previous-root", str(root))
move = (*base_move, "--expected-root", str(dest))
run(*move, fail=True)
assert old_config.read_bytes() == old_bytes
assert json.loads((dest / "certs/local/record.json").read_text())["certDir"] == str(leaf)
conf.write_bytes(old_bytes + b"# custom-line\n")
run(*base_move, fail=True)
run(*base_move, "--expected-root", "/tmp/elsewhere", fail=True)
assert json.loads((dest / "certs/local/record.json").read_text())["certDir"] == str(leaf)
result = run(*move)
assert result["migratedFrom"] == str(root) and result["migratedTo"] == str(dest)
assert "# custom-line" in conf.read_text()
for name in ("acme", "certs", "nginx", "websites"):
    (root / name).rename(root / ("old-" + name))
assert run("website", "list")["websites"][0]["configPath"] == str(conf)
assert json.loads((dest / "certs/local/record.json").read_text())["certDir"] == str(dest / "certs/local")
run("nginx", "start", init=True)
request("/index.html", 200, b"test")
ctx = ssl.create_default_context(cafile="/tmp/test-ca.pem")
client = http.client.HTTPSConnection("test.example.org", 18443, timeout=5, context=ctx)
client.request("GET", "/index.html")
response = client.getresponse()
assert response.status == 200 and response.read() == b"test"
client.close()
run("nginx", "stop", init=True)
run("nginx", "uninstall")
assert not run("nginx", "status")["installed"]
print(f"OK: {count} helper invocations + HTTP, CSR and rollback checks")
