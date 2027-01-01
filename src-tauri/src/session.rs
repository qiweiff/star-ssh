use crate::{
    models::{ConnectRequest, TerminalEvent},
    port_forward::{rules::PortForwardConnection, PortForwardState, RunningForward, StopAck},
    pure_ssh::{
        connect_cached_for_attempt, invalidate_cached_session_if_closed, SharedSshSession,
        SshClient, SshConnectionParams,
    },
};
use russh::{client, ChannelMsg};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::sync::{mpsc, oneshot, watch};

#[derive(Default)]
pub(crate) struct SshState {
    next_id: AtomicU64,
    sessions: Mutex<HashMap<String, SessionHandle>>,
    connect_attempts: Mutex<HashMap<String, watch::Sender<bool>>>,
    pub(crate) port_forward_state: PortForwardState,
}

impl SshState {
    pub(crate) fn managed_forward_session(
        &self,
        link: &SharedSshSession,
    ) -> Result<String, String> {
        let sessions = self.sessions.lock().map_err(|_| "桌面会话不可用")?;
        let mut matches = sessions
            .iter()
            .filter(|(_, h)| Arc::ptr_eq(&h.ssh_handle, link) && !h.ssh_handle.is_closed());
        let (id, _) = matches.next().ok_or("请在桌面打开对应的 SSH 会话")?;
        if matches.next().is_some() {
            return Err("桌面存在多个匹配的 SSH 会话，请保留一个".into());
        }
        Ok(id.clone())
    }
    pub(crate) fn register_port_forward(
        &self,
        stop_tx: oneshot::Sender<StopAck>,
        info: RunningForward,
    ) -> Result<(), String> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| "SSH session state is unavailable".to_string())?;
        if !sessions.contains_key(&info.session_id) {
            return Err("SSH session closed while starting port forward".to_string());
        }
        self.port_forward_state.insert(stop_tx, info);
        Ok(())
    }

    pub(crate) fn port_forward_session(
        &self,
        session_id: &str,
    ) -> Result<(PortForwardConnection, SharedSshSession), String> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| "SSH session state is unavailable".to_string())?;
        let session = sessions
            .get(session_id)
            .ok_or_else(|| "SSH session not found".to_string())?;
        Ok((session.connection.clone(), Arc::clone(&session.ssh_handle)))
    }
}

pub(crate) struct SessionHandle {
    sender: mpsc::UnboundedSender<SshCommand>,
    ssh_handle: SharedSshSession,
    connection: PortForwardConnection,
}

#[derive(Debug)]
enum SshCommand {
    Write(String),
    Resize { cols: u32, rows: u32 },
    Close,
}

#[tauri::command]
pub(crate) async fn ssh_connect(
    app: AppHandle,
    state: State<'_, SshState>,
    request: ConnectRequest,
    events: Channel<TerminalEvent>,
) -> Result<String, String> {
    let session_id = state.next_id.fetch_add(1, Ordering::Relaxed).to_string();
    let (sender, receiver) = mpsc::unbounded_channel::<SshCommand>();
    let attempt_id = request.attempt_id.clone();
    let cancellation = if let Some(attempt_id) = attempt_id.as_ref() {
        let (cancel_sender, cancel_receiver) = watch::channel(false);
        let replaced = state
            .connect_attempts
            .lock()
            .map_err(|_| "SSH connect attempt state is unavailable".to_string())?
            .insert(attempt_id.clone(), cancel_sender);
        if let Some(replaced) = replaced {
            replaced.send_replace(true);
        }
        Some(cancel_receiver)
    } else {
        None
    };

    let connect_result = async {
        let params = SshConnectionParams::from(&request);
        let ssh_handle = connect_cached_for_attempt(&params, attempt_id.as_deref()).await?;
        let channel = ssh_handle
            .channel_open_session()
            .await
            .map_err(|error| format!("Could not open SSH channel: {error}"))?;
        for name in ["LANG", "LC_ALL", "LC_CTYPE"] {
            let _ = channel.set_env(false, name, "C.UTF-8").await;
        }
        channel
            .request_pty(
                true,
                "xterm-256color",
                request.cols,
                request.rows,
                0,
                0,
                &[],
            )
            .await
            .map_err(|error| format!("Could not request SSH PTY: {error}"))?;
        if request.enable_x11_forwarding {
            channel
                .request_x11(
                    true,
                    false,
                    "MIT-MAGIC-COOKIE-1",
                    make_x11_cookie(&session_id),
                    0,
                )
                .await
                .map_err(|error| format!("Could not request X11 forwarding: {error}"))?;
        }
        channel
            .request_shell(true)
            .await
            .map_err(|error| format!("Could not start SSH shell: {error}"))?;
        Ok::<_, String>((ssh_handle, channel, params))
    };
    let result = if let Some(mut cancellation) = cancellation {
        tokio::select! {
            biased;
            _ = cancellation.changed() => Err("SSH connection was cancelled".to_string()),
            result = connect_result => result,
        }
    } else {
        connect_result.await
    };
    let cancelled = attempt_id
        .and_then(|id| state.connect_attempts.lock().ok()?.remove(&id))
        .is_some_and(|cancel| *cancel.borrow());
    if cancelled {
        if let Ok((_, channel, _)) = result {
            let _ = channel.close().await;
        }
        return Err("SSH connection was cancelled".to_string());
    }
    let (ssh_handle, channel, params) = result?;
    state
        .sessions
        .lock()
        .map_err(|_| "SSH session state is unavailable".to_string())?
        .insert(
            session_id.clone(),
            SessionHandle {
                sender,
                ssh_handle: Arc::clone(&ssh_handle),
                connection: PortForwardConnection {
                    host: request.host,
                    port: request.port,
                    username: request.username,
                },
            },
        );
    tauri::async_runtime::spawn(pump_terminal(
        app,
        session_id.clone(),
        events,
        receiver,
        channel,
        ssh_handle,
        params,
    ));

    Ok(session_id)
}

#[tauri::command]
pub(crate) fn ssh_cancel_connect(
    state: State<'_, SshState>,
    attempt_id: String,
) -> Result<(), String> {
    let attempts = state
        .connect_attempts
        .lock()
        .map_err(|_| "SSH connect attempt state is unavailable".to_string())?;
    if let Some(cancel) = attempts.get(&attempt_id) {
        cancel.send_replace(true);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn ssh_write(
    state: State<'_, SshState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    send_session_command(&state, &session_id, SshCommand::Write(data))
}

#[tauri::command]
pub(crate) fn ssh_resize(
    state: State<'_, SshState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    send_session_command(&state, &session_id, SshCommand::Resize { cols, rows })
}

#[tauri::command]
pub(crate) fn ssh_disconnect(state: State<'_, SshState>, session_id: String) -> Result<(), String> {
    let sender = {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "SSH session state is unavailable".to_string())?;
        sessions.remove(&session_id).map(|h| h.sender)
    };

    state.port_forward_state.abort_all_for_session(&session_id);

    if let Some(sender) = sender {
        let _ = sender.send(SshCommand::Close);
    }

    Ok(())
}

fn send_session_command(
    state: &State<'_, SshState>,
    session_id: &str,
    command: SshCommand,
) -> Result<(), String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| "SSH session state is unavailable".to_string())?;
    let sender = sessions
        .get(session_id)
        .ok_or_else(|| "SSH session is not connected".to_string())?;

    sender
        .sender
        .send(command)
        .map_err(|_| "SSH session is closed".to_string())
}

fn close_session(app: &AppHandle, session_id: &str) {
    if let Some(state) = app.try_state::<SshState>() {
        if let Ok(mut sessions) = state.sessions.lock() {
            sessions.remove(session_id);
        }
        state.port_forward_state.abort_all_for_session(session_id);
    }
}

async fn pump_terminal(
    app: AppHandle,
    session_id: String,
    events: Channel<TerminalEvent>,
    mut receiver: mpsc::UnboundedReceiver<SshCommand>,
    mut channel: russh::Channel<client::Msg>,
    ssh_handle: Arc<client::Handle<SshClient>>,
    params: SshConnectionParams,
) {
    let mut utf8_pending = Vec::new();
    loop {
        tokio::select! {
            command = receiver.recv() => match command {
                Some(SshCommand::Write(data)) => {
                    if channel.data_bytes(data.into_bytes()).await.is_err() { break; }
                }
                Some(SshCommand::Resize { cols, rows }) => {
                    if channel.window_change(cols, rows, 0, 0).await.is_err() { break; }
                }
                Some(SshCommand::Close) | None => { let _ = channel.close().await; break; }
            },
            message = channel.wait() => match message {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    if let Some(output) = decode_terminal_output(&mut utf8_pending, &data) {
                        let _ = events.send(TerminalEvent::Output(output));
                    }
                }
                Some(ChannelMsg::Close) | None => break,
                _ => {}
            }
        }
    }
    if !utf8_pending.is_empty() {
        let _ = events.send(TerminalEvent::Output(
            String::from_utf8_lossy(&utf8_pending).into_owned(),
        ));
    }
    invalidate_cached_session_if_closed(&params, &ssh_handle).await;
    close_session(&app, &session_id);
    let _ = events.send(TerminalEvent::Closed);
}

fn decode_terminal_output(pending: &mut Vec<u8>, data: &[u8]) -> Option<String> {
    pending.extend_from_slice(data);
    match std::str::from_utf8(pending) {
        Ok(value) => {
            let output = value.to_string();
            pending.clear();
            if output.is_empty() {
                None
            } else {
                Some(output)
            }
        }
        Err(error) => {
            let valid_up_to = error.valid_up_to();
            if valid_up_to == 0 {
                if error.error_len().is_some() {
                    let output = String::from_utf8_lossy(pending).to_string();
                    pending.clear();
                    return Some(output);
                }
                return None;
            }

            let output = String::from_utf8_lossy(&pending[..valid_up_to]).to_string();
            let remainder = pending[valid_up_to..].to_vec();
            pending.clear();
            pending.extend_from_slice(&remainder);
            Some(output)
        }
    }
}

fn make_x11_cookie(session_id: &str) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    format!(
        "{:032x}",
        now ^ session_id.parse::<u128>().unwrap_or_default()
    )
}
