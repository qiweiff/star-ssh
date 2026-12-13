use crate::{
    helper_transfer::shell_escape_arg,
    models::ConnectionConfig,
    pure_ssh::{exec_command_cached, SshConnectionParams},
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, time::Duration};

const TMUX_TIMEOUT: Duration = Duration::from_secs(12);
const WINDOW_FORMAT: &str = "W\t#{pid}\t#{session_id}\t#{window_id}\t#{window_index}\t#{window_active}\t#{session_name}\t#{window_name}\t#{pane_current_command}";
const CLIENT_FORMAT: &str = "C\t#{session_id}\t#{client_pid}";

#[derive(Debug, Deserialize)]
pub(crate) struct TmuxConnectionRequest {
    pub(crate) connection: ConnectionConfig,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TmuxSessionCreateRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TmuxWindowCreateRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) session: u32,
    pub(crate) window_name: String,
    pub(crate) command: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TmuxWindowRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) session: u32,
    pub(crate) window: u32,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TmuxWindowRenameRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) session: u32,
    pub(crate) window: u32,
    pub(crate) name: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct TmuxSnapshot {
    installed: bool,
    sessions: Vec<TmuxSession>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TmuxSession {
    server_pid: u32,
    id: u32,
    name: String,
    client_pids: Vec<u32>,
    windows: Vec<TmuxWindow>,
}

#[derive(Debug, Serialize)]
struct TmuxWindow {
    id: u32,
    index: u32,
    active: bool,
    name: String,
    command: String,
}

// One SSH exec and one tmux client for the whole tree, including attached clients.
fn list_command() -> String {
    format!(
        "tmux -u list-windows -a -F {} \\; list-clients -F {}",
        shell_escape_arg(WINDOW_FORMAT),
        shell_escape_arg(CLIENT_FORMAT)
    )
}

#[tauri::command]
pub(crate) async fn tmux_list(request: TmuxConnectionRequest) -> Result<TmuxSnapshot, String> {
    let output = exec_command_cached(
        &SshConnectionParams::from(&request.connection),
        &list_command(),
        TMUX_TIMEOUT,
    )
    .await?;
    let installed = output.exit_status != Some(127);
    let sessions = if output.exit_status == Some(0) {
        parse_tree(&output.stdout)?
    } else if !installed || is_tmux_no_server_error(&output.stderr) {
        Vec::new()
    } else {
        return Err(failure(&output.stderr, &output.stdout));
    };
    Ok(TmuxSnapshot {
        installed,
        sessions,
    })
}

fn session_id(raw: &str) -> Result<u32, String> {
    raw.strip_prefix('$')
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "无效的 tmux 会话 ID".to_string())
}

fn parse_tree(output: &str) -> Result<Vec<TmuxSession>, String> {
    let mut sessions = BTreeMap::new();
    for line in output.lines() {
        let fields = line.splitn(9, '\t').collect::<Vec<_>>();
        match fields.as_slice() {
            ["W", server, sid, wid, index, active, session, name, command] => {
                let server_pid = server.parse().map_err(|_| "无效的 tmux 服务 PID")?;
                let id = session_id(sid)?;
                let window = TmuxWindow {
                    id: wid
                        .strip_prefix('@')
                        .and_then(|id| id.parse().ok())
                        .ok_or("无效的 tmux 窗口 ID")?,
                    index: index.parse().map_err(|_| "无效的 tmux 窗口序号")?,
                    active: *active == "1",
                    name: name.to_string(),
                    command: command.to_string(),
                };
                sessions
                    .entry(id)
                    .or_insert_with(|| TmuxSession {
                        server_pid,
                        id,
                        name: session.to_string(),
                        client_pids: Vec::new(),
                        windows: Vec::new(),
                    })
                    .windows
                    .push(window);
            }
            ["C", sid, pid] => {
                if let Some(session) = sessions.get_mut(&session_id(sid)?) {
                    session
                        .client_pids
                        .push(pid.parse().map_err(|_| "无效的 tmux 客户端 PID")?);
                }
            }
            _ => continue,
        }
    }
    Ok(sessions.into_values().collect())
}

#[tauri::command]
pub(crate) async fn tmux_session_create(
    request: TmuxSessionCreateRequest,
) -> Result<TmuxSession, String> {
    let name = request.name.trim();
    if name.is_empty() || name.contains(['.', ':']) || name.contains(char::is_control) {
        return Err("会话名称不能为空，也不能包含点号、冒号或控制字符".into());
    }
    let output = run_tmux_exec(
        request.connection,
        &[
            "new-session",
            "-d",
            "-P",
            "-F",
            "#{pid}\t#{session_id}",
            "-s",
            name,
        ],
    )
    .await?;
    let (server, id) = output
        .trim()
        .split_once('\t')
        .ok_or("无效的 tmux 会话信息")?;
    Ok(TmuxSession {
        server_pid: server.parse().map_err(|_| "无效的 tmux 服务 PID")?,
        id: session_id(id)?,
        name: name.to_owned(),
        windows: Vec::new(),
        client_pids: Vec::new(),
    })
}

#[tauri::command]
pub(crate) async fn tmux_window_create(request: TmuxWindowCreateRequest) -> Result<(), String> {
    let target = format!("${}:", request.session);
    let mut args = vec![
        "new-window",
        "-d",
        "-t",
        &target,
        "-n",
        &request.window_name,
    ];
    if !request.command.trim().is_empty() {
        args.extend(["--", &request.command]);
    }
    run_tmux_exec(request.connection, &args).await.map(|_| ())
}

// Window indices may change between displaying a row and confirming an action.
fn window_target(session: u32, window: u32) -> String {
    format!("${session}:@{window}")
}

#[tauri::command]
pub(crate) async fn tmux_window_kill(request: TmuxWindowRequest) -> Result<(), String> {
    let target = window_target(request.session, request.window);
    run_tmux_exec(request.connection, &["kill-window", "-t", &target])
        .await
        .map(|_| ())
}

#[tauri::command]
pub(crate) async fn tmux_window_rename(request: TmuxWindowRenameRequest) -> Result<(), String> {
    let target = window_target(request.session, request.window);
    run_tmux_exec(
        request.connection,
        &["rename-window", "-t", &target, "--", &request.name],
    )
    .await
    .map(|_| ())
}

#[tauri::command]
pub(crate) async fn tmux_window_select(request: TmuxWindowRequest) -> Result<(), String> {
    let target = window_target(request.session, request.window);
    run_tmux_exec(request.connection, &["select-window", "-t", &target])
        .await
        .map(|_| ())
}

async fn run_tmux_exec(connection: ConnectionConfig, args: &[&str]) -> Result<String, String> {
    let mut parts = vec!["tmux".to_string(), "-u".to_string()];
    parts.extend(args.iter().map(|arg| shell_escape_arg(arg)));
    let output = exec_command_cached(
        &SshConnectionParams::from(&connection),
        &parts.join(" "),
        TMUX_TIMEOUT,
    )
    .await?;
    if output.exit_status == Some(0) {
        Ok(output.stdout)
    } else {
        Err(failure(&output.stderr, &output.stdout))
    }
}

fn failure(stderr: &str, stdout: &str) -> String {
    stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("tmux 命令执行失败")
        .to_string()
}

fn is_tmux_no_server_error(message: &str) -> bool {
    message.contains("no server running")
        || message.contains("No such file or directory")
        || message.contains("no sessions")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn associates_stable_window_ids_and_clients_with_each_session() {
        let rows = parse_tree(concat!(
            "W\t120\t$3\t@8\t0\t1\tdev\t日志\tjournalctl\n",
            "W\t120\t$3\t@12\t1\t0\tdev\tzsh\tzsh\n",
            "W\t120\t$4\t@14\t0\t1\tdev-2\tshell\tbash\n",
            "C\t$3\t182\nC\t$3\t195\n",
        ))
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].server_pid, 120);
        assert_eq!(rows[0].client_pids, [182, 195]);
        assert!(rows[1].client_pids.is_empty());
        let w = &rows[0].windows[0];
        assert!(w.active);
        assert_eq!(w.name, "日志");
        assert_eq!(window_target(rows[0].id, w.id), "$3:@8");
        assert_eq!(rows[0].windows[1].index, 1);
    }

    #[test]
    fn an_invalid_id_does_not_fall_back_to_window_zero() {
        assert!(parse_tree("W\t120\t$3\tbad\t0\t1\tdev\tzsh\tzsh").is_err());
        assert!(parse_tree("").unwrap().is_empty());
        assert!(session_id("demo").is_err());
    }
}
