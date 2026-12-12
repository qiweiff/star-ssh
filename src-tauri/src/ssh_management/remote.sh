set -eu
export LC_ALL=C
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

connection_spec() {
  local user=$1
  set -- $2
  [ "$#" -eq 4 ] || return 1
  printf 'user=%s,host=%s,addr=%s,laddr=%s,lport=%s\n' "$user" "$1" "$1" "$3" "$4"
}

effective_config() {
  local spec
  spec=$(connection_spec "$(id -un)" "${SSH_CONNECTION:-}") || return 1
  if [ "$(id -u)" = 0 ]; then
    sshd -T -C "$spec"
  else
    sudo -n sshd -T -C "$spec" 2>/dev/null || sshd -G -C "$spec"
  fi
}
