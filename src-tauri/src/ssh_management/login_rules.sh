scan_login_rules() {
  local file=$1 spec=$2 display_file=$3 added_lines=$4 trace
  local args=(-ddd -f "$file")
  if [ -n "$spec" ]; then
    args+=(-C "$spec")
  fi
  if ! trace=$(sshd -T "${args[@]}" 2>&1); then
    if [ "$(id -u)" = 0 ]; then
      printf '%s\n' "$trace" | sed '/^debug[123]: /d' >&2
      return 1
    fi
    trace=$(sshd -G "${args[@]}" 2>&1) ||
      fail '无法读取 OpenSSH 登录规则，请使用 root 或免密 sudo 连接'
  fi

  # Use OpenSSH's parser to resolve Include ordering and decide which Match blocks apply.
  printf '%s\n' "$trace" | awk -v main="$file" -v display="$display_file" -v added="$added_lines" '
    BEGIN {
      count = split("passwordauthentication kbdinteractiveauthentication pubkeyauthentication permitrootlogin authenticationmethods", keys)
      for (i = 1; i <= count; i++) tracked[keys[i]] = 1
    }
    function match_at(file, line,    raw, condition, i) {
      for (i = 1; i < line && (getline raw < file) > 0; i++) {
        if (tolower(raw) ~ /^[[:space:]]*match([[:space:]]|=)/) {
          sub(/^[[:space:]]*[^[:space:]=]+[[:space:]=]*/, "", raw)
          sub(/[[:space:]]+#.*/, "", raw)
          gsub(/[[:space:]]+/, " ", raw)
          sub(/ $/, "", raw)
          condition = raw
        }
      }
      close(file)
      return condition
    }
    function match_condition(file, line,    condition, depth) {
      for (depth = 0; depth < 16; depth++) {
        condition = match_at(file, line)
        if (condition != "") return condition
        if (!(file in parent) || ambiguous[file]) return ""
        line = include_line[file]
        file = parent[file]
      }
      return ""
    }
    { sub(/\r$/, "") }
    /^debug2: parse_server_config_depth: config reprocess config / || /^debug3: checking match for / {
      conditional = 1
      next
    }
    /^debug2: \// && match($0, / line [0-9]+: including /) {
      including = substr($0, 9, RSTART - 9)
      line = substr($0, RSTART + 6) + 0
      child = substr($0, RSTART + RLENGTH)
      if (child in parent && (parent[child] != including || include_line[child] != line)) {
        ambiguous[child] = 1
      }
      parent[child] = including
      include_line[child] = line
      next
    }
    /^debug3: (\/|reprocess config:)/ && match($0, /:[0-9]+ setting /) {
      file = substr($0, 9, RSTART - 9)
      line = substr($0, RSTART + 1) + 0
      directive = substr($0, RSTART + RLENGTH)
      split(directive, words)
      key = tolower(words[1])
      if (key == "challengeresponseauthentication") key = "kbdinteractiveauthentication"
      if (!(key in tracked)) next
      is_match = conditional || file == "reprocess config"
      slot = is_match SUBSEP key
      if (slot in location) next
      if (file == "reprocess config") file = main
      location[slot] = file
      line_number[slot] = line
      spelling[slot] = words[1]
      next
    }
    $1 in tracked {
      value = $0
      sub(/^[^[:space:]]+[[:space:]]+/, "", value)
      effective[$1] = value
    }
    END {
      for (i = 1; i <= count; i++) {
        key = keys[i]
        if (!(key in effective)) continue
        conditional_slot = 1 SUBSEP key
        global_slot = 0 SUBSEP key
        is_match = (conditional_slot in location)
        slot = is_match ? conditional_slot : global_slot
        file = location[slot]
        line = line_number[slot] + 0
        condition = is_match ? match_condition(file, line) : ""
        if (file == main) {
          file = display
          line -= added
          if (line < 1) { file = ""; line = 0 }
        }
        gsub(/\t/, " ", file)
        printf "rule\t%s\t%s\t%s\t%s\t%d\t%d\t%s\n", key, spelling[slot], effective[key], file, line, is_match, condition
      }
    }
  '
}
