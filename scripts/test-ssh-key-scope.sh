#!/usr/bin/env bash
# Run with OpenSSH server installed. No service, network or host configuration needed.
set -euo pipefail
cd "$(dirname "$0")/../src-tauri/src/ssh_management"
dir=$(mktemp -d /tmp/starssh-keys.XXXXXXXX)
trap 'rm -rf -- "$dir"' EXIT
ssh-keygen -q -t ed25519 -N '' -f "$dir/host"
config=$dir/sshd_config
backup=$dir/before
staged=$dir/staged
user=demo
spec="user=$user,addr=192.0.2.5,host=192.0.2.5,laddr=10.0.0.1,lport=22"

# Redirect managed Includes to the fixture directory and check staging only.
source <(sed -e "s|/etc/ssh/|$dir/|g" -e "s/0:600:1/$EUID:600:1/g" public_key_policy.sh)
is_managed() { return 1; }
fail() { echo "$*" >&2; exit 1; }
sshd() { /usr/sbin/sshd -f "$config" "$@"; }
prepare() {
  cp "$config" "$backup"
  new_override=
  stage_public_key_enable "$scope_revision" "$1"
  mv "$staged" "$config"
  read_key_scope
}
expect() {
  sshd -T -C "user=$1,addr=$2,host=$2,laddr=10.0.0.1,lport=22" | grep -x "pubkeyauthentication $3" >/dev/null
}

printf 'HostKey %s/host\nInclude %s/extra\n' "$dir" "$dir" > "$config"
echo 'PubkeyAuthentication yes' > "$dir/extra"
read_key_scope
prepare '192.0.2.5'
expect demo 192.0.2.6 no
expect other 192.0.2.6 yes
prepare account
expect demo 192.0.2.6 yes

printf 'PubkeyAuthentication no\nMatch User demo Address 203.0.113.0/24\n    PubkeyAuthentication no\n' > "$dir/extra"
if (prepare '192.0.2.5'); then fail 'Accepted a stale policy'; fi
read_key_scope
prepare account
expect demo 198.51.100.1 yes
expect demo 203.0.113.5 no
expect other 192.0.2.5 no
prepare '192.0.2.0/24,2001:db8::/32,203.0.113.0/24'
expect demo 192.0.2.6 yes
expect demo 2001:db8::1 yes
expect demo 198.51.100.1 no
expect demo 203.0.113.5 no
if (prepare '198.51.100.1'); then fail 'Allowed the current source to be locked out'; fi
prepare account
expect demo 198.51.100.1 yes

old=$(mktemp "$dir/.star-ssh-publickey-match.XXXXXXXX")
printf 'Match User demo Address 192.0.2.5 LocalAddress 10.0.0.1\n    PubkeyAuthentication yes\n' > "$old"
printf 'Include %s\nHostKey %s/host\nPubkeyAuthentication no\n' "$old" "$dir" > "$config"
read_key_scope
[[ "$scope_kind" == legacy && "$scope_addresses" == 192.0.2.5 ]]
prepare account
expect demo 198.51.100.1 yes
expect other 192.0.2.5 no
echo 'SSH public key scope checks passed'
