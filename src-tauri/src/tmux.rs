use crate::{
    helper_transfer::shell_escape_arg,
    models::ConnectionConfig,
    pure_ssh::{exec_command_cached, SshConnectionParams},
};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

const TMUX_TIMEOUT: Duration = Duration::from_secs(12);
const DEFAULT_SOCKET: &str = "default";
const SESSION_FORMAT: &str = "#{session_name}\t#{session_created}\t#{session_windows}\t#{?session_attached,1,0}\t#{session_activity}\t#{session_width}\t#{session_height}";
const WINDOW_FORMAT: &str =
    "#{window_index}\t#{window_name}\t#{?window_active,1,0}\t#{pane_current_command}";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TmuxConnectionRequest {
    pub(crate) connection: ConnectionConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TmuxSessionRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) session: String,
    pub(crate) socket: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TmuxWindowCreateRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) session: String,
    pub(crate) socket: Option<String>,
    pub(crate) window_name: String,
    pub(crate) command: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TmuxWindowRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) session: String,
    pub(crate) socket: Option<String>,
    pub(crate) window: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TmuxWindowRenameRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) session: String,
    pub(crate) socket: Option<String>,
    pub(crate) window: u32,
    pub(crate) name: String,
}

#[tauri::command]
pub(crate) async fn tmux_list(request: TmuxConnectionRequest) -> Result<serde_json::Value, String> {
    let default_format = format!("{DEFAULT_SOCKET}\t{SESSION_FORMAT}");
    let command = format!(
        r#"if ! command -v tmux >/dev/null 2>&1; then
  exit 127
fi
tmux -u list-sessions -F {default_format} 2>/dev/null || true
"#,
        default_format = shell_escape_arg(&default_format),
    );
    let output = run_tmux_exec(request.connection, &command, true).await?;
    let sessions = output
        .lines()
        .filter_map(parse_tmux_session_line)
        .collect::<Vec<_>>();
    Ok(serde_json::Value::Array(sessions))
}

#[tauri::command]
pub(crate) async fn tmux_status(
    request: TmuxConnectionRequest,
) -> Result<serde_json::Value, String> {
    let output = run_tmux_exec(
        request.connection,
        "if command -v tmux >/dev/null 2>&1; then printf '1\\t%s\\t%s\\n' \"$(command -v tmux)\" \"$(tmux -V 2>/dev/null)\"; else printf '0\\t\\t\\n'; fi",
        false,
    )
    .await?;
    let fields = output.trim_end().split('\t').collect::<Vec<_>>();
    Ok(json!({
        "installed": fields.first() == Some(&"1"),
        "path": fields.get(1).copied().unwrap_or_default(),
        "version": fields.get(2).copied().unwrap_or_default(),
    }))
}

#[tauri::command]
pub(crate) async fn tmux_windows(request: TmuxSessionRequest) -> Result<serde_json::Value, String> {
    let socket = normalize_socket(request.socket.as_deref())?;
    let command = tmux_command(
        socket,
        &[
            "list-windows",
            "-t",
            request.session.as_str(),
            "-F",
            WINDOW_FORMAT,
        ],
    );
    let output = run_tmux_exec(request.connection, &command, true).await?;
    let windows = output
        .lines()
        .filter_map(parse_tmux_window_line)
        .collect::<Vec<_>>();
    Ok(serde_json::Value::Array(windows))
}

#[tauri::command]
pub(crate) async fn tmux_window_create(
    request: TmuxWindowCreateRequest,
) -> Result<serde_json::Value, String> {
    let socket = normalize_socket(request.socket.as_deref())?;
    let command = if request.command.trim().is_empty() {
        tmux_command(
            socket,
            &[
                "new-window",
                "-t",
                request.session.as_str(),
                "-n",
                request.window_name.as_str(),
            ],
        )
    } else {
        tmux_command(
            socket,
            &[
                "new-window",
                "-t",
                request.session.as_str(),
                "-n",
                request.window_name.as_str(),
                request.command.as_str(),
            ],
        )
    };
    run_tmux_exec(request.connection, &command, false).await?;
    Ok(json!({ "created": true }))
}

#[tauri::command]
pub(crate) async fn tmux_window_kill(
    request: TmuxWindowRequest,
) -> Result<serde_json::Value, String> {
    let socket = normalize_socket(request.socket.as_deref())?;
    let target = format!("{}:{}", request.session, request.window);
    let command = tmux_command(socket, &["kill-window", "-t", target.as_str()]);
    run_tmux_exec(request.connection, &command, false).await?;
    Ok(json!({ "killed": true }))
}

#[tauri::command]
pub(crate) async fn tmux_window_rename(
    request: TmuxWindowRenameRequest,
) -> Result<serde_json::Value, String> {
    let socket = normalize_socket(request.socket.as_deref())?;
    let target = format!("{}:{}", request.session, request.window);
    let command = tmux_command(
        socket,
        &[
            "rename-window",
            "-t",
            target.as_str(),
            request.name.as_str(),
        ],
    );
    run_tmux_exec(request.connection, &command, false).await?;
    Ok(json!({ "renamed": true }))
}

#[tauri::command]
pub(crate) async fn tmux_window_select(
    request: TmuxWindowRequest,
) -> Result<serde_json::Value, String> {
    let socket = normalize_socket(request.socket.as_deref())?;
    let target = format!("{}:{}", request.session, request.window);
    let command = tmux_command(socket, &["select-window", "-t", target.as_str()]);
    run_tmux_exec(request.connection, &command, false).await?;
    Ok(json!({ "selected": true }))
}

async fn run_tmux_exec(
    connection: ConnectionConfig,
    command: &str,
    allow_tmux_no_server: bool,
) -> Result<String, String> {
    let params = SshConnectionParams::from(&connection);
    let output = exec_command_cached(&params, command, TMUX_TIMEOUT).await;
    let output = output?;
    if output.exit_status.unwrap_or_default() == 0 {
        return Ok(output.stdout);
    }

    let message = first_non_empty_line(&output.stderr)
        .or_else(|| first_non_empty_line(&output.stdout))
        .unwrap_or_else(|| "tmux command failed".to_string());
    if allow_tmux_no_server && is_tmux_no_server_error(&message) {
        return Ok(String::new());
    }
    if output.exit_status == Some(127) {
        return Err("TMUX_NOT_INSTALLED: tmux executable not found in PATH".to_string());
    }
    Err(message)
}

fn tmux_command(socket: &str, args: &[&str]) -> String {
    debug_assert_eq!(socket, DEFAULT_SOCKET);
    let mut parts = vec!["tmux".to_string(), "-u".to_string()];
    parts.extend(args.iter().map(|arg| shell_escape_arg(arg)));
    parts.join(" ")
}

fn normalize_socket(socket: Option<&str>) -> Result<&'static str, String> {
    match socket.unwrap_or(DEFAULT_SOCKET) {
        "" | DEFAULT_SOCKET => Ok(DEFAULT_SOCKET),
        value => Err(format!("unsupported tmux socket: {value}")),
    }
}

fn parse_tmux_session_line(line: &str) -> Option<serde_json::Value> {
    let fields = line.split('\t').collect::<Vec<_>>();
    if fields.len() < 8 {
        return None;
    }
    let socket = normalize_socket(Some(fields[0])).ok()?;
    let name = fields[1];
    if name.is_empty() {
        return None;
    }
    Some(json!({
        "name": name,
        "socket": socket,
        "createdAt": fields[2],
        "windows": parse_u32(fields[3]),
        "attached": fields[4] == "1",
        "lastActivity": fields[5],
        "size": {
            "cols": parse_u32(fields[6]),
            "rows": parse_u32(fields[7]),
        }
    }))
}

fn parse_tmux_window_line(line: &str) -> Option<serde_json::Value> {
    let fields = line.split('\t').collect::<Vec<_>>();
    if fields.len() < 4 {
        return None;
    }
    Some(json!({
        "index": parse_u32(fields[0]),
        "name": fields[1],
        "active": fields[2] == "1",
        "command": fields[3],
    }))
}

fn parse_u32(value: &str) -> u32 {
    value.trim().parse::<u32>().unwrap_or_default()
}

fn first_non_empty_line(value: &str) -> Option<String> {
    value
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToString::to_string)
}

fn is_tmux_no_server_error(message: &str) -> bool {
    message.contains("no server running")
        || message.contains("No such file or directory")
        || message.contains("can't find session")
}
