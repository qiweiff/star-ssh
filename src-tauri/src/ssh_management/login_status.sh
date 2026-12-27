# Follow only this connection's parents. OpenSSH flattens the listener argv
# into a process title, so never evaluate it or replay arbitrary arguments.
listener_title() {
  local pid=$PPID title i
  for ((i=0; i<12; i++)); do
    [[ $pid =~ ^[1-9][0-9]*$ && -r /proc/$pid/status ]] || break
    if [[ $(<"/proc/$pid/comm") == sshd && $(stat -c %u "/proc/$pid") == 0 ]] &&
       IFS= read -r -d '' title < "/proc/$pid/cmdline" &&
       [[ $title == 'sshd: '*' [listener]'* ]]; then
      printf '%s\n' "${title%% \[listener\]*}"
      break
    fi
    pid=$(awk '/^PPid:/ {print $2}' "/proc/$pid/status") || break
  done
}

read_login_status() {
  local title setting name expanded
  local -a options=(-C "$2") words
  # This also signals that sudo started the script, even if sshd later fails.
  printf 'loginuid %s\n' "$1"
  title=$(listener_title)
  set --
  if [[ -n $title ]]; then
    read -r -a words <<< "$title"
    set -- "${words[@]}"
  fi
  while (($#)); do
    case "$1" in
      -f) shift; [[ ${1:-} == /etc/ssh/sshd_config ]] || fail 'sshd 使用自定义配置文件，无法确认登录策略' ;;
      -f/etc/ssh/sshd_config) ;;
      -f*) fail 'sshd 使用自定义配置文件，无法确认登录策略' ;;
      -o*)
        setting=${1#-o}
        while (($# > 1)) && [[ $2 != -* ]]; do
          shift
          setting+="${setting:+ }$1"
        done
        name=${setting%%[= ]*}
        case "${name,,}" in
          passwordauthentication|kbdinteractiveauthentication|challengeresponseauthentication|pubkeyauthentication|permitrootlogin|authenticationmethods|permitemptypasswords|hostbasedauthentication|gssapiauthentication|refuseconnection|usepam)
            [[ $setting =~ ^[[:alpha:]]+[=\ ][[:alnum:],:._\ -]+$ ]] || fail '无法解析 sshd 登录策略启动参数'
            options+=(-o "$setting")
            ;;
          include|match|'') fail '无法确认 sshd 启动参数中的登录策略' ;;
        esac
        ;;
    esac
    shift
  done

  if [ "$(id -u)" = 0 ]; then
    expanded=$(sshd -T "${options[@]}")
  else
    expanded=$(sudo -n sshd -T "${options[@]}" 2>/dev/null ||
      sshd -G "${options[@]}" 2>/dev/null) ||
      fail '无法读取当前账号的 SSH 登录策略，请使用 root 或免密 sudo 连接'
  fi
  if ((${#options[@]} > 2)); then
    printf 'startupoverride yes\n'
  elif [[ -z $title ]]; then
    printf 'configonly yes\n'
  fi
  printf '%s\n' "$expanded" | awk '
    /^challengeresponseauthentication / { $1 = "kbdinteractiveauthentication" }
    /^(passwordauthentication|kbdinteractiveauthentication|pubkeyauthentication|permitrootlogin|authenticationmethods|permitemptypasswords|hostbasedauthentication|gssapiauthentication|refuseconnection|usepam) /'
}
