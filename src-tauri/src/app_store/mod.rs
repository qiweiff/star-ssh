mod adapters;
mod catalog;
pub(crate) mod install;
pub(crate) mod package;
#[cfg(test)]
mod smoke;

use crate::{
    helper_transfer::{run_helper_json, run_helper_json_streaming},
    models::ConnectionConfig,
    pure_ssh::{
        connect_cached, invalidate_cached_session_if_closed, SshClient, SshConnectionParams,
    },
    remote_data::DATA_DIR_UPDATES,
};
use russh::client::Handle;
use serde::Deserialize;
use serde_json::Value;
use std::{path::PathBuf, time::Duration};
use tauri::{AppHandle, Manager};

const TIMEOUT: Duration = Duration::from_secs(90);

fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("app-store"))
}

#[tauri::command]
pub(crate) async fn app_store_catalog(
    app: AppHandle,
    refresh: bool,
) -> Result<catalog::Listing, String> {
    catalog::listing(&cache_dir(&app)?, refresh).await
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Action {
    Status,
    Start,
    Stop,
    Enable,
    Disable,
    Uninstall,
    Logs,
    Read,
    Config { text: String },
}

#[tauri::command]
pub(crate) async fn app_store_action(
    connection: ConnectionConfig,
    action: Action,
) -> Result<Value, String> {
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let result = execute(&session, action).await;
    invalidate_cached_session_if_closed(&params, &session).await;
    result
}

async fn execute(session: &Handle<SshClient>, action: Action) -> Result<Value, String> {
    let verb = match action {
        Action::Status => "status",
        Action::Start => "start",
        Action::Stop => "stop",
        Action::Enable => "enable",
        Action::Disable => "disable",
        Action::Logs => "logs",
        Action::Read => "read",
        Action::Uninstall => "uninstall",
        Action::Config { text } => {
            if text.len() > 512 * 1024 {
                return Err("配置不能超过 512 KiB".into());
            }
            let _guard = DATA_DIR_UPDATES.lock().await;
            return run_helper_json_streaming(
                session,
                "app-store config",
                Some(&text),
                TIMEOUT,
                || false,
                |_| {},
            )
            .await;
        }
    };
    let _guard = DATA_DIR_UPDATES.lock().await;
    run_helper_json(session, &format!("app-store {verb}"), TIMEOUT).await
}
