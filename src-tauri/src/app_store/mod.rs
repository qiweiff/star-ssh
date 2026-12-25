mod catalog;
#[cfg(test)]
mod smoke;

use crate::{
    helper_transfer::{
        chmod_remote_file, run_helper_json, run_helper_json_streaming, shell_escape_arg,
        write_remote_file,
    },
    models::ConnectionConfig,
    pure_ssh::{
        connect_cached, invalidate_cached_session_if_closed, open_sftp, SshClient,
        SshConnectionParams,
    },
    remote_data::DATA_DIR_UPDATES,
};
use russh::client::Handle;
use serde::Deserialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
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
    Config {
        text: String,
    },
    Install {
        version: String,
        arch: String,
        revision: u64,
        expected: String,
    },
}

#[tauri::command]
pub(crate) async fn app_store_action(
    app: AppHandle,
    connection: ConnectionConfig,
    action: Action,
) -> Result<Value, String> {
    let dir = cache_dir(&app)?;
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let result = execute(&session, &dir, action).await;
    invalidate_cached_session_if_closed(&params, &session).await;
    result
}

async fn execute(session: &Handle<SshClient>, dir: &Path, action: Action) -> Result<Value, String> {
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
        Action::Install {
            version,
            arch,
            revision,
            expected,
        } => {
            let doc = catalog::local(dir)?;
            if doc.revision != revision {
                return Err("应用目录已更新，请刷新后重试".into());
            }
            let package = doc.package(dir, &version, &arch).await?;
            let _guard = DATA_DIR_UPDATES.lock().await;
            if catalog::local(dir)?.revision != revision {
                return Err("下载期间目录已变更，请重新确认".into());
            }
            return upload(session, &arch, &expected, package).await;
        }
    };
    let _guard = DATA_DIR_UPDATES.lock().await;
    run_helper_json(session, &format!("app-store {verb}"), TIMEOUT).await
}

async fn upload(
    session: &Handle<SshClient>,
    arch: &str,
    expected: &str,
    package: catalog::Package,
) -> Result<Value, String> {
    let status = run_helper_json(session, "app-store prepare", TIMEOUT).await?;
    if status["arch"].as_str() != Some(arch) {
        return Err("服务器架构发生变化，请刷新后重试".into());
    }
    let folder = status["dir"].as_str().ok_or("缺少安装路径")?;
    let name = format!("upload-{}.zip", uuid::Uuid::new_v4().simple());
    let path = format!("{folder}/{name}");
    let sftp = open_sftp(session).await?;
    let result = async {
        write_remote_file(&sftp, &path, &package.data).await?;
        chmod_remote_file(&sftp, &path, 0o600).await?;
        // Version and digest come exclusively from the validated catalog.
        run_helper_json(
            session,
            &format!(
                "app-store install {name} {} {} {}",
                package.version,
                package.digest,
                shell_escape_arg(expected)
            ),
            TIMEOUT,
        )
        .await
    }
    .await;
    if result.is_err() {
        let _ = sftp.remove_file(path).await;
    }
    result
}
