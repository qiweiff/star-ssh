use crate::{
    models::{
        EnvironmentListRequest, InstallHelperRequest, InstallHelperResult, OverviewRequest,
        ProcessKillRequest, ProcessListRequest, RemoteEnvironmentVariable,
    },
    pure_ssh::{
        connect_cached, exec_command, exec_command_cached, exec_command_streaming,
        invalidate_cached_session_if_closed, open_sftp, SshClient, SshConnectionParams,
    },
};
use russh::client;
use russh_sftp::{
    client::SftpSession,
    protocol::{FileAttributes, OpenFlags},
};
use serde::Serialize;
use std::{fmt, time::Duration};
use tokio::{io::AsyncWriteExt, time::sleep};

pub(crate) const REMOTE_HELPER_PATH: &str = "/var/lib/star-ssh/star-ssh-helper";
const HELPER_UPLOAD_SUFFIX: &str = ".upload.";
const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION");
const HELPER_SCHEMA_VERSION_TEXT: &str = include_str!("../../helper/schema-version.txt");
const DETECT_PLATFORM_COMMAND: &str =
    "printf '%s\\n%s\\n' \"$(uname -s 2>/dev/null)\" \"$(uname -m 2>/dev/null)\"";
const DETECT_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const HELPER_TIMEOUT: Duration = Duration::from_secs(10);
// One write can stop, disable, reload, enable and start a unit. Each
// systemctl operation can wait up to 30s on a busy host.
pub(crate) const SERVICE_CHANGE_TIMEOUT: Duration = Duration::from_secs(240);
const HELPER_INSTALL_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub(crate) enum InstallHelperError {
    RemoteNewer {
        local_schema_version: u64,
        remote_schema_version: u64,
    },
    Failed(String),
}

impl From<String> for InstallHelperError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl fmt::Display for InstallHelperError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RemoteNewer {
                local_schema_version,
                remote_schema_version,
            } => write!(
                formatter,
                "远端 helper 协议版本为 {remote_schema_version}，当前 StarSSH 支持 {local_schema_version}。helper 已禁用，请升级 StarSSH。"
            ),
            Self::Failed(message) => formatter.write_str(message),
        }
    }
}

#[tauri::command]
pub(crate) async fn install_star_ssh_helper(
    request: InstallHelperRequest,
) -> Result<InstallHelperResult, InstallHelperError> {
    let params = SshConnectionParams::from(&request.connection);
    let session = connect_cached(&params).await?;
    let result = tokio::time::timeout(
        HELPER_INSTALL_TIMEOUT,
        prepare_helper_with_session(&session),
    )
    .await
    .map_err(|_| {
        format!(
            "star-ssh-helper timed out after {}s",
            HELPER_INSTALL_TIMEOUT.as_secs()
        )
    })?;
    if result.is_err() {
        invalidate_cached_session_if_closed(&params, &session).await;
    }
    result
}

#[tauri::command]
pub(crate) async fn get_star_ssh_overview(
    request: OverviewRequest,
    details: bool,
) -> Result<serde_json::Value, String> {
    let params = SshConnectionParams::from(&request.connection);
    let arguments = if details {
        "overview --details --json"
    } else {
        "overview --json"
    };
    run_helper_json_cached(&params, arguments, HELPER_TIMEOUT).await
}

#[tauri::command]
pub(crate) async fn get_star_ssh_process_list(
    request: ProcessListRequest,
) -> Result<serde_json::Value, String> {
    let params = SshConnectionParams::from(&request.connection);
    run_helper_json_cached(&params, "process-list --json", HELPER_TIMEOUT).await
}

#[tauri::command]
pub(crate) async fn kill_star_ssh_process(
    request: ProcessKillRequest,
) -> Result<serde_json::Value, String> {
    let params = SshConnectionParams::from(&request.connection);
    let arguments = format!(
        "process-kill --pid {} --signal {} --json",
        request.pid,
        shell_escape_arg(&request.signal)
    );
    run_helper_json_cached(&params, &arguments, HELPER_TIMEOUT).await
}

#[tauri::command]
pub(crate) async fn list_remote_environment(
    request: EnvironmentListRequest,
) -> Result<Vec<RemoteEnvironmentVariable>, String> {
    let params = SshConnectionParams::from(&request.connection);
    let output = exec_command_cached(&params, "env", DETECT_TIMEOUT).await;

    let output = output?;
    if output.exit_status.unwrap_or(0) != 0 {
        return Err(format!(
            "Could not list remote environment: {}",
            output.stderr.trim()
        ));
    }

    let mut variables = output
        .stdout
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once('=')?;
            if key.is_empty() {
                return None;
            }
            Some(RemoteEnvironmentVariable {
                key: key.to_string(),
                value: value.to_string(),
            })
        })
        .collect::<Vec<_>>();
    variables.sort_by(|first, second| first.key.cmp(&second.key));
    Ok(variables)
}

pub(crate) async fn install_helper_with_session(
    session: &client::Handle<SshClient>,
) -> Result<InstallHelperResult, String> {
    prepare_helper_with_session(session)
        .await
        .map_err(|error| error.to_string())
}

async fn prepare_helper_with_session(
    session: &client::Handle<SshClient>,
) -> Result<InstallHelperResult, InstallHelperError> {
    let platform = detect_remote_platform(session).await?;
    if crate::management::in_managed_scope() && !crate::management::preparing_helper() {
        if !is_remote_helper_current(session, &platform).await? {
            return Err("先在 StarSSH 准备 helper".to_string().into());
        }
        return Ok(InstallHelperResult {
            remote_path: REMOTE_HELPER_PATH.to_string(),
            platform,
            version: HELPER_VERSION.to_string(),
            installed: false,
            system_info: serde_json::Value::Null,
        });
    }
    let helper_data = helper_binary_for_platform(&platform)?;
    let installed = ensure_remote_helper(session, &platform, helper_data).await?;
    let system_info = run_helper_json(session, "system-info --json", HELPER_TIMEOUT).await?;

    Ok(InstallHelperResult {
        remote_path: REMOTE_HELPER_PATH.to_string(),
        platform,
        version: HELPER_VERSION.to_string(),
        installed,
        system_info,
    })
}

pub(crate) async fn detect_remote_platform(
    session: &client::Handle<SshClient>,
) -> Result<String, String> {
    let output = exec_command(session, DETECT_PLATFORM_COMMAND, DETECT_TIMEOUT).await?;
    parse_remote_platform(&output.stdout)
}

fn parse_remote_platform(output: &str) -> Result<String, String> {
    let mut lines = output.lines();
    let os_name = lines.next().unwrap_or_default().trim().to_ascii_lowercase();
    let arch = lines.next().unwrap_or_default().trim().to_ascii_lowercase();
    match (os_name.as_str(), arch.as_str()) {
        ("linux", "x86_64") | ("linux", "amd64") => Ok("linux-amd64".to_string()),
        ("linux", "aarch64") | ("linux", "arm64") => Ok("linux-arm64".to_string()),
        _ => Err(format!(
            "Unsupported remote helper platform, only Linux is supported now: os='{}', arch='{}'",
            os_name, arch
        )),
    }
}

#[cfg(all(debug_assertions, not(has_helper)))]
fn helper_binary_for_platform(_: &str) -> Result<&'static [u8], String> {
    Err("开发版缺少远端 helper。请在项目根目录运行 npm run setup 后重新启动桌面端。".into())
}

#[cfg(any(not(debug_assertions), has_helper))]
fn helper_binary_for_platform(platform: &str) -> Result<&'static [u8], String> {
    Ok(match platform {
        "linux-amd64" => include_bytes!("../resources/star-ssh-helper-linux-amd64").as_slice(),
        "linux-arm64" => include_bytes!("../resources/star-ssh-helper-linux-arm64").as_slice(),
        _ => return Err(format!("No bundled helper for platform: {platform}")),
    })
}

async fn ensure_remote_helper(
    session: &client::Handle<SshClient>,
    platform: &str,
    helper_data: &[u8],
) -> Result<bool, InstallHelperError> {
    if is_remote_helper_current(session, platform).await? {
        return Ok(false);
    }

    let sftp = open_sftp(session).await?;
    ensure_remote_dir(&sftp, "/var/lib/star-ssh").await;
    replace_remote_helper(session, &sftp, platform, helper_data).await
}

async fn replace_remote_helper(
    session: &client::Handle<SshClient>,
    sftp: &SftpSession,
    platform: &str,
    helper_data: &[u8],
) -> Result<bool, InstallHelperError> {
    let temp_path = format!(
        "{REMOTE_HELPER_PATH}{HELPER_UPLOAD_SUFFIX}{}",
        uuid::Uuid::new_v4()
    );
    let result = async {
        write_remote_file(sftp, &temp_path, helper_data).await?;
        chmod_remote_file(sftp, &temp_path, 0o700).await?;
        if is_remote_helper_current(session, platform).await? {
            return Ok(false);
        }
        let command = format!(
            "mv -f {} {}",
            shell_escape_arg(&temp_path),
            shell_escape_arg(REMOTE_HELPER_PATH)
        );
        let output = exec_command(session, &command, DETECT_TIMEOUT)
            .await
            .map_err(|error| format!("Could not replace remote helper: {error}"))?;
        if output.exit_status != Some(0) {
            return Err(
                format!("Could not replace remote helper: {}", output.stderr.trim()).into(),
            );
        }
        Ok(true)
    }
    .await;
    if !matches!(&result, Ok(true)) {
        let _ = sftp.remove_file(temp_path).await;
    }
    result
}

pub(crate) fn is_helper_install_entry(name: &str) -> bool {
    let helper_name = REMOTE_HELPER_PATH.rsplit('/').next().unwrap();
    if name == helper_name {
        return true;
    }
    let Some(suffix) = name
        .strip_prefix(helper_name)
        .and_then(|s| s.strip_prefix(HELPER_UPLOAD_SUFFIX))
    else {
        return false;
    };
    uuid::Uuid::parse_str(suffix).is_ok()
}

pub(crate) async fn is_remote_helper_current(
    session: &client::Handle<SshClient>,
    platform: &str,
) -> Result<bool, InstallHelperError> {
    let Ok(version_info) = run_helper_json(session, "version --json", DETECT_TIMEOUT).await else {
        return Ok(false);
    };
    check_remote_helper_version(&version_info, platform)
}

fn check_remote_helper_version(
    version_info: &serde_json::Value,
    platform: &str,
) -> Result<bool, InstallHelperError> {
    let local_schema_version = helper_schema_version();
    let remote_schema_version = version_info
        .get("schemaVersion")
        .and_then(serde_json::Value::as_u64);
    if let Some(remote_schema_version) =
        remote_schema_version.filter(|version| *version > local_schema_version)
    {
        return Err(InstallHelperError::RemoteNewer {
            local_schema_version,
            remote_schema_version,
        });
    }

    let Some((expected_os, expected_arch)) = platform.split_once('-') else {
        return Ok(false);
    };

    Ok(version_info
        .get("version")
        .and_then(serde_json::Value::as_str)
        == Some(HELPER_VERSION)
        && remote_schema_version == Some(local_schema_version)
        && version_info.get("goos").and_then(serde_json::Value::as_str) == Some(expected_os)
        && version_info
            .get("goarch")
            .and_then(serde_json::Value::as_str)
            == Some(expected_arch))
}

fn helper_schema_version() -> u64 {
    HELPER_SCHEMA_VERSION_TEXT
        .trim()
        .parse()
        .expect("invalid helper schema version")
}

pub(crate) async fn run_helper_json(
    session: &client::Handle<SshClient>,
    arguments: &str,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let command = format!("{REMOTE_HELPER_PATH} {arguments}");
    let output = exec_command(session, &command, timeout).await?;
    parse_helper_json(&output)
}

pub(crate) async fn run_helper_json_streaming(
    session: &client::Handle<SshClient>,
    arguments: &str,
    stdin: Option<&str>,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
    mut on_stderr_chunk: impl FnMut(&[u8]),
) -> Result<serde_json::Value, String> {
    let command = format!("{REMOTE_HELPER_PATH} {arguments}");
    let output = exec_command_streaming(
        session,
        &command,
        stdin,
        timeout,
        cancelled,
        &mut on_stderr_chunk,
    )
    .await?;
    parse_helper_json(&output)
}

pub(crate) async fn run_helper_json_cached(
    params: &SshConnectionParams,
    arguments: &str,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let command = format!("{REMOTE_HELPER_PATH} {arguments}");
    let output = exec_command_cached(params, &command, timeout).await?;
    parse_helper_json(&output)
}

fn parse_helper_json(output: &crate::pure_ssh::ExecOutput) -> Result<serde_json::Value, String> {
    if output.exit_status.is_none() {
        return Err("SSH 通道已关闭，未收到退出状态，远端操作结果待核实".into());
    }
    if !output.stdout.trim().is_empty() {
        let payload = json_payload(output.stdout.trim());
        // Successful helper responses may contain full configurations and
        // credentials. Do not echo partial payloads in diagnostics.
        return serde_json::from_str(payload).map_err(|error| {
            format!(
                "无法解析 star-ssh-helper 输出（状态 {:?}，第 {} 行，第 {} 列）",
                output.exit_status,
                error.line(),
                error.column(),
            )
        });
    }

    let stderr = truncate_for_error(&strip_helper_progress(&output.stderr));
    if !stderr.is_empty() {
        return Err(stderr);
    }
    Err(format!(
        "star-ssh-helper failed: status={:?}; stderr={}; stdout={}",
        output.exit_status,
        stderr,
        truncate_for_error(&output.stdout),
    ))
}

const HELPER_PROGRESS_PREFIX: &str = "starssh-progress:";

// SSH packets can split a UTF-8 character. Decode only complete lines.
pub(crate) fn drain_helper_progress<T: serde::de::DeserializeOwned>(
    buffer: &mut Vec<u8>,
) -> Vec<T> {
    let Some(end) = buffer.iter().rposition(|byte| *byte == b'\n') else {
        return Vec::new();
    };
    let events = buffer[..end]
        .split(|byte| *byte == b'\n')
        .filter_map(|line| {
            std::str::from_utf8(line)
                .ok()?
                .trim()
                .strip_prefix(HELPER_PROGRESS_PREFIX)
        })
        .filter_map(|payload| serde_json::from_str(payload).ok())
        .collect();
    buffer.drain(..=end);
    events
}

fn strip_helper_progress(stderr: &str) -> String {
    stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with(HELPER_PROGRESS_PREFIX))
        .collect::<Vec<_>>()
        .join("\n")
}

fn json_payload(text: &str) -> &str {
    let bytes = text.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'{' || *byte == b'[' {
            return text[index..].trim();
        }
    }
    text
}

fn truncate_for_error(value: &str) -> String {
    let value = value.trim();
    const LIMIT: usize = 800;
    if value.len() <= LIMIT {
        return value.to_string();
    }

    let boundary = (0..=LIMIT)
        .rev()
        .find(|i| value.is_char_boundary(*i))
        .unwrap_or(0);
    format!("{}...", &value[..boundary])
}

#[cfg(test)]
mod helper_output_tests {
    use super::{
        check_remote_helper_version, helper_schema_version, strip_helper_progress, HELPER_VERSION,
    };

    #[test]
    fn missing_exit_leaves_an_operation_unconfirmed_even_with_partial_json() {
        for stdout in ["", r#"{"text":"secret"#, r#"{"text":"secret"}"#] {
            let output = crate::pure_ssh::ExecOutput {
                exit_status: None,
                stdout: stdout.into(),
                stderr: "secret".into(),
            };
            let message = super::parse_helper_json(&output).unwrap_err();
            assert!(message.contains("待核实"));
            assert!(!message.contains("secret"));
        }
    }

    #[test]
    fn malformed_output_never_echoes_config_and_errors_allow_unicode() {
        let mut output = crate::pure_ssh::ExecOutput {
            exit_status: Some(0),
            stdout: r#"{"text":"secret-token"} unexpected"#.into(),
            stderr: String::new(),
        };
        let error = super::parse_helper_json(&output).unwrap_err();
        assert!(!error.contains("secret-token"));
        output.stdout.clear();
        output.stderr = "配置".repeat(200);
        assert!(super::parse_helper_json(&output)
            .unwrap_err()
            .starts_with("配置"));
    }

    #[test]
    fn rejects_newer_remote_schema_before_considering_release_or_platform() {
        let local = helper_schema_version();
        let remote = local + 9;
        let info = serde_json::json!({
            "version": "9.0.0",
            "schemaVersion": remote,
            "goos": "linux",
            "goarch": "arm64"
        });
        let error = check_remote_helper_version(&info, "linux-amd64").unwrap_err();
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            serde_json::json!({ "localSchemaVersion": local, "remoteSchemaVersion": remote })
        );
    }

    #[test]
    fn reuses_matching_helper_and_continues_install_for_older_schema() {
        let local = helper_schema_version();
        let mut info = serde_json::json!({
            "version": HELPER_VERSION,
            "schemaVersion": local,
            "goos": "linux",
            "goarch": "amd64"
        });
        assert!(check_remote_helper_version(&info, "linux-amd64").unwrap());
        assert!(!check_remote_helper_version(&info, "linux-arm64").unwrap());
        info["schemaVersion"] = serde_json::json!(local - 1);
        assert!(!check_remote_helper_version(&info, "linux-amd64").unwrap());
    }

    #[test]
    fn strips_progress_lines_and_keeps_the_real_error() {
        let stderr = "\
starssh-progress:{\"detail\":\"远端 helper 已开始执行 issue-public\",\"step\":\"lock\",\"title\":\"启动申请进程\"}\n\
starssh-progress:{\"detail\":\"正在向 Let's Encrypt 创建订单\",\"step\":\"create-order\",\"title\":\"创建证书订单\"}\n\
create ACME order: acme: no more retries for https://acme-v02.api.letsencrypt.org/acme/new-order; tried 1 time(s)\n";
        assert_eq!(
            strip_helper_progress(stderr),
            "create ACME order: acme: no more retries for https://acme-v02.api.letsencrypt.org/acme/new-order; tried 1 time(s)"
        );
    }
}

pub(crate) fn shell_escape_arg(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub(crate) async fn ensure_remote_dir(sftp: &SftpSession, path: &str) {
    let _ = sftp.create_dir(path.to_string()).await;
}

pub(crate) async fn write_remote_file(
    sftp: &SftpSession,
    path: &str,
    data: &[u8],
) -> Result<(), String> {
    write_remote_file_with_progress(sftp, path, data, |_| {}).await
}

pub(crate) async fn write_remote_file_with_progress(
    sftp: &SftpSession,
    path: &str,
    data: &[u8],
    mut on_write: impl FnMut(usize),
) -> Result<(), String> {
    let mut file = sftp
        .open_with_flags(
            path.to_string(),
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await
        .map_err(|error| format!("Could not open remote file for writing: {error}"))?;
    let mut sent = 0;
    for chunk in data.chunks(256 * 1024) {
        file.write_all(chunk)
            .await
            .map_err(|error| format!("Could not write remote file: {error}"))?;
        sent += chunk.len();
        on_write(sent);
    }
    file.flush()
        .await
        .map_err(|error| format!("Could not flush remote file: {error}"))?;
    file.shutdown()
        .await
        .map_err(|error| format!("Could not close remote file: {error}"))
}

pub(crate) async fn chmod_remote_file(
    sftp: &SftpSession,
    path: &str,
    mode: u32,
) -> Result<(), String> {
    let mut last_error = None;
    for _ in 0..5 {
        let mut metadata = FileAttributes::empty();
        metadata.permissions = Some(mode);
        match sftp.set_metadata(path.to_string(), metadata).await {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                sleep(Duration::from_millis(80)).await;
            }
        }
    }
    Err(format!(
        "Could not chmod remote file: {}",
        last_error
            .map(|error| error.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    ))
}
