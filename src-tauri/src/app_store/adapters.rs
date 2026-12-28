//! Per-application inputs and helper commands. Transfer, progress and cleanup
//! are owned by the installer, including when a version is switched in place.
use super::{catalog, package::PackageSource, TIMEOUT};
use crate::{
    helper_transfer::{
        install_helper_with_session, run_helper_json, shell_escape_arg, HELPER_TIMEOUT,
    },
    pure_ssh::SshClient,
    site_certs::{
        nginx::{NginxStatus, REMOTE_NGINX_UPLOAD_PATH, REMOTE_SITE_CERTS_DIR},
        nginx_sources::{self, Choice, Target},
    },
};
use russh::client::Handle;
use serde::Deserialize;
use serde_json::Value;
use std::{path::Path, time::Duration};
use tauri::AppHandle;

#[derive(Deserialize)]
#[serde(tag = "app", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum InstallRequest {
    Catalog {
        id: String,
        version: String,
        arch: String,
        revision: u64,
        expected: String,
    },
    Nginx {
        choice: Choice,
        target: Target,
    },
}

pub(super) struct Deployment {
    pub path: String,
    pub ensure_dir: Option<&'static str>,
    pub command: String,
    pub timeout: Duration,
}

impl InstallRequest {
    pub(super) async fn source(
        &self,
        app: &AppHandle,
        dir: &Path,
    ) -> Result<PackageSource, String> {
        match self {
            Self::Catalog {
                id,
                version,
                arch,
                revision,
                ..
            } => catalog::package(dir, id, *revision, version, arch),
            Self::Nginx { target, choice } => nginx_sources::prepare(app, target, choice).await,
        }
    }

    // Recheck the current server and selection under the data-directory lock.
    pub(super) async fn prepare(
        &self,
        session: &Handle<SshClient>,
        dir: &Path,
        digest: &str,
    ) -> Result<Deployment, String> {
        let nonce = uuid::Uuid::new_v4().simple();
        match self {
            Self::Catalog {
                id,
                version,
                arch,
                revision,
                expected,
            } => {
                let doc = catalog::local(dir)?;
                if doc.revision != *revision || !doc.allows(id) {
                    return Err("下载期间目录已变更，请重新确认".into());
                }
                let status =
                    run_helper_json(session, &format!("app-store {id} prepare"), TIMEOUT).await?;
                if status["arch"].as_str() != Some(arch) {
                    return Err("服务器架构发生变化，请刷新后重试".into());
                }
                let folder = status["dir"].as_str().ok_or("缺少安装路径")?;
                let name = format!(
                    "upload-{nonce}.{}",
                    if catalog::tool_id(id) { "bin" } else { "zip" }
                );
                Ok(Deployment {
                    path: format!("{folder}/{name}"),
                    ensure_dir: None,
                    command: format!(
                        "app-store {id} install {name} {} {digest} {}",
                        shell_escape_arg(version),
                        shell_escape_arg(expected)
                    ),
                    timeout: TIMEOUT,
                })
            }
            Self::Nginx { target, choice } => {
                install_helper_with_session(session).await?;
                let result =
                    run_helper_json(session, "site-certs nginx status --json", HELPER_TIMEOUT)
                        .await?;
                if nginx_status(result)?.target != *target {
                    return Err("服务器系统或架构已经改变，请刷新后重新选择。".into());
                }
                let path = format!("{REMOTE_NGINX_UPLOAD_PATH}-{nonce}");
                Ok(Deployment {
                    command: format!(
                        "site-certs nginx install --nginx-bin {} --source {} --version {} --sha256 {digest} --json",
                        shell_escape_arg(&path), choice.source.name(), shell_escape_arg(&choice.version)
                    ),
                    path,
                    ensure_dir: Some(REMOTE_SITE_CERTS_DIR),
                    timeout: Duration::from_secs(120),
                })
            }
        }
    }

    pub(super) fn status(&self, value: Value) -> Result<Value, String> {
        match self {
            Self::Catalog { .. } => Ok(value),
            // Include the desktop's bundled version in the status returned to the picker.
            Self::Nginx { .. } => {
                serde_json::to_value(nginx_status(value)?).map_err(|e| e.to_string())
            }
        }
    }
}

fn nginx_status(value: Value) -> Result<NginxStatus, String> {
    serde_json::from_value(value).map_err(|error| format!("Could not parse nginx status: {error}"))
}
