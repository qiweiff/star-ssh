"""Test cluster pairing and certificate replication using isolated OpenSSH nodes.

Requires a local Docker image with sshd, ssh-keygen, OpenSSL 3 and sh.
python helper/tests/cluster_pair.py <linux-helper> [--legacy <prior-linux-helper>] [--acme]
The optional legacy binary is used on each side in turn to test rolling updates.
--acme adds a local certificate authority (requires Python 3 on the image) that
reuses an existing domain authorization, with no public DNS or CA requests.
No external network access, host SSH configuration or forwarded ports are used.
"""
import argparse
import base64
import json
from pathlib import Path
import subprocess
import time
import uuid

ROOT = "/var/lib/star-ssh"
HELPER = ROOT + "/star-ssh-helper"

BOOT = r"""
set -eu
test ! -e /var/lib/star-ssh
mkdir -p /run/sshd /etc/cron.d
install -d -m 700 /var/lib/star-ssh
install -m 755 /fixture/helper /var/lib/star-ssh/star-ssh-helper
ssh-keygen -q -t ed25519 -N '' -f /tmp/host
install -m 644 /tmp/host.pub /etc/ssh/ssh_host_ed25519_key.pub
openssl genpkey -algorithm ED25519 -out /tmp/test-actor.pem
exec /usr/sbin/sshd -D -e -h /tmp/host -o UsePAM=yes -o PermitRootLogin=prohibit-password -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no
"""


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def docker(*argv, data=b"", fail=False):
    proc = subprocess.run(["docker", *argv], input=data, capture_output=True, timeout=90)
    check(bool(proc.returncode) == fail, f"unexpected Docker result {argv[:3]}: {proc.stderr[-300:].decode(errors='replace')}")
    return proc.stdout


def inside(node, *command, **kwargs):
    return docker("exec", "-i", node, *command, **kwargs)


def text(node, *command):
    return inside(node, *command).decode().strip()


def local_authority(node):
    fixture = Path(__file__).with_name("acme_local.py").resolve(strict=True)
    docker("cp", str(fixture), node + ":/tmp/acme_local.py")
    docker("exec", "-d", "-w", "/tmp", node, "python3", "-c", """
from acme_local import authority
import signal
from pathlib import Path
with authority(preapproved=True) as (_, _, state):
    Path("/tmp/listening").touch()
    signal.pause()
""")
    # The trust store belongs to this temporary Docker node only. SSH invokes
    # the helper inside it with a clean environment.
    inside(node, "sh", "-ec", """
        for i in 1 2 3 4 5; do
            test ! -f /tmp/listening || break
            sleep 1
        done
        test -f /tmp/listening
        cat /tmp/test-ca.pem >> /etc/ssl/certs/ca-certificates.crt
    """)


def exercise(primary, member, upgrade=None, acme=False):
    cid = uuid.uuid4().hex
    public = inside(primary, "openssl", "pkey", "-in", "/tmp/test-actor.pem", "-pubout", "-outform", "DER")[-32:]

    def call(server, action, rev=0, fail=False, **opts):
        request = {"id": cid, "action": action, "revision": rev, **opts}
        body = json.dumps({"time": int(time.time()), "request": request}).encode()
        sign = "cat > /tmp/test-body; openssl pkeyutl -sign -inkey /tmp/test-actor.pem -rawin -in /tmp/test-body"
        sig = inside(primary, "sh", "-ec", sign, data=b"StarSSH cluster v1\n" + body)
        msg = {k: base64.b64encode(v).decode() for k, v in {"actor": public, "body": body, "signature": sig}.items()}
        out = inside(server, HELPER, "cluster", data=json.dumps(msg).encode(), fail=fail)
        if not fail:
            return json.loads(out)

    def view(node):
        listed = call(node, "list")
        check("privateKey" not in json.dumps(listed), "private key leaked in listing")
        return listed["items"][0]

    user = {"name": "admin"}
    leader = call(primary, "create", name="pair", user=user, node={"host": primary, "name": "A", "port": 22})
    pending = dict(name="pair", leader=leader, user=user, node={"host": member, "name": "B", "port": 22})
    replica = call(member, "prepare", **pending)
    check(replica == call(member, "prepare", **pending), "pending retry changed identity")
    call(primary, "add", 1, node=replica)
    check(not view(member)["pending"], "peer pairing incomplete")
    call(member, "rename", 2, name="forwarded")
    check(view(primary)["config"]["name"] == "forwarded", "forwarded action failed")
    call(member, "rename", 2, name="stale", fail=True)

    # Local account only. Members can see approved names but no credentials.
    account = {"name": "private-profile", "provider": "alidns", "kind": "dns",
               "accessId": "test-access", "secret": "test-secret"}
    def profile(op, value, fail=False):
        data = inside(primary, HELPER, "site-certs", "cert", "accounts", "--action", op,
                      data=json.dumps(value).encode(), fail=fail)
        return None if fail else json.loads(data)

    profile_id = profile("save", account)[0]["id"]
    call(primary, "grantDNS", 3, domains=["*.example.test"], dnsAccount=profile_id)
    check(profile_id not in json.dumps(view(member)), "private profile exposed")
    profile("delete", {"id": profile_id}, fail=True)
    call(member, "issue", 4, fail=True, name="blocked", domains=["not-granted.example.test"],
         dnsAccount="approved", targets=[replica["id"]])
    call(primary, "grantDNS", 4)
    profile("delete", {"id": profile_id})

    directory = ROOT + "/certs/demo"
    inside(primary, "install", "-d", "-m", "700", directory)
    def issue(names):
        inside(primary, "openssl", "req", "-new", "-x509", "-keyout", directory + "/server.key",
               "-out", directory + "/server.crt", "-nodes", "-days", "60", "-newkey", "ec",
               "-pkeyopt", "ec_paramgen_curve:P-256", "-subj", "/CN=demo.test",
               "-addext", "subjectAltName=" + names)

    record = {"id": "demo", "name": "demo", "certType": "selfSigned", "hosts": ["demo.test"],
              "issuedAt": int(time.time()), "updatedAt": int(time.time()), "caCertPath": "",
              "certDir": directory, "keyPath": directory + "/server.key", "certPath": directory + "/server.crt"}
    def write_record(**changes):
        inside(primary, "sh", "-ec", 'umask 077; cat > "$1/record.json"', "sh", directory,
               data=json.dumps({**record, **changes}).encode())

    write_record()
    issue("DNS:demo.test,DNS:extra.test")
    call(primary, "share", 5, fail=True, name="demo", targets=[replica["id"]])
    issue("DNS:demo.test")
    write_record(issuedDigest="stale")
    call(primary, "share", 5, fail=True, name="demo", targets=[replica["id"]])
    write_record()
    call(primary, "share", 5, fail=True, name="demo", targets=[replica["id"], replica["id"]])
    check(call(primary, "catalog")["certificates"][0]["name"] == "demo", "certificate source absent")
    call(primary, "share", 5, name="demo", targets=[replica["id"]])
    status = view(primary)
    grant = status["config"]["certificates"][0]
    receipt = status["receipts"][replica["id"]]
    check(receipt.get("applied", {}).get(grant["id"]) == grant["digest"], "receipt mismatch")
    target = ROOT + "/certs/cluster-" + cid + "-" + grant["id"]
    key = target + "/server.key"
    check(text(member, "stat", "-c", "%a", key) == "600", "deployed key mode")
    inside(member, HELPER, "site-certs", "cert", "record-delete", "--name", target.split("/")[-1], fail=True)
    inside(primary, HELPER, "site-certs", "cert", "record-delete", "--name", "demo", fail=True)
    if upgrade:
        # Upgrade the old binary in place, keeping its state, user grants,
        # SSH authorization, certificate files and deployment receipts.
        node, binary = upgrade
        docker("cp", str(binary.resolve(strict=True)), node + ":/tmp/replacement")
        inside(node, "install", "-m", "755", "/tmp/replacement", HELPER)
        check(view(node)["config"] == status["config"], "config changed during rolling upgrade")
    before = view(primary)["events"]
    inside(member, HELPER, "cluster", "reconcile", cid)
    check(view(primary)["events"] == before, "idle member unexpectedly contacted leader")
    inside(member, "unlink", key)
    inside(member, HELPER, "cluster", "reconcile", cid)
    check(text(member, "sha256sum", key).split()[0] == text(primary, "sha256sum", record["keyPath"]).split()[0],
          "failed to repair local key")
    call(member, "sync", 6)
    call(primary, "unshare", 6, name="demo")
    rev = 7
    if acme:
        local_authority(primary)
        profile_id = profile("save", account)[0]["id"]
        domains = ["test.example.org"]
        call(primary, "grantDNS", rev, domains=domains, dnsAccount=profile_id)
        args = dict(name="delegated", domains=domains, dnsAccount="approved", targets=[replica["id"]])
        # The fixture drops the first finalization response. Reuse that order.
        call(member, "issue", rev + 1, fail=True, **args)
        call(member, "issue", rev + 1, **args)
        shared = view(member)["config"]["certificates"][0]
        check(shared["renewable"] and shared["hosts"] == domains, "invalid delegated certificate")
        call(member, "renew", rev + 2, name="delegated")
        renewed = view(primary)
        changed = renewed["config"]["certificates"][0]
        check(changed["digest"] != shared["digest"], "renewal did not change the certificate")
        applied = renewed["receipts"][replica["id"]]["applied"]
        check(applied[shared["id"]] == changed["digest"], "renewal not replicated")
        call(primary, "unshare", rev + 3, name="delegated")
        call(primary, "grantDNS", rev + 4)
        rev += 5
    call(primary, "remove", rev, target=replica["id"])
    check(call(member, "list")["items"] == [], "replica not disconnected")
    call(primary, "disconnect", rev + 1)
    for node in (primary, member):
        check("starssh-cluster-" not in text(node, "cat", "/root/.ssh/authorized_keys"), "stale authorization")


def pair(image, a, b, new_binary=None, acme=False):
    network = "starssh-qa-" + uuid.uuid4().hex[:12]
    docker("network", "create", "--internal", network)
    started = []
    try:
        for suffix, binary in [("a", a), ("b", b)]:
            name = network + "-" + suffix
            mount = f"type=bind,source={binary.resolve(strict=True)},target=/fixture/helper,readonly"
            resolve = ["--add-host", "acme-v02.api.letsencrypt.org:127.0.0.1"] if acme else []
            handle = docker("run", "--name", name, "--network", network, *resolve, "--pull", "never", "-d", "--mount", mount,
                            "--entrypoint", "/bin/sh", image, "-c", BOOT)
            started.append(handle.decode().strip())
        for node in started:
            inside(node, "sh", "-ec", """
                for attempt in 1 2 3 4 5; do
                    if ssh-keyscan -T 3 -t ed25519 127.0.0.1 2>/dev/null | grep -q ssh-ed25519; then exit 0; fi
                    sleep 1
                done
                exit 1
            """)
        upgrade = None if not new_binary else (started[0 if a != new_binary else 1], new_binary)
        exercise(network + "-a", network + "-b", upgrade, acme)
        print("PASS", a.name, "->", b.name, "+ delegated issuance and renewal" if acme else "", flush=True)
    finally:
        for handle in started:
            docker("rm", "-f", handle)
        docker("network", "rm", network)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("helper", type=Path)
    parser.add_argument("--legacy", type=Path)
    parser.add_argument("--acme", action="store_true")
    parser.add_argument("--image", default="star-ssh-ubuntu22-build:local")
    args = parser.parse_args()
    pair(args.image, args.helper, args.helper, acme=args.acme)
    if args.legacy:
        pair(args.image, args.legacy, args.helper, args.helper)
        pair(args.image, args.helper, args.legacy, args.helper)
