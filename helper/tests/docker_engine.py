"""Exercise Docker Engine setup in an ephemeral, offline Linux container.

python helper/tests/docker_engine.py <linux-helper> [ubuntu-or-debian-image]

The repository index is fetched over local TLS. APT, Docker and systemd are
fixture programs. This never installs packages or opens the host's socket.
"""
from pathlib import Path
import subprocess
import sys


TEST = r"""
set -eu
test ! -S /var/run/docker.sock
test ! -e /etc/docker/daemon.json
test ! -e /run/star-ssh-docker.lock
test ! -e /fixture
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy DOCKER_HOST DOCKER_CONTEXT
install -d /fixture /fixture/bin /etc/apt/sources.list.d /etc/docker
install -m 755 /candidate /fixture/helper
cd /fixture
. /etc/os-release
export ID VERSION_CODENAME
export ARCH=$(dpkg --print-architecture)
export PATH=/fixture/bin:/usr/bin:/bin
export HOME=/fixture
! command -v docker
! command -v dockerd

cat > bin/systemctl <<'EOF'
#!/bin/sh
echo "$*" >> /fixture/calls
case "$*" in
    "show --property=SystemState --value") echo running ;;
    "show docker.service"*) echo LoadState=loaded; if test -f stopped; then echo ActiveState=inactive; else echo ActiveState=active; fi ;;
    "start docker.service") touch active; if test -f stopped; then mv stopped started; fi ;;
    "enable docker.service docker.socket") touch boot ;;
    *) exit 1 ;;
esac
EOF
cat > bin/dpkg-query <<'EOF'
#!/bin/sh
if test -e conflict; then echo 'docker.io installed'
elif test -e bin/docker; then echo installed
else echo 'runc config-files'
fi
EOF
cat > bin/apt-cache <<'EOF'
#!/bin/sh
test "$1" = madison || exit 1
shift
for package in "$@"; do
    echo "$package | 5:29.10.1-1~$ID | https://download.docker.com/linux/$ID $VERSION_CODENAME/stable $ARCH Packages"
done
EOF
cat > bin/apt-get <<'EOF'
#!/bin/sh
set -eu
echo "$*" >> /fixture/calls
case "$*" in
    *" update") exit 0 ;;
    --download-only*) echo 'Get:1 test docker-ce 29.10.1'
        if test -e fail; then echo 'https://secret.test:8443/download' >&2; exit 1; fi ;;
    *" install "*)
        echo 'Unpacking docker-ce (29.10.1)'
        echo 'Setting up docker-ce (29.10.1)'
        if test -e bin/docker; then
            case "$*" in *docker-ce=*) exit 2;; esac
        else
            install -m 755 /fixture/client /fixture/bin/docker
        fi
        touch compose ;;
    *) exit 3 ;;
esac
EOF
cat > client <<'EOF'
#!/bin/sh
case "$1" in
    context) echo unix:///var/run/docker.sock ;;
    version) echo 29.10.1 ;;
    compose) test -f compose || exit 1; echo v5.8.1 ;;
    buildx) echo v1.1.0 ;;
    *) exit 1 ;;
esac
EOF
chmod 755 bin/*
for name in systemctl dpkg-query apt-cache apt-get; do test "$(command -v "$name")" = "/fixture/bin/$name"; done

# The test CA is only trusted inside this isolated process environment.
export SSL_CERT_FILE=/fixture/ca.pem
openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
    -subj /CN=download.docker.com -addext subjectAltName=DNS:download.docker.com \
    -days 1 -keyout key.pem -out ca.pem 2>/dev/null
repo=linux/$ID
dist=$repo/dists/$VERSION_CODENAME
index=$dist/stable/binary-$ARCH
mkdir -p "$index"
echo fixture > "$dist/InRelease"
echo mismatched-key > "$repo/gpg"
for version in 29.9.0 29.10.1 29.9.0; do
    printf 'Package: docker-ce\nVersion: 5:%s-1~test\n\n' "$version"
done | gzip > "$index/Packages.gz"
openssl s_server -quiet -WWW -accept 127.0.0.1:443 -cert ca.pem -key key.pem </dev/null >repo.log 2>&1 &
sleep 1
./helper docker engine-versions > versions
grep -q '29.10.1.*29.9.0' versions

status() {
    ./helper docker engine-status | grep -q "$1"
}
reject() {
    if echo "$1" | ./helper docker engine-apply > error 2>&1; then exit 3; fi
    grep -q "$2" error || { cat error; exit 4; }
}
status install
touch conflict
status blocked
mv conflict cleared
req='{"action":"install","version":"29.10.1","boot":true,"dataRoot":"/srv/test","mirrors":["https://cache.test"]}'
reject "$req" '签名公钥'
test ! -e /etc/apt/keyrings/starssh-docker.asc
echo "deb https://download.docker.com/linux/$ID $VERSION_CODENAME stable" > /etc/apt/sources.list.d/test.list
echo '{"old":"value"}' > /etc/docker/daemon.json
reject "$req" 'daemon.json'
grep -q old /etc/docker/daemon.json
mv /etc/docker/daemon.json prior
touch fail
reject "$req" apt-get
! grep -q secret.test error
test ! -e /etc/docker/daemon.json
mv fail cleared
rmdir /etc/docker
echo "$req" | (umask 000; ./helper docker engine-apply) > result 2> progress || { cat result progress; exit 5; }
test "$(stat -c %a /etc/docker)" = 755
grep -q 29.10.1 result
grep -q 'starssh-progress:.*100' progress
grep -q 'docker-ce=5:29.10.1' calls
grep -q 'cache.test' /etc/docker/daemon.json
grep -q '/srv/test' /etc/docker/daemon.json
test -e boot
test -e active
mv compose missing
status compose
echo '{"action":"compose"}' | ./helper docker engine-apply > /dev/null
test -e compose
touch stopped
status start
echo '{"action":"start"}' | ./helper docker engine-apply > /dev/null
test -e started
status running
echo 'PASS engine-versions, engine-status, engine-apply install/start/compose, conflicts, signature, downloads, config preservation'
"""


if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve(strict=True)
    image = sys.argv[2] if len(sys.argv) > 2 else "star-ssh-ubuntu22-build:local"
    command = ["docker", "run", "--rm", "--pull", "never", "-i", "--network", "none",
               "--add-host", "download.docker.com:127.0.0.1", "--mount",
               f"type=bind,source={binary},target=/candidate,readonly", "--entrypoint", "sh", image, "-s"]
    subprocess.run(command, input=TEST.encode(), check=True, timeout=100)
