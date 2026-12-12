use crate::{
    conditional_write::{self, ConfigTarget},
    models::ConnectionConfig,
    pure_ssh::{exec_command_cached, SshConnectionParams},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const CRON_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CronConnectionRequest {
    pub(crate) connection: ConnectionConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CronSaveUserRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) user: String,
    pub(crate) content: String,
    pub(crate) expected_content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CronSaveFileRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) path: String,
    pub(crate) content: String,
    pub(crate) expected_content: String,
}

#[tauri::command]
pub(crate) async fn cron_status(
    request: CronConnectionRequest,
) -> Result<serde_json::Value, String> {
    let command = r#"installed=0
command -v crontab >/dev/null 2>&1 && installed=1
user_name="$(id -un 2>/dev/null)"
user_id="$(id -u 2>/dev/null)"
daemon=0
pidof cron >/dev/null 2>&1 && daemon=1
[ "$daemon" = "0" ] && pidof crond >/dev/null 2>&1 && daemon=1
printf '%s\t%s\t%s\t%s\n' "$installed" "$user_name" "$user_id" "$daemon""#;
    let output = run_cron_exec(request.connection, command).await?;
    let fields = output.trim_end().split('\t').collect::<Vec<_>>();
    let current_user = fields.get(1).copied().unwrap_or_default().to_string();
    Ok(json!({
        "installed": fields.first() == Some(&"1"),
        "currentUser": current_user,
        "isRoot": fields.get(2) == Some(&"0"),
        "daemon": fields.get(3) == Some(&"1"),
    }))
}

#[tauri::command]
pub(crate) async fn cron_list(request: CronConnectionRequest) -> Result<serde_json::Value, String> {
    let command = r#"user_name="$(id -un 2>/dev/null)"
is_root=0
[ "$(id -u 2>/dev/null)" = "0" ] && is_root=1

if command -v crontab >/dev/null 2>&1; then
  printf 'U\t%s\n' "$user_name"
  crontab -l 2>/dev/null | base64 | tr -d '\n'
  printf '\n'
  if [ "$is_root" = "1" ]; then
    users="$(getent passwd 2>/dev/null || cat /etc/passwd 2>/dev/null)"
    printf '%s\n' "$users" | awk -F: '($3 == 0 || $3 >= 1000) && $7 !~ /(nologin|false)$/ {print $1}' | sort -u | while read -r u; do
      [ "$u" = "$user_name" ] && continue
      printf 'U\t%s\n' "$u"
      crontab -l -u "$u" 2>/dev/null | base64 | tr -d '\n'
      printf '\n'
    done
  fi
fi

if [ "$is_root" = "1" ]; then
  if [ -f /etc/crontab ]; then
    printf 'F\t%s\n' "/etc/crontab"
    base64 /etc/crontab 2>/dev/null | tr -d '\n'
    printf '\n'
  fi
  for f in /etc/cron.d/*; do
    [ -f "$f" ] || continue
    printf 'F\t%s\n' "$f"
    base64 "$f" 2>/dev/null | tr -d '\n'
    printf '\n'
  done
  for d in daily hourly weekly monthly; do
    dir="/etc/cron.$d"
    [ -d "$dir" ] || continue
    for s in "$dir"/*; do
      [ -f "$s" ] || continue
      printf 'P\t%s\t%s\n' "$dir" "${s##*/}"
    done
  done
fi"#;
    let output = run_cron_exec(request.connection, command).await?;
    Ok(parse_cron_overview(&output))
}

#[tauri::command]
pub(crate) async fn cron_save_user(
    request: CronSaveUserRequest,
) -> Result<serde_json::Value, String> {
    let user = request.user.trim();
    if user.is_empty() {
        return Err("invalid crontab user".to_string());
    }
    let content = if request.content.trim().is_empty() {
        ""
    } else {
        &request.content
    };
    conditional_write::write(
        &request.connection,
        ConfigTarget::Crontab(user),
        &request.expected_content,
        content,
    )
    .await?;
    Ok(json!({ "saved": true }))
}

#[tauri::command]
pub(crate) async fn cron_save_file(
    request: CronSaveFileRequest,
) -> Result<serde_json::Value, String> {
    let path = normalize_cron_file_path(&request.path)?;
    let status = cron_status(CronConnectionRequest {
        connection: request.connection.clone(),
    })
    .await?;
    let is_root = status
        .get("isRoot")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !is_root {
        return Err(format!("only root can edit {path}"));
    }
    conditional_write::write(
        &request.connection,
        ConfigTarget::File(&path),
        &request.expected_content,
        &request.content,
    )
    .await?;
    Ok(json!({ "saved": true }))
}

fn normalize_cron_file_path(path: &str) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed == "/etc/crontab" {
        return Ok(trimmed.to_string());
    }
    let Some(name) = trimmed.strip_prefix("/etc/cron.d/") else {
        return Err(format!("unsupported cron file path: {trimmed}"));
    };
    if name.is_empty()
        || name.contains('/')
        || name.contains("..")
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(format!("invalid cron.d file name: {name}"));
    }
    Ok(trimmed.to_string())
}

async fn run_cron_exec(connection: ConnectionConfig, command: &str) -> Result<String, String> {
    let params = SshConnectionParams::from(&connection);
    let output = exec_command_cached(&params, command, CRON_TIMEOUT).await?;
    Ok(output.stdout)
}

fn base64_decode(value: &str) -> Option<String> {
    let mut alphabet = [0xffu8; 256];
    for (index, byte) in
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
            .iter()
            .enumerate()
    {
        alphabet[*byte as usize] = index as u8;
    }
    let mut buf = 0u32;
    let mut bits = 0u32;
    let mut out = Vec::with_capacity(value.len() * 3 / 4);
    for byte in value.bytes() {
        if byte == b'=' || byte == b'\n' || byte == b'\r' || byte == b' ' || byte == b'\t' {
            continue;
        }
        let digit = alphabet[byte as usize];
        if digit == 0xff {
            return None;
        }
        buf = (buf << 6) | digit as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    String::from_utf8(out).ok()
}

fn parse_cron_overview(output: &str) -> serde_json::Value {
    let mut crontabs: Vec<serde_json::Value> = Vec::new();
    let mut files: Vec<serde_json::Value> = Vec::new();
    let mut periodic: Vec<serde_json::Value> = Vec::new();
    let mut lines = output.lines().peekable();

    while let Some(line) = lines.next() {
        let marker = line.get(..1);
        match marker {
            Some("U") => {
                let user = line.get(2..).unwrap_or_default().trim().to_string();
                let payload = take_payload(&mut lines);
                crontabs.push(build_crontab(&user, &payload));
            }
            Some("F") => {
                let path = line.get(2..).unwrap_or_default().trim().to_string();
                let payload = take_payload(&mut lines);
                files.push(build_file(&path, &payload));
            }
            Some("P") => {
                let mut parts = line.get(2..).unwrap_or_default().splitn(2, '\t');
                let dir = parts.next().unwrap_or_default().to_string();
                let name = parts.next().unwrap_or_default().to_string();
                periodic.push(json!({ "dir": dir, "name": name }));
            }
            _ => {}
        }
    }

    json!({
        "crontabs": crontabs,
        "files": files,
        "periodic": periodic,
    })
}

fn take_payload<'a>(lines: &mut std::iter::Peekable<std::str::Lines<'a>>) -> String {
    let mut payload = String::new();
    while let Some(next) = lines.peek() {
        if is_section_marker(next) {
            break;
        }
        payload.push_str(lines.next().unwrap_or_default());
    }
    payload
}

fn is_section_marker(line: &str) -> bool {
    line.starts_with("U\t") || line.starts_with("F\t") || line.starts_with("P\t")
}

fn build_crontab(user: &str, payload_b64: &str) -> serde_json::Value {
    let content = base64_decode(payload_b64).unwrap_or_default();
    json!({
        "user": user,
        "content": content,
        "entries": parse_cron_entries(&content, false),
    })
}

fn build_file(path: &str, payload_b64: &str) -> serde_json::Value {
    let content = base64_decode(payload_b64).unwrap_or_default();
    json!({
        "path": path,
        "content": content,
        "entries": parse_cron_entries(&content, true),
    })
}

fn parse_cron_entries(content: &str, system_file: bool) -> Vec<serde_json::Value> {
    let mut entries = Vec::new();
    for (index, line) in content.lines().enumerate() {
        let line_no = index + 1;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let (disabled, body) = match trimmed.strip_prefix('#') {
            Some(rest) => (true, rest.trim()),
            None => (false, trimmed),
        };

        // 系统文件的注释都是文档说明，不是被禁用的任务，直接忽略
        if system_file && disabled {
            continue;
        }

        // 环境变量 / 赋值行（如 SHELL=...、MAILTO=...）
        if is_assignment_line(body) {
            entries.push(json!({
                "line": line_no,
                "raw": line,
                "disabled": disabled,
                "kind": "env",
            }));
            continue;
        }

        if let Some(entry) = parse_cron_job(body, system_file) {
            entries.push(json!({
                "line": line_no,
                "raw": line,
                "disabled": disabled,
                "kind": "job",
                "schedule": entry.0,
                "user": entry.1,
                "command": entry.2,
            }));
            continue;
        }

        // 其他注释或未识别内容保留原文，不生成 entry（前端展示为注释）
        if !disabled {
            entries.push(json!({
                "line": line_no,
                "raw": line,
                "disabled": false,
                "kind": "other",
            }));
        }
    }
    entries
}

fn is_assignment_line(body: &str) -> bool {
    let Some((name, _)) = body.split_once('=') else {
        return false;
    };
    let name = name.trim();
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !name.chars().next().is_some_and(|c| c.is_ascii_digit())
        && !body.starts_with('@')
}

fn parse_cron_job(body: &str, system_file: bool) -> Option<(String, Option<String>, String)> {
    let body = body.trim_start();
    if body.starts_with('@') {
        let mut parts = body.splitn(2, char::is_whitespace);
        let keyword = parts.next()?.to_string();
        let rest = parts.next().unwrap_or_default().trim();
        if system_file {
            let mut rest_parts = rest.splitn(2, char::is_whitespace);
            let user = rest_parts.next()?.to_string();
            let command = rest_parts.next().unwrap_or_default().trim().to_string();
            return Some((keyword, Some(user), command));
        }
        return Some((keyword, None, rest.to_string()));
    }

    let mut fields = body.split_whitespace();
    let mut schedule_fields = Vec::with_capacity(5);
    for _ in 0..5 {
        schedule_fields.push(fields.next()?);
    }
    let schedule = schedule_fields.join(" ");
    let rest = fields.collect::<Vec<_>>().join(" ");
    if system_file {
        let mut rest_parts = rest.splitn(2, char::is_whitespace);
        let user = rest_parts.next()?.to_string();
        let command = rest_parts.next().unwrap_or_default().trim().to_string();
        return Some((schedule, Some(user), command));
    }
    Some((schedule, None, rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_job() {
        let entries = parse_cron_entries("0 3 * * * /usr/bin/backup\n", false);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["schedule"], "0 3 * * *");
        assert_eq!(entries[0]["command"], "/usr/bin/backup");
        assert_eq!(entries[0]["disabled"], false);
    }

    #[test]
    fn parses_disabled_job() {
        let entries = parse_cron_entries("# 0 3 * * * /usr/bin/backup\n", false);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["disabled"], true);
        assert_eq!(entries[0]["schedule"], "0 3 * * *");
    }

    #[test]
    fn parses_env_line() {
        let entries = parse_cron_entries("MAILTO=root\nSHELL=/bin/bash\n", false);
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|e| e["kind"] == "env"));
    }

    #[test]
    fn parses_keyword_job() {
        let entries = parse_cron_entries("@daily echo hi\n", false);
        assert_eq!(entries[0]["schedule"], "@daily");
        assert_eq!(entries[0]["command"], "echo hi");
    }

    #[test]
    fn parses_system_file_with_user() {
        let entries = parse_cron_entries("0 3 * * * root /usr/bin/backup\n", true);
        assert_eq!(entries[0]["user"], "root");
        assert_eq!(entries[0]["command"], "/usr/bin/backup");
    }

    #[test]
    fn base64_roundtrip() {
        let original = "0 3 * * * echo hello\n# 注释\n";
        use base64::Engine;
        assert_eq!(
            base64_decode(&base64::engine::general_purpose::STANDARD.encode(original)),
            Some(original.to_string())
        );
    }

    #[test]
    fn validates_cron_file_path() {
        assert!(normalize_cron_file_path("/etc/crontab").is_ok());
        assert!(normalize_cron_file_path("/etc/cron.d/certbot").is_ok());
        assert!(normalize_cron_file_path("/etc/cron.d/../passwd").is_err());
        assert!(normalize_cron_file_path("/tmp/evil").is_err());
    }

    #[test]
    fn ignores_system_file_documentation_comments() {
        let content = "# Example of job definition:\n# .---------------- minute (0 - 59)\n# |  .------------- hour (0 - 23)\n# |  |  .---------- day of month (1 - 31)\n# |  |  |  .------- month (1 - 12) OR jan,feb,mar,apr ...\n# |  |  |  |  .---- day of week (0 - 6) (Sunday=0 or 7) OR sun,mon,tue,wed,thu,fri,sat\n# |  |  |  |  |\n# *  *  *  *  * user-name command to be executed\n17 * * * * root cd / && run-parts --report /etc/cron.hourly\n";
        let entries = parse_cron_entries(content, true);
        let jobs: Vec<_> = entries.iter().filter(|e| e["kind"] == "job").collect();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0]["command"], "cd / && run-parts --report /etc/cron.hourly");
    }
}
