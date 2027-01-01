use crate::{
    local_ipc::{read_json_frame, write_json_frame, write_private_file},
    paths::ensure_data_dir,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};
#[cfg(any(windows, target_os = "linux"))]
use tauri::UserAttentionType;
use tauri::{AppHandle, Emitter, Manager};
#[cfg(any(windows, target_os = "linux"))]
use tauri_plugin_notification::NotificationExt;
use tokio::{
    io::AsyncReadExt,
    net::{TcpListener, TcpStream},
    sync::oneshot,
};
use uuid::Uuid;

const EVENT_NAME: &str = "ssh-keyboard-interactive-request";
const CANCELLED_EVENT_NAME: &str = "ssh-keyboard-interactive-cancelled";
const BRIDGE_CONFIG_FILE: &str = "_keyboard_interactive_bridge_v2.json";
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(120);
const COMMAND_PREVIEW_CHARS: usize = 180;

pub(crate) fn summarize_prompt_command(command: Option<&str>) -> Option<String> {
    let command = command.filter(|value| !value.is_empty())?;
    let bytes = command.len();
    let char_count = command.chars().count();
    if char_count <= COMMAND_PREVIEW_CHARS {
        return Some(command.to_string());
    }
    let preview: String = command.chars().take(COMMAND_PREVIEW_CHARS).collect();
    Some(format!("{preview}… [{bytes} bytes]"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyboardInteractivePrompt {
    pub(crate) prompt: String,
    pub(crate) echo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeyboardInteractiveRequest {
    pub(crate) request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) attempt_id: Option<String>,
    pub(crate) host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) port: Option<u16>,
    pub(crate) username: String,
    pub(crate) name: String,
    pub(crate) instructions: String,
    pub(crate) prompts: Vec<KeyboardInteractivePrompt>,
    pub(crate) source: String,
    pub(crate) command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) host_key: Option<crate::host_keys::HostKeyPrompt>,
}

struct PendingRequest {
    request: KeyboardInteractiveRequest,
    sender: oneshot::Sender<Result<Vec<String>, String>>,
}

struct PendingRequestGuard {
    app: AppHandle,
    request_id: String,
}

impl Drop for PendingRequestGuard {
    fn drop(&mut self) {
        if remove_pending_request(&self.request_id) {
            let _ = self.app.emit(CANCELLED_EVENT_NAME, self.request_id.clone());
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BridgeConfig {
    port: u16,
    token: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeRequest {
    token: String,
    request: KeyboardInteractiveRequest,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeResponse {
    responses: Option<Vec<String>>,
    error: Option<String>,
}

#[derive(Clone)]
pub(crate) struct KeyboardInteractiveContext {
    pub(crate) data_dir: PathBuf,
    pub(crate) from_ai: bool,
    pub(crate) command: Option<String>,
    pub(crate) attempt_id: Option<String>,
    pub(crate) bridge: Option<BridgeConfig>,
}

impl KeyboardInteractiveContext {
    pub(crate) fn mcp(data_dir: &Path, command: Option<String>) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            from_ai: true,
            command,
            attempt_id: None,
            bridge: None,
        }
    }
}

static DESKTOP: OnceLock<(AppHandle, BridgeConfig)> = OnceLock::new();
static PENDING_REQUESTS: OnceLock<Mutex<HashMap<String, PendingRequest>>> = OnceLock::new();

pub(crate) fn desktop_bridge() -> Option<BridgeConfig> {
    DESKTOP.get().map(|(_, bridge)| bridge.clone())
}

pub(crate) fn initialize(app: AppHandle, data_dir: &Path) -> Result<(), String> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|error| format!("Could not start authentication bridge: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("Could not configure authentication bridge: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("Could not read authentication bridge address: {error}"))?
        .port();
    let config = BridgeConfig {
        port,
        token: Uuid::new_v4().to_string(),
    };
    let config_json = serde_json::to_string(&config)
        .map_err(|error| format!("Could not serialize authentication bridge: {error}"))?;
    DESKTOP
        .set((app, config.clone()))
        .map_err(|_| "Keyboard Interactive bridge is already initialized".to_string())?;
    // Standalone MCP workers discover the UI on disk. Desktop requests carry
    // their own address even if a second instance overwrites this file.
    write_private_file(&data_dir.join(BRIDGE_CONFIG_FILE), config_json.as_bytes())
        .map_err(|error| format!("Could not save authentication bridge address: {error}"))?;

    tauri::async_runtime::spawn(async move {
        let listener = match TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(_) => return,
        };
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                // A single aborted local connection must not end the listener.
                tokio::time::sleep(Duration::from_millis(250)).await;
                continue;
            };
            let token = config.token.clone();
            tauri::async_runtime::spawn(async move {
                let _ = handle_bridge_connection(stream, &token).await;
            });
        }
    });
    Ok(())
}

pub(crate) async fn request_responses(
    host: &str,
    port: u16,
    username: &str,
    name: String,
    instructions: String,
    prompts: Vec<KeyboardInteractivePrompt>,
    context: &KeyboardInteractiveContext,
) -> Result<Vec<String>, String> {
    let request = KeyboardInteractiveRequest {
        request_id: Uuid::new_v4().to_string(),
        attempt_id: context.attempt_id.clone(),
        host: host.to_string(),
        port: Some(port),
        username: username.to_string(),
        name,
        instructions,
        prompts,
        source: if context.from_ai {
            "mcp".to_string()
        } else {
            "app".to_string()
        },
        command: summarize_prompt_command(context.command.as_deref()),
        host_key: None,
    };
    request_via_bridge(context, request).await
}

async fn request_from_app(request: KeyboardInteractiveRequest) -> Result<Vec<String>, String> {
    if request.host_key.is_some() {
        let (app, _) = DESKTOP.get().ok_or("StarSSH UI is unavailable")?;
        let preferences = app.state::<crate::preferences::PreferencesState>();
        let result =
            crate::host_keys::confirm_in_app(&ensure_data_dir(app)?, request, &preferences).await?;
        crate::config_sync::changed(app);
        return Ok(result);
    }
    enqueue_request(request).await
}

pub(crate) async fn enqueue_request(
    request: KeyboardInteractiveRequest,
) -> Result<Vec<String>, String> {
    let (app, _) = DESKTOP
        .get()
        .ok_or_else(|| "StarSSH UI is unavailable".to_string())?;
    let request_id = request.request_id.clone();
    let (sender, receiver) = oneshot::channel();
    pending_requests()
        .lock()
        .map_err(|_| "Keyboard Interactive request state is unavailable".to_string())?
        .insert(
            request_id.clone(),
            PendingRequest {
                request: request.clone(),
                sender,
            },
        );
    let _guard = PendingRequestGuard {
        app: app.clone(),
        request_id: request_id.clone(),
    };

    if let Err(error) = app.emit(EVENT_NAME, &request) {
        remove_pending_request(&request_id);
        return Err(format!("Could not show SSH authentication prompt: {error}"));
    }
    #[cfg(any(windows, target_os = "linux"))]
    notify_unfocused_authentication_request(app, &request);

    let result = tokio::time::timeout(RESPONSE_TIMEOUT, receiver).await;
    match result {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("SSH authentication prompt was closed".to_string()),
        Err(_) => Err("SSH authentication prompt timed out".to_string()),
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn notify_unfocused_authentication_request(app: &AppHandle, request: &KeyboardInteractiveRequest) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let notify_ai = app
        .state::<crate::preferences::PreferencesState>()
        .get()
        .notify_ai_authentication;
    if !should_notify_authentication(
        &request.source,
        matches!(window.is_focused(), Ok(false)),
        notify_ai,
    ) {
        return;
    }

    let _ = window.request_user_attention(Some(UserAttentionType::Informational));
    let body = if request.host_key.is_some() {
        "请返回 StarSSH 确认 SSH 主机身份。"
    } else {
        "请返回 StarSSH 完成 SSH 身份验证。"
    };
    if let Err(error) = app
        .notification()
        .builder()
        .title("SSH 连接需要确认")
        .body(body)
        .show()
    {
        eprintln!("Could not show SSH authentication notification: {error}");
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn should_notify_authentication(source: &str, unfocused: bool, notify_ai: bool) -> bool {
    unfocused && (source != "mcp" || notify_ai)
}

#[tauri::command]
pub(crate) fn list_keyboard_interactive_requests() -> Result<Vec<KeyboardInteractiveRequest>, String>
{
    let requests = pending_requests()
        .lock()
        .map_err(|_| "Keyboard Interactive request state is unavailable".to_string())?;
    Ok(requests
        .values()
        .map(|pending| pending.request.clone())
        .collect())
}

#[tauri::command]
pub(crate) fn respond_keyboard_interactive(
    request_id: String,
    responses: Vec<String>,
    cancelled: bool,
) -> Result<(), String> {
    let mut requests = pending_requests()
        .lock()
        .map_err(|_| "Keyboard Interactive request state is unavailable".to_string())?;
    let pending = requests
        .get(&request_id)
        .ok_or_else(|| "SSH authentication request has expired".to_string())?;
    if !cancelled && responses.len() != pending.request.prompts.len() {
        return Err("SSH authentication response count does not match the prompts".to_string());
    }
    let pending = requests
        .remove(&request_id)
        .ok_or_else(|| "SSH authentication request has expired".to_string())?;
    drop(requests);
    let result = if cancelled {
        Err("SSH authentication was cancelled by the user".to_string())
    } else {
        Ok(responses)
    };
    pending
        .sender
        .send(result)
        .map_err(|_| "SSH authentication request has expired".to_string())
}

fn pending_requests() -> &'static Mutex<HashMap<String, PendingRequest>> {
    PENDING_REQUESTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remove_pending_request(request_id: &str) -> bool {
    if let Ok(mut requests) = pending_requests().lock() {
        requests.remove(request_id).is_some()
    } else {
        false
    }
}

async fn handle_bridge_connection(mut stream: TcpStream, token: &str) -> Result<(), String> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Incoming {
        Prompt(BridgeRequest),
        Lookup {
            token: String,
            lookup: crate::management::Lookup,
        },
    }
    let request = match read_json_frame::<Incoming>(&mut stream).await? {
        Incoming::Prompt(p) => p,
        Incoming::Lookup {
            token: provided,
            lookup,
        } => {
            if provided != token {
                return Err("Invalid desktop token".into());
            }
            let (app, _) = DESKTOP.get().ok_or("桌面不可用")?;
            let response = crate::management::desktop_lookup(app.clone(), lookup).await;
            return write_json_frame(&mut stream, &response).await;
        }
    };
    let result = if request.token != token {
        Err("Authentication bridge token is invalid".to_string())
    } else {
        let mut closed = [0];
        tokio::select! {
            result = request_from_app(request.request) => result,
            _ = stream.read(&mut closed) => return Ok(()),
        }
    };
    let response = match result {
        Ok(responses) => BridgeResponse {
            responses: Some(responses),
            error: None,
        },
        Err(error) => BridgeResponse {
            responses: None,
            error: Some(error),
        },
    };
    write_json_frame(&mut stream, &response).await
}

pub(crate) async fn management_lookup(
    dir: &Path,
    lookup: crate::management::Lookup,
) -> Result<serde_json::Value, String> {
    let missing = "请先打开本机 StarSSH 桌面端";
    let data = fs::read(dir.join(BRIDGE_CONFIG_FILE)).map_err(|_| missing)?;
    let bridge: BridgeConfig = serde_json::from_slice(&data).map_err(|_| missing)?;
    let mut stream = TcpStream::connect(("127.0.0.1", bridge.port))
        .await
        .map_err(|_| missing)?;
    write_json_frame(
        &mut stream,
        &serde_json::json!({"token":bridge.token,"lookup":lookup}),
    )
    .await?;
    tokio::time::timeout(Duration::from_secs(100), read_json_frame(&mut stream))
        .await
        .map_err(|_| "desktop timeout")?
        .map_err(|_| missing)?
}

pub(crate) async fn request_via_bridge(
    context: &KeyboardInteractiveContext,
    request: KeyboardInteractiveRequest,
) -> Result<Vec<String>, String> {
    let (unavailable, timed_out) = if request.host_key.is_some() {
        (
            "SSH host key confirmation unavailable. Open StarSSH to verify the server fingerprint.",
            "SSH host key confirmation timed out",
        )
    } else {
        (
            "SSH authentication prompt unavailable. Open StarSSH to complete authentication.",
            "SSH authentication prompt timed out",
        )
    };
    let operation = async {
        let config = match &context.bridge {
            Some(bridge) => bridge.clone(),
            None => {
                let data =
                    fs::read(context.data_dir.join(BRIDGE_CONFIG_FILE)).map_err(|_| unavailable)?;
                serde_json::from_slice(&data).map_err(|_| unavailable)?
            }
        };
        let mut stream = TcpStream::connect(("127.0.0.1", config.port))
            .await
            .map_err(|_| unavailable)?;
        write_json_frame(
            &mut stream,
            &BridgeRequest {
                token: config.token,
                request,
            },
        )
        .await
        .map_err(|_| unavailable)?;
        let response: BridgeResponse = read_json_frame(&mut stream)
            .await
            .map_err(|_| unavailable)?;
        match (response.responses, response.error) {
            (Some(responses), None) => Ok(responses),
            (_, Some(error)) if error == "SSH authentication prompt timed out" => {
                Err(timed_out.to_string())
            }
            (_, Some(error))
                if error == "Authentication bridge token is invalid"
                    || error == "StarSSH UI is unavailable"
                    || error.starts_with("Could not show SSH authentication prompt:") =>
            {
                Err(unavailable.to_string())
            }
            (_, Some(error)) => Err(error),
            _ => Err(unavailable.to_string()),
        }
    };

    tokio::time::timeout(RESPONSE_TIMEOUT + Duration::from_secs(5), operation)
        .await
        .map_err(|_| timed_out.to_string())?
}

#[cfg(test)]
mod summarize_command_tests {
    use super::summarize_prompt_command;

    #[test]
    fn keeps_short_commands() {
        assert_eq!(
            summarize_prompt_command(Some("ls -la /tmp")),
            Some("ls -la /tmp".to_string())
        );
    }

    #[test]
    fn truncates_large_commands_without_dropping_size() {
        let command = "a".repeat(500);
        let summarized = summarize_prompt_command(Some(&command)).expect("preview");
        assert!(summarized.starts_with(&"a".repeat(180)));
        assert!(summarized.contains("500 bytes"));
        assert!(summarized.len() < command.len());
    }
}

#[cfg(all(test, any(windows, target_os = "linux")))]
#[test]
fn notification_preference_applies_only_to_background_ai_prompts() {
    assert!(should_notify_authentication("mcp", true, true));
    assert!(!should_notify_authentication("mcp", true, false));
    assert!(!should_notify_authentication("mcp", false, true));
    assert!(should_notify_authentication("app", true, false));
}
