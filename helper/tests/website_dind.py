"""Docker website, bridge discovery and live Nginx routing. Disposable DinD only.

Inside an otherwise empty Alpine DinD, with the same Redis Alpine image as
docker_dind.py loaded, run
STARSSH_DISPOSABLE_DIND=1 python3 website_dind.py /helper /nginx
The test owns the container's OpenRC fixture and /var/lib/star-ssh.
"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from docker_dind import check, docker, run

helper, nginx = sys.argv[1:]
image = "redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe"
root = Path("/var/lib/star-ssh")
name = "starssh-http-test"
network = "starssh-http-net"
site = ("website", "create", "--name", "test", "--type", "proxy",
        "--backend-protocol", "http", "--backend-mode", "docker", "--target", name + ":8123",
        "--docker-network", network, "--domains", "app.example.org", "--http-enabled",
        "--http-port", "18188", "--nginx-options", "{}")


def api(*args):
    data = run(helper, "site-certs", *args)
    return json.loads(data) if data else None


def serve(message):
    script = r"""
        while true; do
            printf 'HTTP/1.1 200 OK\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s' \
                "$1" "$2" | nc -l -p 8123 || :
        done
    """
    docker("run", "--pull", "never", "-d", "--name", name, "--network", network,
           "--entrypoint", "sh", image, "-c", script, "serve", str(len(message)), message)
    for _ in range(10):
        ports = api("website", "docker-ports", "--container", name, "--docker-network", network)
        if {"port": 8123, "listening": True} in ports:
            break
        time.sleep(.2)
    else:
        raise AssertionError((ports, docker("logs", name)[-200:]))
    result = api("website", "probe", "--docker", "--target", name + ":8123", "--docker-network", network)
    check(result["reachable"], "Docker probe failed")
    return result["address"]


def wait_for(body):
    for _ in range(60):
        c = http.client.HTTPConnection("127.0.0.1", 18188, timeout=2)
        try:
            c.request("GET", "/", headers={"Host": "app.example.org"})
            res = c.getresponse()
            if (body is None and res.status == 502) or (res.status == 200 and res.read() == body):
                return
        except (OSError, http.client.HTTPException):
            pass
        finally:
            c.close()
        time.sleep(.25)
    raise AssertionError(("unexpected proxy response", body))


def exercise():
    # The daemon and Nginx are real. Run the watcher ourselves, with inert
    # OpenRC commands to avoid installing any services on the host.
    for folder in ["/run/openrc", "/etc/init.d", "/etc/runlevels/default", "/tmp/rc"]:
        Path(folder).mkdir(exist_ok=True, parents=True)
    Path("/run/openrc/softlevel").write_text("default\n")
    for tool in ["rc-update", "rc-service"]:
        path = Path("/tmp/rc", tool)
        path.write_text("#!/bin/sh\nexit 0\n")
        path.chmod(0o755)
    os.environ["PATH"] = "/tmp/rc:" + os.environ["PATH"]
    os.environ["RC_SVCNAME"] = "star-ssh-nginx"
    upload = root / "site-certs" / ("nginx-install-" + "2"*32)
    upload.parent.mkdir(exist_ok=True, parents=True)
    shutil.copy(nginx, upload)
    version = re.search(r"nginx/(\S+)", subprocess.check_output(
        [nginx, "-v"], text=True, stderr=subprocess.STDOUT))[1]
    api("nginx", "install", "--source", "bundled", "--nginx-bin", str(upload),
        "--version", version, "--sha256", hashlib.sha256(upload.read_bytes()).hexdigest())
    api("nginx", "start")
    docker("network", "create", network)
    reserved = name + "-reserved"
    try:
        address = serve("first")
        api(*site)
        wait_for(b"first")
        with subprocess.Popen([helper, "site-certs", "website", "watch-docker"]) as watcher:
            try:
                docker("rm", "-fv", name)
                wait_for(None)
                docker("run", "--pull", "never", "-d", "--name", reserved, "--network", network,
                       "--entrypoint", "sleep", image, "180")
                check(address != serve("second"), "container IP did not change")
                wait_for(b"second")
                check(watcher.poll() is None, "watcher stopped")
                api("website", "delete", "--name", "test")
            finally:
                if watcher.poll() is None:
                    watcher.terminate()
    finally:
        for container in [name, reserved]:
            subprocess.run(["docker", "rm", "-fv", container], capture_output=True, timeout=30)
        docker("network", "rm", network)
        api("nginx", "stop")
    print("Real Docker bridge discovery, Nginx proxy, disconnect and IP replacement passed.")


check(os.environ.get("STARSSH_DISPOSABLE_DIND") == "1" and os.geteuid() == 0, "requires disposable DinD")
check(Path("/.dockerenv").exists() and Path("/proc/1/comm").read_text().strip() == "dockerd",
      "requires dockerd as PID 1")
check(not os.environ.get("DOCKER_HOST") and not os.environ.get("DOCKER_CONTEXT"), "unexpected context")
check(docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}") == "unix:///var/run/docker.sock",
      "requires default socket")
check(not docker("ps", "-aq") and not docker("volume", "ls", "-q"), "requires empty daemon")
check(not (root / "_data_location.json").exists() and not (root / "nginx").exists()
      and not Path("/run/openrc/softlevel").exists(), "requires fresh DinD")
exercise()
