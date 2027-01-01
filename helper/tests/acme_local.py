"""Offline custom ACME directory. Bind loopback only inside disposable containers."""
from base64 import urlsafe_b64decode
from contextlib import contextmanager
import http.server
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import threading
from urllib.request import urlopen


def decode(value):
    return urlsafe_b64decode(value + "=" * (-len(value) % 4))


def openssl(*args, data=None):
    return subprocess.run(["openssl", *args], input=data, capture_output=True, check=True).stdout


def test_acme(run):
    # Test account CRUD without using any third-party credentials or endpoints.
    for provider in ("cloudflare", "alidns", "esa", "tencentcloud", "huaweicloud"):
        account = dict(kind="dns", name=provider, provider=provider, zone="example.org",
                       accessId="local-test", secret="test-credential-123")
        records = run("cert", "accounts", "--action", "save", data=account)
        assert "test-credential-123" not in str(records)
        run("cert", "accounts", "--action", "delete", data={"id": records[0]["id"]})
    with authority() as (base, domain, state):
        ac = dict(kind="acme", name="test", email="me@example.org", provider="custom",
                  directoryUrl=base+"/directory")
        records = run("cert", "accounts", "--action", "save", data=ac)
        req = dict(name="local", domains=[domain], ca="custom", httpPort=80,
                   renewBeforeDays=30, autoRenewEnabled=False,
                   settings=dict(method="http", keyType="EC256", acmeAccountId=records[0]["id"]))
        run("cert", "issue-managed", data=req, fail=True)
        assert state["order_disconnect"] is False
        assert state["signatures"] == 1, str({k:v for k,v in state.items() if k != "cert"})
        assert run("cert", "issue-managed", data=req)["id"] == "local"
        assert state["orders"] == state["signatures"] == 1
        run("cert", "accounts", "--action", "delete", data={"id":records[0]["id"]}, fail=True)
        run("cert", "renew", "--name", "local", "--force")
        assert state["orders"] == state["signatures"] == 2
        run("cert", "renew-due", "--scheduled")
        assert state["orders"] == 2


@contextmanager
def authority(preapproved=False):
    # Cluster issuance has a fixed provider. In its isolated test network only,
    # Docker resolves this name to loopback and the local CA reuses a valid auth.
    host = "acme-v02.api.letsencrypt.org"
    alt_name = "DNS:" + host if preapproved else "IP:127.0.0.1"
    cert = "/tmp/test-ca.pem"
    key = "/tmp/test-ca.key"
    openssl("req", "-newkey", "rsa:2048", "-x509", "-nodes", "-days", "1",
            "-subj", "/CN=localhost", "-addext", "subjectAltName=" + alt_name,
            "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign,digitalSignature",
            "-out", cert, "-keyout", key)
    os.environ["SSL_CERT_FILE"] = cert
    domain = "test.example.org"
    state = {"orders": 0, "signatures": 0, "nonce_failure": True,
             "response_lost": True, "challenge": False, "order_disconnect": not preapproved}

    class Authority(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, body, status=200, location=None):
            self.send_response(status)
            self.send_header("Replay-Nonce", secrets.token_hex(16))
            if location:
                self.send_header("Location", base + location)
            if isinstance(body, bytes):
                self.send_header("Content-Type", "application/pem-certificate-chain")
            else:
                self.send_header("Content-Type", "application/json")
                body = json.dumps(body).encode()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_HEAD(self):
            self.reply(b"")

        def do_GET(self):
            assert self.path == "/directory"
            self.reply({"newNonce": base+"/nonce", "newAccount": base+"/accounts",
                        "newOrder": base+"/orders", "revokeCert": base+"/revoke"})

        def do_POST(self):
            req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            header = json.loads(decode(req["protected"]))
            assert header["url"] == base + self.path and header["nonce"]
            assert len(decode(req["signature"])) == 64
            data = json.loads(decode(req["payload"]) or b"{}")
            if state["nonce_failure"]:
                state["nonce_failure"] = False
                return self.reply({"type": "urn:ietf:params:acme:error:badNonce"}, 400)
            if self.path in ("/accounts", "/account"):
                return self.reply({"status": "valid"}, 201, "/account")
            if self.path in ("/orders", "/order"):
                if self.path == "/orders":
                    if state["order_disconnect"]:
                        state["order_disconnect"] = False
                        self.close_connection = True
                        return
                    assert data["identifiers"][0]["value"] == domain
                    state["orders"] += 1
                    state.update(status="ready" if preapproved else "pending", challenge=preapproved)
                return self.reply({"status": state["status"], "authorizations": [base+"/auth"],
                                   "identifiers": [{"type":"dns","value":domain}],
                                   "finalize": base+"/final", "certificate": base+"/cert"},
                                  201 if self.path == "/orders" else 200, "/order")
            if self.path == "/auth":
                return self.reply({"status": "valid" if state["challenge"] else "pending",
                                   "identifier": {"type": "dns", "value": domain},
                                   "challenges": [{"type":"http-01", "url":base+"/proof",
                                                   "status":"pending", "token":"local_test_01"}]})
            if self.path == "/proof":
                with urlopen("http://" + domain + "/.well-known/acme-challenge/local_test_01", timeout=3) as f:
                    assert f.read().startswith(b"local_test_01.")
                state.update(status="ready", challenge=True)
                return self.reply({"status":"valid","url":base+"/proof","type":"http-01","token":"local_test_01"})
            if self.path == "/final":
                assert state["status"] == "ready"
                state["signatures"] += 1
                Path("/tmp/ext").write_text("subjectAltName=DNS:" + domain)
                state["cert"] = openssl("x509", "-req", "-inform", "DER", "-CA", cert,
                                        "-CAkey", key, "-CAcreateserial", "-days", "1",
                                        "-extfile", "/tmp/ext", data=decode(data["csr"]))
                state["status"] = "valid"
                if state["response_lost"]:
                    state["response_lost"] = False
                    return self.reply({"detail": "lost finalization response"}, 400)
                return self.reply({"status":"valid", "certificate":base+"/cert"})
            if self.path == "/cert":
                return self.reply(state["cert"])
            raise AssertionError(self.path)

    with http.server.ThreadingHTTPServer(("127.0.0.1", 443 if preapproved else 0), Authority) as server:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        base = "https://" + host if preapproved else f"https://127.0.0.1:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield base, domain, state
        finally:
            server.shutdown()
