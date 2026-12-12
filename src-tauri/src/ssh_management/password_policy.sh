mode=$1
user=$2
spec=$(connection_spec "$user" "$3") || fail '无法识别当前 SSH 连接'
config=/etc/ssh/sshd_config
begin='# BEGIN StarSSH password policy'
end='# END StarSSH password policy'

active_service() {
  local unit start pid
  for unit in ssh.service sshd.service; do
    systemctl is-active --quiet "$unit" || continue
    [ "$(systemctl show --property=CanReload --value "$unit")" = yes ] || continue
    start=$(systemctl show --property=ExecStart --value "$unit")
    start=${start#*argv\[\]=}
    start=${start%% ;*}
    case "$start" in
      '/usr/sbin/sshd -D'|'/usr/sbin/sshd -D $SSHD_OPTS'|'/usr/sbin/sshd -D $OPTIONS') ;;
      *) continue ;;
    esac
    pid=$(systemctl show --property=MainPID --value "$unit")
    [ "$pid" -gt 0 ] && [ -r "/proc/$pid/environ" ] || continue
    if tr '\0' '\n' < "/proc/$pid/environ" | grep -Eq '^(SSHD_OPTS|OPTIONS)=.+'; then
      continue
    fi
    printf '%s\n' "$unit"
    return 0
  done
  return 1
}

is_managed() {
  [ "$(head -n 1 "$config")" = "$begin" ]
}

if [ "$mode" = scan ]; then
  scan_login_rules "$config" "$spec" "$config" 0
  exit 0
fi

if [ "$mode" = status ]; then
  expanded=$(sshd -T -C "$spec")
  printf '%s\n' "$expanded" | awk '/^(passwordauthentication|kbdinteractiveauthentication|pubkeyauthentication) /'
  if active_service >/dev/null 2>&1 && [ -f "$config" ] && [ ! -L "$config" ]; then
    printf 'editable yes\n'
  fi
  if is_managed 2>/dev/null; then
    printf 'managed yes\n'
  fi
  exit 0
fi

[ "$(id -u)" = 0 ] || fail '修改 SSH 登录策略需要 root 或免输密码的 sudo 权限'
[ -f "$config" ] && [ ! -L "$config" ] || fail '找不到可管理的 OpenSSH 主配置文件'
unit=$(active_service) || fail '当前 sshd 启动方式不支持自动重载'
exec 9< /etc/ssh
flock -n -x 9 || fail '已有 SSH 配置操作正在进行'

backup=$(mktemp /etc/ssh/.star-ssh-backup.XXXXXX)
staged=
applied=no
replacement=
new_override=
old_override=
rollback() {
  local result=$?
  trap - EXIT HUP INT TERM
  if [ "$applied" = yes ]; then
    local current
    current=$(sha256sum < "$config") || current=
    if [ "$current" != "$replacement" ]; then
      printf 'SSH 配置在操作期间被修改，原配置备份在 %s\n' "$backup" >&2
    elif mv -fT -- "$backup" "$config" && systemctl reload "$unit"; then
      applied=no
      printf '%s\n' '已恢复原 SSH 配置' >&2
    else
      printf '自动恢复失败，请检查 %s 和 %s\n' "$config" "$backup" >&2
    fi
  else
    rm -f -- "$backup"
  fi
  if [ -n "$staged" ]; then
    rm -f -- "$staged"
  fi
  if [ "$applied" = no ] && [ -n "$new_override" ]; then
    rm -f -- "$new_override"
  fi
  exit "$result"
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM
cp --preserve=all -- "$config" "$backup"
staged=$(mktemp /etc/ssh/.star-ssh-config.XXXXXX)
cp --preserve=all -- "$config" "$staged"

stage_disable() {
  added_lines=4
  {
    printf '%s\n' "$begin" 'PasswordAuthentication no' 'KbdInteractiveAuthentication no'
    if [ -n "$new_override" ]; then
      printf 'Include %s\n' "$new_override"
      added_lines=5
    fi
    printf '%s\n' "$end"
    cat -- "$backup"
  } > "$staged"
}

password_methods_disabled() {
  grep -qx 'passwordauthentication no' <<< "$1" &&
    grep -qx 'kbdinteractiveauthentication no' <<< "$1"
}

report_conflict() {
  printf '%s\n' 'SSH 配置规则仍允许该连接使用密码或键盘交互' >&2
  scan_login_rules "$staged" "$1" "$config" "$added_lines" 2>/dev/null |
    awk -F '\t' '$1 == "rule" && ($2 == "passwordauthentication" || $2 == "kbdinteractiveauthentication") && $4 == "yes" && $6 > 0 {
      printf "%s:%s  %s %s", $5, $6, $3, $4
      if ($8 != "") printf "  (Match %s)", $8
      printf "\n"
    }' >&2
}

stage_connection_override() {
  local source address _source_port _server_port
  read -r source _source_port address _server_port <<< "$1"
  [[ "$user" =~ ^[[:alnum:]_.@-]+$ &&
     "$source" =~ ^[[:xdigit:]:.]+$ &&
     "$address" =~ ^[[:xdigit:]:.]+$ ]] || fail '无法为当前连接生成精确的 SSH 登录规则'

  # A first matching Include can set the two authentication options while the
  # original configuration keeps its Match blocks and precedence.
  new_override=$(mktemp /etc/ssh/.star-ssh-password-match.XXXXXXXX)
  {
    printf 'Match User %s Address %s LocalAddress %s\n' "$user" "$source" "$address"
    printf '%s\n' '    PasswordAuthentication no' '    KbdInteractiveAuthentication no'
  } > "$new_override"
  override_checksum=$(sha256sum < "$new_override")
  stage_disable
}

read_password_block() {
  [ "$(sed -n '1p' "$backup")" = "$begin" ] &&
    [ "$(sed -n '2p' "$backup")" = 'PasswordAuthentication no' ] &&
    [ "$(sed -n '3p' "$backup")" = 'KbdInteractiveAuthentication no' ] ||
    fail 'StarSSH 配置块已变化，请检查 sshd_config'
  added_lines=4
  local fourth_line
  fourth_line=$(sed -n '4p' "$backup")
  if [[ "$fourth_line" =~ ^Include\ (/etc/ssh/\.star-ssh-password-match\.[[:alnum:]]{8})$ ]]; then
    old_override=${BASH_REMATCH[1]}
    added_lines=5
  fi
  [ "$(sed -n "${added_lines}p" "$backup")" = "$end" ] ||
    fail 'StarSSH 配置块已变化，请检查 sshd_config'
}

stage_public_key_enable() {
  local source address _source_port _server_port before after prefix_lines=0
  read -r source _source_port address _server_port <<< "$1"
  [[ "$user" =~ ^[[:alnum:]_.@-]+$ &&
     "$source" =~ ^[[:xdigit:]:.]+$ &&
     "$address" =~ ^[[:xdigit:]:.]+$ ]] || fail '无法为当前连接生成精确的 SSH 登录规则'

  before=$(sshd -T -C "$spec")
  grep -qx 'pubkeyauthentication no' <<< "$before" ||
    fail '当前连接的公钥认证已经开启，请查看 SSH 登录规则中的其他限制'

  if is_managed; then
    read_password_block
    prefix_lines=$added_lines
    old_override=
  fi
  new_override=$(mktemp /etc/ssh/.star-ssh-publickey-match.XXXXXXXX)
  {
    printf 'Match User %s Address %s LocalAddress %s\n' "$user" "$source" "$address"
    printf '%s\n' '    PubkeyAuthentication yes'
  } > "$new_override"
  override_checksum=$(sha256sum < "$new_override")
  {
    head -n "$prefix_lines" -- "$backup"
    printf 'Include %s\n' "$new_override"
    tail -n "+$((prefix_lines + 1))" -- "$backup"
  } > "$staged"

  sshd -t -f "$staged"
  local previous_defaults staged_defaults
  previous_defaults=$(sshd -T)
  staged_defaults=$(sshd -T -f "$staged")
  [ "$previous_defaults" = "$staged_defaults" ] || fail '公钥规则会影响全局 SSH 配置，已取消应用'
  after=$(sshd -T -f "$staged" -C "$spec")
  grep -qx 'pubkeyauthentication yes' <<< "$after" &&
    [ "$(sed '/^pubkeyauthentication /d' <<< "$before")" = "$(sed '/^pubkeyauthentication /d' <<< "$after")" ] ||
    fail '无法仅为当前连接启用公钥认证，已取消应用'
}

case "$mode" in
  disable|disable-current)
    if is_managed; then
      fail '密码登录策略已由 StarSSH 管理，请刷新'
    fi
    stage_disable
    sshd -t -f "$staged"
    expanded=$(sshd -T -f "$staged")
    if ! password_methods_disabled "$expanded"; then
      report_conflict ""
      exit 1
    fi
    expanded=$(sshd -T -f "$staged" -C "$spec")
    if ! password_methods_disabled "$expanded"; then
      if [ "$mode" = disable ]; then
        report_conflict "$spec"
        exit 43
      fi
      stage_connection_override "$3"
      sshd -t -f "$staged"
      expanded=$(sshd -T -f "$staged")
      if ! password_methods_disabled "$expanded"; then
        report_conflict ""
        exit 1
      fi
      expanded=$(sshd -T -f "$staged" -C "$spec")
      if ! password_methods_disabled "$expanded"; then
        report_conflict "$spec"
        exit 1
      fi
    fi
    ;;
  restore)
    read_password_block
    tail -n "+$((added_lines + 1))" -- "$backup" > "$staged"
    sshd -t -f "$staged"
    ;;
  enable-public-key)
    stage_public_key_enable "$3"
    ;;
  *) fail '无效的 SSH 登录策略操作' ;;
esac

cmp -s -- "$backup" "$config" || fail 'SSH 配置已被修改，请刷新后重试'
replacement=$(sha256sum < "$staged")
mv -fT -- "$staged" "$config"
applied=yes
systemctl reload "$unit"
printf 'STAR_SSH_READY\n'
read -r -t 40 decision && [ "$decision" = commit ] || fail '未收到新连接验证结果'
[ "$(sha256sum < "$config")" = "$replacement" ] || fail 'SSH 配置在验证期间被修改'
if [ -n "$new_override" ]; then
  [ "$(sha256sum < "$new_override")" = "$override_checksum" ] ||
    fail '当前连接的 SSH 规则在验证期间被修改'
fi
applied=no
new_override=
if [ -n "$old_override" ]; then
  rm -f -- "$old_override" || true
fi
