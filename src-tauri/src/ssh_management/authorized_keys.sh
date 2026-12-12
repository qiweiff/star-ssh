uid=$(id -u)
home=$(getent passwd "$uid" | cut -d: -f6)
[ -n "$home" ] && [ -d "$home" ] || fail '无法定位远端账号的主目录'
home=$(realpath -- "$home")
config=$(effective_config 2>/dev/null) || config=
paths=$(printf '%s\n' "$config" | sed -n 's/^authorizedkeysfile //p')
mode=configured
if [ -z "$paths" ]; then
  mode=default
  paths='.ssh/authorized_keys .ssh/authorized_keys2'
fi

key_paths=()
read -r -a candidates <<< "$paths"
for path in "${candidates[@]}"; do
  [ "$path" != none ] || continue
  path=${path//%%/$'\001'}
  path=${path//%h/$home}
  path=${path//%u/$(id -un)}
  path=${path//%U/$(id -u)}
  [[ "$path" != *%* ]] || fail 'SSH 公钥路径包含不支持的变量'
  path=${path//$'\001'/%}
  [[ "$path" = /* ]] || path=$home/$path
  # Only manage regular files under the current account's home directory.
  canonical=$(realpath -m -- "$path")
  [[ "$canonical" = "$home/"* && "$canonical" = "$path" ]] || continue
  [[ "$path" != *$'\t'* && "$path" != *$'\n'* ]] || continue
  key_paths+=("$path")
done

check_file() {
  local file=$1
  if [ -e "$file" ] || [ -L "$file" ]; then
    [ ! -L "$file" ] && [ -f "$file" ] && [ -r "$file" ] || return 1
    [ "$(stat -c '%s' -- "$file")" -le 262144 ] || return 1
  fi
}

key_permissions() {
  local file=$1 path=$1 owner mode repair_path=
  if ! grep -qx 'strictmodes no' <<< "$config"; then
    # OpenSSH also checks each parent directory up to the account's home.
    while :; do
      if [ -e "$path" ]; then
        read -r owner mode <<< "$(stat -c '%u %a' -- "$path")"
        if [ "$owner" != "$uid" ] && [ "$owner" != 0 ]; then
          printf 'blocked\t%s\n' "$path"
          return
        fi
        if (( (8#$mode & 022) != 0 )); then
          if [ "$owner" != "$uid" ] || { [ "$path" != "$file" ] && [ "$path" != "$home/.ssh" ]; }; then
            printf 'blocked\t%s\n' "$path"
            return
          fi
          repair_path=$path
        fi
      fi
      [ "$path" != "$home" ] || break
      path=${path%/*}
      [ -n "$path" ] || path=/
    done
  fi
  if [ -n "$repair_path" ]; then
    printf 'repairable\t%s\n' "$repair_path"
  else
    printf 'ok\t\n'
  fi
}

if [ "$1" = list ]; then
  printf '%s\n' "$mode"
  for file in "${key_paths[@]}"; do
    if ! check_file "$file"; then
      printf '%s\tok\t\t!\n' "$file"
      continue
    fi
    printf '%s\t%s\t' "$file" "$(key_permissions "$file")"
    if [ -f "$file" ]; then
      base64 -w0 -- "$file"
    fi
    printf '\n'
  done
  exit 0
fi

file=$2
expected=$3
replacement=$4
found=0
for path in "${key_paths[@]}"; do
  if [ "$file" = "$path" ]; then
    found=1
    break
  fi
done
[ "$found" = 1 ] || fail 'SSH 公钥文件路径已变化，请刷新后重试'
check_file "$file" || fail '无法编辑该 SSH 公钥文件'
dir=${file%/*}
umask 077
mkdir -p -- "$dir"
[ "$(realpath -m -- "$file")" = "$file" ] || fail 'SSH 公钥文件路径已变化'
exec 9< "$dir"
flock -x 9
check_file "$file" || fail '无法编辑该 SSH 公钥文件'
if [ -f "$file" ]; then
  [ -O "$file" ] || fail '当前账号不是该文件的所有者'
  actual=$(sha256sum < "$file")
else
  actual=$(printf '' | sha256sum)
fi
[ "${actual%% *}" = "$expected" ] || fail '公钥文件已被修改，请刷新后重试'

temp=$(mktemp "$dir/.star-ssh-authorized-keys.XXXXXX")
trap 'rm -f -- "$temp"' EXIT
if [ -f "$file" ]; then
  cp --attributes-only --preserve=all -- "$file" "$temp"
  chmod 600 -- "$temp"
fi
base64 -d > "$temp"
[ "$(stat -c '%s' -- "$temp")" -le 262144 ] || fail 'SSH 公钥文件超出大小限制'
actual=$(sha256sum < "$temp")
[ "${actual%% *}" = "$replacement" ] || fail '接收到的 SSH 公钥文件内容不完整'
if [ "$1" = install ] || [ "$1" = repair ]; then
  permissions=$(key_permissions "$file")
  case "$permissions" in
    blocked$'\t'*)
      # Some OpenSSH builds accept group write access for a private group.
      [ "$1" != repair ] || fail "SSH 公钥路径的所有者或权限需要调整：${permissions#*$'\t'}"
      ;;
    repairable$'\t'"$home/.ssh")
      # Apply chmod to the opened directory so a renamed path cannot redirect it.
      exec 8< "$home/.ssh"
      fd=/proc/$$/fd/8
      [ "$(readlink -- "$fd")" = "$home/.ssh" ] && [ -d "$fd" ] && [ -O "$fd" ] ||
        fail 'SSH 公钥目录已变化，请刷新后重试'
      chmod go-w -- "$fd"
      ;;
  esac
fi
mv -fT -- "$temp" "$file"
