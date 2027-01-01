mod adapters;
mod catalog;
pub(crate) mod compose;
mod registry;
pub(crate) use registry::migration_guard;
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
    Restart,
    Enable,
    Disable,
    Uninstall,
    Logs,
    Read,
    Validate { text: String, expected: String },
    Apply { text: String, expected: String },
}

fn action_target(id: &str, service: Option<&str>, action: &Action) -> Result<String, String> {
    let services = registry::BUILTINS
        .get(id)
        .map(|app| app.services.as_slice())
        .unwrap_or_default();
    match (action, service) {
        (Action::Status | Action::Uninstall, None)
            if !services.is_empty() || catalog::tool_id(id) =>
        {
            Ok(id.into())
        }
        (Action::Status | Action::Uninstall, _) => Err("无效的应用操作".into()),
        (_, Some(name)) if services.iter().any(|s| s == name) => Ok(format!("{id} {name}")),
        _ => Err("无效的应用服务操作".into()),
    }
}

#[tauri::command]
pub(crate) async fn app_store_action(
    app: AppHandle,
    id: String,
    connection: ConnectionConfig,
    action: Action,
    service: Option<String>,
) -> Result<Value, String> {
    if !catalog::local(&cache_dir(&app)?)?.allows(&id) {
        return Err("应用不在已验证目录中".into());
    }
    let target = action_target(&id, service.as_deref(), &action)?;
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let result = execute(&session, &target, action).await;
    invalidate_cached_session_if_closed(&params, &session).await;
    result
}

async fn execute(session: &Handle<SshClient>, id: &str, action: Action) -> Result<Value, String> {
    let timeout = match action {
        Action::Status | Action::Read | Action::Logs | Action::Validate { .. } => TIMEOUT,
        _ => crate::helper_transfer::SERVICE_CHANGE_TIMEOUT,
    };
    let apply = matches!(action, Action::Apply { .. });
    let verb = match action {
        Action::Status => "status",
        Action::Start => "start",
        Action::Stop => "stop",
        Action::Restart => "restart",
        Action::Enable => "enable",
        Action::Disable => "disable",
        Action::Logs => "logs",
        Action::Read => "read",
        Action::Uninstall => "uninstall",
        Action::Validate { text, expected } | Action::Apply { text, expected } => {
            if text.len() > 512 * 1024 {
                return Err("配置不能超过 512 KiB".into());
            }
            let op = if apply { "apply" } else { "validate" };
            let command = format!(
                "app-store {id} {op} {}",
                crate::helper_transfer::shell_escape_arg(&expected)
            );
            let _guard = DATA_DIR_UPDATES.lock().await;
            return run_helper_json_streaming(
                session,
                &command,
                Some(&text),
                timeout,
                || false,
                |_| {},
            )
            .await;
        }
    };
    let _guard = DATA_DIR_UPDATES.lock().await;
    run_helper_json(session, &format!("app-store {id} {verb}"), timeout).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn routing_separates_service_and_package_actions() {
        for (app, service) in [("xray", "xray"), ("frp", "frps"), ("frp", "frpc")] {
            assert_eq!(
                action_target(app, Some(service), &Action::Restart).unwrap(),
                format!("{app} {service}")
            );
            assert_eq!(action_target(app, None, &Action::Status).unwrap(), app);
            assert!(action_target(app, Some(service), &Action::Uninstall).is_err());
            assert!(action_target(app, None, &Action::Start).is_err());
        }
        for (app, service) in [
            ("frp", "frpc;id"),
            ("frp", "xray"),
            ("xray", "frps"),
            ("tool-test", "xray"),
            ("nginx", "nginx"),
        ] {
            assert!(action_target(app, Some(service), &Action::Read).is_err());
        }
        assert!(action_target("tool-example", None, &Action::Stop).is_err());
        assert!(action_target("tool-example", None, &Action::Uninstall).is_ok());
        assert!(action_target("tool-;id", None, &Action::Status).is_err());
    }
}
