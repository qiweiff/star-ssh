# Invoked by sh with two base64 lines on stdin. Keep the compared bytes intact,
# including trailing newlines, and stage replacements before taking the lock.
set -eu
export LC_ALL=C
umask 077
kind=$1
target=$2
work=$(mktemp -d)
staged=
lockdir=
cleanup() {
  rm -f "$work/expected" "$work/new" "$work/current" "$work/error"
  rmdir "$work"
  if [ -n "$staged" ]; then rm -f "$staged"; fi
  if [ -n "$lockdir" ]; then rmdir "$lockdir"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
IFS= read -r before
IFS= read -r after
printf '%s' "$before" | base64 -d > "$work/expected"
printf '%s' "$after" | base64 -d > "$work/new"

# A stable directory inode works across users and atomic file replacements.
if command -v flock >/dev/null 2>&1; then
  exec 9</etc
  flock -x -w 10 9
else
  if ! mkdir /tmp/.star-ssh-config-write.lock 2>/dev/null; then
    echo '另一项远端配置写入正在进行，请稍后重试' >&2
    exit 1
  fi
  lockdir=/tmp/.star-ssh-config-write.lock
fi

if [ "$kind" = crontab ]; then
  if [ -z "$target" ] || [ "$(id -un)" = "$target" ]; then
    set --
  elif [ "$(id -u)" = 0 ]; then
    set -- -u "$target"
  else
    echo '只能修改当前用户的 crontab' >&2
    exit 1
  fi
  if ! crontab "$@" -l > "$work/current" 2> "$work/error"; then
    case $(cat "$work/error") in
      *"no crontab for "*|*"No such file or directory"*) : > "$work/current" ;;
      *) cat "$work/error" >&2; exit 1 ;;
    esac
  fi
  cmp -s "$work/new" "$work/current" && exit 0
  cmp -s "$work/expected" "$work/current" || exit 73
  if [ -s "$work/new" ]; then crontab "$@" - < "$work/new"; else crontab "$@" -r; fi
else
  [ -f "$target" ] || exit 73
  if [ -L "$target" ]; then target=$(realpath "$target"); fi
  cmp -s "$work/new" "$target" && exit 0
  cmp -s "$work/expected" "$target" || exit 73
  staged=$(mktemp "${target%/*}/.star-ssh-save.XXXXXX")
  cp -p "$target" "$staged"
  cat "$work/new" > "$staged"
  cmp -s "$work/expected" "$target" || exit 73
  mv -f "$staged" "$target"
  staged=
fi
