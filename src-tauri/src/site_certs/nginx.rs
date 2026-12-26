use super::nginx_sources::{self, Choice, Target};
use super::{run_site_certs_helper_json, run_site_certs_helper_parsed, SiteCertsConnectionRequest};
use crate::{
    helper_transfer::{
        chmod_remote_file, ensure_remote_dir, install_helper_with_session, run_helper_json,
        shell_escape_arg, write_remote_file, HELPER_TIMEOUT,
    },
    models::ConnectionConfig,
    pure_ssh::{
        connect_cached, invalidate_cached_session_if_closed, open_sftp, SshConnectionParams,
    },
};
use serde::{Deserialize, Serialize};

pub(crate) const REMOTE_SITE_CERTS_DIR: &str = "/var/lib/star-ssh/site-certs";
pub(crate) const REMOTE_NGINX_UPLOAD_PATH: &str = "/var/lib/star-ssh/site-certs/nginx-install";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NginxControlRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) action: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NginxStatus {
    pub(crate) target: Target,
    pub(crate) source: Option<String>,
    #[serde(skip_deserializing, default = "nginx_sources::bundled_version")]
    pub(crate) bundled_version: Option<String>,
    pub(crate) installed: bool,
    pub(crate) version: Option<String>,
    pub(crate) root_path: Option<String>,
    pub(crate) bin_path: Option<String>,
    pub(crate) config_path: Option<String>,
    pub(crate) running: bool,
    pub(crate) pid: Option<i32>,
    #[serde(default, deserialize_with = "deserialize_optional_vec")]
    pub(crate) ports: Vec<u16>,
    pub(crate) listener_warning: Option<String>,
    #[serde(default)]
    pub(crate) ports_unavailable: bool,
    pub(crate) uptime: Option<String>,
    pub(crate) error_log: Option<String>,
    #[serde(default)]
    pub(crate) boot_enabled: bool,
    pub(crate) boot_method: Option<String>,
}

fn deserialize_optional_vec<'de, D>(deserializer: D) -> Result<Vec<u16>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Vec<u16>>::deserialize(deserializer)?.unwrap_or_default())
}

#[tauri::command]
pub(crate) async fn site_certs_nginx_status(
    request: SiteCertsConnectionRequest,
) -> Result<NginxStatus, String> {
    run_site_certs_helper_parsed(
        request.connection,
        "site-certs nginx status --json",
        "nginx status",
    )
    .await
}

#[tauri::command]
pub(crate) async fn site_certs_nginx_upstream_list(
    request: SiteCertsConnectionRequest,
) -> Result<serde_json::Value, String> {
    run_site_certs_helper_json(request.connection, "site-certs nginx upstream list --json").await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NginxUpstreamSaveRequest {
    connection: ConnectionConfig,
    name: String,
    algorithm: String,
    servers: Vec<String>,
    expected_revision: String,
}

#[tauri::command]
pub(crate) async fn site_certs_nginx_upstream_save(
    request: NginxUpstreamSaveRequest,
) -> Result<serde_json::Value, String> {
    let mut command = format!(
        "site-certs nginx upstream apply --json --allow-stopped --name {} --algorithm {} --expected-revision {}",
        shell_escape_arg(&request.name),
        shell_escape_arg(&request.algorithm),
        shell_escape_arg(&request.expected_revision),
    );
    for server in request.servers {
        command.push_str(" --server ");
        command.push_str(&shell_escape_arg(&server));
    }
    run_site_certs_helper_json(request.connection, &command).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NginxUpstreamDeleteRequest {
    connection: ConnectionConfig,
    name: String,
    expected_revision: String,
}

#[tauri::command]
pub(crate) async fn site_certs_nginx_upstream_delete(
    request: NginxUpstreamDeleteRequest,
) -> Result<serde_json::Value, String> {
    run_site_certs_helper_json(
        request.connection,
        &format!(
            "site-certs nginx upstream delete --json --name {} --expected-revision {}",
            shell_escape_arg(&request.name),
            shell_escape_arg(&request.expected_revision),
        ),
    )
    .await
}

#[derive(Deserialize)]
pub(crate) struct InstallRequest {
    connection: ConnectionConfig,
    choice: Choice,
    target: Target,
}

#[tauri::command]
pub(crate) async fn site_certs_nginx_install(
    app: tauri::AppHandle,
    request: InstallRequest,
) -> Result<NginxStatus, String> {
    let data = nginx_sources::prepare(&app, &request.target, &request.choice).await?;
    let params = SshConnectionParams::from(&request.connection);
    let session = connect_cached(&params).await?;
    let result = async {
        install_helper_with_session(&session).await?;
        let status = run_nginx_command(&session, "status").await?;
        if status.target != request.target {
            return Err("服务器系统或架构已经改变，请刷新后重新选择。".into());
        }
        let sftp = open_sftp(&session).await?;
        ensure_remote_dir(&sftp, REMOTE_SITE_CERTS_DIR).await;
        let path = format!(
            "{REMOTE_NGINX_UPLOAD_PATH}-{}",
            uuid::Uuid::new_v4().simple()
        );
        let result = async {
            write_remote_file(&sftp, &path, &data).await?;
            chmod_remote_file(&sftp, &path, 0o600).await?;
            run_nginx_command(
                &session,
                &format!(
                    "install --nginx-bin {} --source {} --version {} --sha256 {}",
                    shell_escape_arg(&path),
                    request.choice.source.name(),
                    shell_escape_arg(&request.choice.version),
                    nginx_sources::digest(&data),
                ),
            )
            .await
        }
        .await;
        // The helper also removes the upload, including on validation failure.
        if result.is_err() {
            let _ = sftp.remove_file(path).await;
        }
        result
    }
    .await;
    if result.is_err() {
        invalidate_cached_session_if_closed(&params, &session).await;
    }
    result
}

#[tauri::command]
pub(crate) async fn site_certs_nginx_control(
    request: NginxControlRequest,
) -> Result<NginxStatus, String> {
    if !is_supported_nginx_action(&request.action) {
        return Err(format!("Unsupported nginx action: {}", request.action));
    }

    run_site_certs_helper_parsed(
        request.connection,
        &format!("site-certs nginx {} --json", request.action),
        "nginx status",
    )
    .await
}

fn is_supported_nginx_action(action: &str) -> bool {
    matches!(
        action,
        "start"
            | "stop"
            | "restart"
            | "reload"
            | "validate-reload"
            | "enable-boot"
            | "disable-boot"
            | "uninstall"
    )
}

pub(super) fn format_nginx_config_error(error: String) -> String {
    match nginx_missing_certificate_path(&error) {
        Some((kind, path)) => format!(
            "Nginx 配置校验失败，找不到{kind}文件「{path}」。Nginx 会检查所有已加载的站点配置，请更新引用该路径的配置，或恢复该文件。"
        ),
        None => error,
    }
}

pub(super) fn nginx_missing_certificate_path(error: &str) -> Option<(&'static str, &str)> {
    for line in error.lines() {
        let Some((_, load_error)) = line.split_once("cannot load certificate ") else {
            continue;
        };
        let (kind, quoted_path) = match load_error.strip_prefix("key ") {
            Some(path) => ("私钥", path),
            None => ("证书", load_error),
        };
        let Some((path, reason)) = quoted_path
            .strip_prefix('"')
            .and_then(|text| text.split_once("\":"))
        else {
            continue;
        };
        if !path.is_empty() && reason.to_ascii_lowercase().contains("no such file") {
            return Some((kind, path));
        }
    }
    None
}

#[cfg(all(debug_assertions, not(has_nginx)))]
pub(super) fn nginx_binary_for_platform(_: &str) -> Result<&'static [u8], String> {
    Err(
        "开发版未内置 Nginx。请在项目根目录运行 npm run prepare:resources 后重新启动桌面端。"
            .into(),
    )
}

#[cfg(any(not(debug_assertions), has_nginx))]
pub(super) fn nginx_binary_for_platform(platform: &str) -> Result<&'static [u8], String> {
    Ok(match platform {
        "linux-amd64" => include_bytes!("../../resources/nginx-linux-amd64").as_slice(),
        "linux-arm64" => include_bytes!("../../resources/nginx-linux-arm64").as_slice(),
        _ => return Err(format!("No bundled nginx for platform: {platform}")),
    })
}

async fn run_nginx_command(
    session: &russh::client::Handle<crate::pure_ssh::SshClient>,
    arguments: &str,
) -> Result<NginxStatus, String> {
    let value = run_helper_json(
        session,
        &format!("site-certs nginx {arguments} --json"),
        if arguments.starts_with("install ") {
            std::time::Duration::from_secs(120)
        } else {
            HELPER_TIMEOUT
        },
    )
    .await?;
    serde_json::from_value(value).map_err(|error| format!("Could not parse nginx status: {error}"))
}
