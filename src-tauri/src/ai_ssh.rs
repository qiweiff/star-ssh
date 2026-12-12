use crate::{
    local_ipc::write_private_file,
    models::{ConnectionConfig, SavedConnection},
    paths::{ensure_data_dir, sanitize_file_segment},
    pure_ssh::SshConnectionParams,
    saved_connections::{ensure_named_connection_group, list_group_connections, read_connection_file},
};
use rmcp::schemars::JsonSchema;
use russh::{ChannelMsg, Sig};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;
use uuid::Uuid;

pub(crate) const CONNECTION_IDS_FILE: &str = "_ai_connection_ids.json";
const EXECUTIONS_DIR: &str = "ai-executions";
static CONNECTION_ID_UPDATES: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiConnectionIdRecord {
    pub(crate) id: String,
    pub(crate) connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) group: Option<String>,
    pub(crate) label: String,
    pub(crate) enabled: bool,
    pub(crate) created_at: u64,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiGroupServers {
    pub(crate) group: String,
    pub(crate) servers: Vec<AiGroupServer>,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiGroupServer {
    pub(crate) server_id: String,
    pub(crate) name: String,
    pub(crate) notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AiExecutionStatus {
    /// 后台执行任务已经创建，尚未开始连接。
    Starting,
    /// 正在建立或复用 SSH transport，期间可能等待用户在 StarSSH 输入 OTP。
    Connecting,
    /// SSH 已连接，正在等待共享会话的并发 channel 名额。
    Queued,
    /// 远端指令正在执行。
    Running,
    /// 终止请求已经提交，但远端指令不一定已经停止。
    Cancelling,
    /// 远端返回退出码 0。
    Succeeded,
    /// SSH channel 已关闭，但服务器没有返回退出码，无法确认执行结果。
    CompletedUnknown,
    /// 连接、认证、启动指令失败，或远端返回非零退出码。
    Failed,
    /// 取消请求已处理且 SSH 执行 channel 已关闭，不保证远端进程已经停止。
    Cancelled,
    /// 本地因超过 timeoutSeconds 停止等待并关闭 SSH channel，不保证远端进程已经停止。
    TimedOut,
}

impl AiExecutionStatus {
    fn is_active(&self) -> bool {
        matches!(
            self,
            Self::Starting | Self::Connecting | Self::Queued | Self::Running | Self::Cancelling
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiExecutionRecord {
    #[schemars(description = "ssh_exec 返回的执行 ID，用于查询状态或请求终止")]
    pub(crate) execution_id: String,
    #[schemars(description = "发起任务时使用的 StarSSH AI 连接 ID")]
    pub(crate) id: String,
    #[schemars(description = "AI 连接 ID 映射到的 StarSSH 保存连接 ID")]
    pub(crate) connection_id: String,
    #[schemars(description = "提交给远端 SSH exec channel 的完整非交互式指令")]
    pub(crate) command: String,
    #[schemars(
        description = "任务当前状态；completed_unknown 表示 channel 已关闭但未收到服务器退出码"
    )]
    pub(crate) status: AiExecutionStatus,
    #[schemars(description = "服务器返回的退出码；仅收到 SSH ExitStatus 时存在")]
    pub(crate) exit_code: Option<u32>,
    #[schemars(description = "可选错误信息；远端返回非零退出码时可能仅有 exitCode，此字段为空")]
    pub(crate) error: Option<String>,
    #[schemars(description = "任务创建时间，Unix 毫秒时间戳")]
    pub(crate) created_at: u64,
    #[schemars(description = "任务开始连接的时间，Unix 毫秒时间戳")]
    pub(crate) started_at: Option<u64>,
    #[schemars(description = "任务进入终态的时间，Unix 毫秒时间戳")]
    pub(crate) finished_at: Option<u64>,
    #[schemars(description = "承载后台任务的本机进程 ID")]
    pub(crate) worker_pid: Option<u32>,
    #[schemars(description = "MCP 服务所在机器上的本地输出目录，不是远端服务器路径")]
    pub(crate) output_directory: String,
    #[schemars(
        description = "MCP 服务所在机器上的本地输出文件；标准输出和标准错误合并写入此文件，不是远端路径"
    )]
    pub(crate) output_path: String,
    #[schemars(description = "MCP 服务所在机器上持续更新的任务状态 JSON 文件，不是远端路径")]
    pub(crate) status_path: String,
    #[serde(default)]
    #[schemars(description = "当前输出文件大小，单位为字节")]
    pub(crate) output_bytes: u64,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiExecutionListResult {
    #[schemars(description = "指定 StarSSH AI 连接 ID 当前仍处于活动状态的后台 SSH 指令列表")]
    pub(crate) executions: Vec<AiExecutionRecord>,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiExecutionTerminateResult {
    #[schemars(description = "请求终止的执行 ID")]
    pub(crate) execution_id: String,
    #[schemars(description = "返回 cancelling 仅表示终止请求已提交，不代表远端指令已经停止")]
    pub(crate) status: AiExecutionStatus,
    #[schemars(description = "终止请求的提交结果")]
    pub(crate) message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiSshSessionStatus {
    #[schemars(description = "StarSSH AI 连接 ID")]
    pub(crate) id: String,
    #[schemars(description = "AI 连接 ID 映射到的 StarSSH 保存连接 ID")]
    pub(crate) connection_id: String,
    #[schemars(description = "本地 SSH 服务是否持有可复用的已认证远端连接")]
    pub(crate) connected: bool,
    #[schemars(description = "当前共享连接上活动的 AI 通道数")]
    pub(crate) active_channels: usize,
    #[schemars(description = "共享连接允许的最大并发 AI 通道数")]
    pub(crate) max_channels: usize,
    #[schemars(
        description = "共享连接空闲过期时间，Unix 毫秒时间戳；连接尚未建立或仍被桌面或 AI 使用时为空"
    )]
    pub(crate) idle_expires_at: Option<u64>,
    #[schemars(description = "会话状态的人类可读说明")]
    pub(crate) message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(description = "本机 SSH 网关信息，用于系统 ssh/scp")]
    pub(crate) gateway: Option<crate::mcp_ssh_gateway::AiSshGatewayInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerRequest {
    id: String,
    connection_id: String,
    command: String,
    timeout_seconds: u64,
}

struct ExecutionPaths {
    directory: PathBuf,
    metadata_directory: PathBuf,
    request: PathBuf,
    output: PathBuf,
    status: PathBuf,
    cancel: PathBuf,
}

enum WorkerOutcome {
    Completed(Option<u32>),
    Cancelled,
    TimedOut,
}

pub(crate) fn list_connection_ids(data_dir: &Path) -> Result<Vec<AiConnectionIdRecord>, String> {
    let path = data_dir.join(CONNECTION_IDS_FILE);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let mut records: Vec<AiConnectionIdRecord> = read_json(&path)?;
    records.sort_by_key(|record| std::cmp::Reverse(record.created_at));
    Ok(records)
}

pub(crate) fn create_connection_id(
    data_dir: &Path,
    connection_id: String,
    label: String,
) -> Result<AiConnectionIdRecord, String> {
    let _lock = lock_connection_id_updates()?;
    let connection = load_connection(data_dir, &connection_id)?;
    create_id(data_dir, connection_id, None, &label, connection.name)
}

pub(crate) fn create_group_id(
    data_dir: &Path,
    group: String,
    label: String,
) -> Result<AiConnectionIdRecord, String> {
    let _lock = lock_connection_id_updates()?;
    ensure_named_connection_group(data_dir, &group)?;
    create_id(data_dir, String::new(), Some(group.clone()), &label, group)
}

pub(crate) fn lock_connection_id_updates() -> Result<MutexGuard<'static, ()>, String> {
    CONNECTION_ID_UPDATES
        .lock()
        .map_err(|_| "Could not lock AI connection ID updates".to_string())
}

fn create_id(
    data_dir: &Path,
    connection_id: String,
    group: Option<String>,
    label: &str,
    default_label: String,
) -> Result<AiConnectionIdRecord, String> {
    let mut records = list_connection_ids(data_dir)?;
    let prefix = if group.is_some() {
        "starssh-group"
    } else {
        "starssh"
    };
    let id = loop {
        let candidate = format!("{prefix}-{}", &Uuid::new_v4().simple().to_string()[..12]);
        if records.iter().all(|record| record.id != candidate) {
            break candidate;
        }
    };
    let record = AiConnectionIdRecord {
        id,
        connection_id,
        group,
        label: if label.trim().is_empty() {
            default_label
        } else {
            label.trim().to_string()
        },
        enabled: true,
        created_at: now_millis(),
    };
    records.push(record.clone());
    write_connection_ids(data_dir, &records)?;
    Ok(record)
}

pub(crate) fn set_connection_id_enabled(
    data_dir: &Path,
    id: &str,
    enabled: bool,
) -> Result<AiConnectionIdRecord, String> {
    let _lock = lock_connection_id_updates()?;
    let mut records = list_connection_ids(data_dir)?;
    let record = records
        .iter_mut()
        .find(|record| record.id == id)
        .ok_or_else(|| "AI connection ID not found".to_string())?;
    record.enabled = enabled;
    let updated = record.clone();
    write_connection_ids(data_dir, &records)?;
    Ok(updated)
}

pub(crate) fn delete_connection_id(data_dir: &Path, id: &str) -> Result<(), String> {
    let _lock = lock_connection_id_updates()?;
    let mut records = list_connection_ids(data_dir)?;
    let original_len = records.len();
    records.retain(|record| record.id != id);
    if records.len() == original_len {
        return Err("AI connection ID not found".to_string());
    }
    write_connection_ids(data_dir, &records)
}

pub(crate) fn list_executions(
    data_dir: &Path,
    running_only: bool,
) -> Result<AiExecutionListResult, String> {
    let root = executions_dir(data_dir);
    if !root.exists() {
        return Ok(AiExecutionListResult {
            executions: Vec::new(),
        });
    }

    let mut executions = Vec::new();
    for id_entry in
        fs::read_dir(&root).map_err(|error| format!("Could not read execution folder: {error}"))?
    {
        let id_entry = match id_entry {
            Ok(entry) if entry.path().is_dir() => entry,
            _ => continue,
        };
        let files = match fs::read_dir(id_entry.path().join(".star-ssh")) {
            Ok(files) => files,
            Err(_) => continue,
        };
        for file in files.flatten() {
            let path = file.path();
            if !path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".status.json"))
            {
                continue;
            }
            let mut record: AiExecutionRecord = match read_json(&path) {
                Ok(record) => record,
                Err(_) => continue,
            };
            if running_only && !record.status.is_active() {
                continue;
            }
            record.output_bytes = fs::metadata(&record.output_path)
                .map(|metadata| metadata.len())
                .unwrap_or_default();
            executions.push(record);
        }
    }
    executions.sort_by_key(|record| std::cmp::Reverse(record.created_at));
    Ok(AiExecutionListResult { executions })
}

#[cfg(test)]
pub(crate) fn list_active_executions_for_id(
    data_dir: &Path,
    id: &str,
) -> Result<AiExecutionListResult, String> {
    let _ = resolve_connection_id(data_dir, id)?;
    let mut result = list_executions(data_dir, true)?;
    result.executions.retain(|record| record.id == id);
    Ok(result)
}

#[cfg(test)]
pub(crate) fn get_execution_status(
    data_dir: &Path,
    execution_id: &str,
) -> Result<AiExecutionRecord, String> {
    let (mut record, _) = find_execution(data_dir, execution_id)?;
    record.output_bytes = fs::metadata(&record.output_path)
        .map(|metadata| metadata.len())
        .unwrap_or_default();
    Ok(record)
}

pub(crate) fn terminate_execution(
    data_dir: &Path,
    execution_id: &str,
) -> Result<AiExecutionTerminateResult, String> {
    let (record, paths) = find_execution(data_dir, execution_id)?;
    if !record.status.is_active() {
        return Ok(AiExecutionTerminateResult {
            execution_id: execution_id.to_string(),
            status: record.status,
            message: "指令已结束".to_string(),
        });
    }
    fs::write(paths.cancel, b"cancel")
        .map_err(|error| format!("Could not request execution termination: {error}"))?;
    Ok(AiExecutionTerminateResult {
        execution_id: execution_id.to_string(),
        status: AiExecutionStatus::Cancelling,
        message: "已请求终止指令".to_string(),
    })
}

pub(crate) fn delete_execution(data_dir: &Path, execution_id: &str) -> Result<(), String> {
    let (record, paths) = find_execution(data_dir, execution_id)?;
    if record.status.is_active() {
        return Err("Cannot delete a running execution; terminate it first".to_string());
    }
    for path in [paths.request, paths.output, paths.status, paths.cancel] {
        if path.exists() {
            fs::remove_file(&path)
                .map_err(|error| format!("Could not delete {}: {error}", path.display()))?;
        }
    }
    if paths
        .metadata_directory
        .read_dir()
        .map(|mut entries| entries.next().is_none())
        .unwrap_or(false)
    {
        let _ = fs::remove_dir(&paths.metadata_directory);
    }
    if paths
        .directory
        .read_dir()
        .map(|mut entries| entries.next().is_none())
        .unwrap_or(false)
    {
        let _ = fs::remove_dir(paths.directory);
    }
    Ok(())
}

pub(crate) fn reveal_execution(data_dir: &Path, execution_id: &str) -> Result<(), String> {
    let (_, paths) = find_execution(data_dir, execution_id)?;
    if !paths.output.exists() {
        return Err("Execution output file does not exist".to_string());
    }
    reveal_path(&paths.output)
}

pub(crate) async fn run_worker(
    data_dir: PathBuf,
    id: String,
    execution_id: String,
) -> Result<(), String> {
    let paths = execution_paths(&data_dir, &id, &execution_id)?;
    let request: WorkerRequest = read_json(&paths.request)?;
    let mut record: AiExecutionRecord = read_json(&paths.status)?;
    record.worker_pid = Some(std::process::id());
    record.started_at = Some(now_millis());
    record.status = AiExecutionStatus::Connecting;
    write_json(&paths.status, &record)?;

    let mut output = OpenOptions::new()
        .append(true)
        .open(&paths.output)
        .map_err(|error| format!("Could not open execution output: {error}"))?;
    let result = run_remote_command(&data_dir, &paths, &request, &mut record, &mut output).await;

    match result {
        Ok(WorkerOutcome::Completed(Some(exit_code))) => {
            record.exit_code = Some(exit_code);
            record.status = if exit_code == 0 {
                AiExecutionStatus::Succeeded
            } else {
                AiExecutionStatus::Failed
            };
        }
        Ok(WorkerOutcome::Completed(None)) => {
            let message = "远端通道已关闭，但 SSH 服务端没有返回退出码";
            record.status = AiExecutionStatus::CompletedUnknown;
            record.error = Some(message.to_string());
            let _ = writeln!(output, "\n[star-ssh] {message}");
        }
        Ok(WorkerOutcome::Cancelled) => {
            record.status = AiExecutionStatus::Cancelled;
            let _ = writeln!(
                output,
                "\n[star-ssh] 已处理取消请求并关闭 SSH channel；未确认远端进程已经停止"
            );
        }
        Ok(WorkerOutcome::TimedOut) => {
            record.status = AiExecutionStatus::TimedOut;
            let _ = writeln!(
                output,
                "\n[star-ssh] 本地等待超时并已关闭 SSH channel；未确认远端进程已经停止"
            );
        }
        Err(error) => {
            record.status = AiExecutionStatus::Failed;
            record.error = Some(error.clone());
            let _ = writeln!(output, "\n[star-ssh] {error}");
        }
    }
    let _ = output.flush();
    record.finished_at = Some(now_millis());
    record.output_bytes = output
        .metadata()
        .map(|metadata| metadata.len())
        .unwrap_or_default();
    write_json(&paths.status, &record)
}

async fn run_remote_command(
    data_dir: &Path,
    paths: &ExecutionPaths,
    request: &WorkerRequest,
    record: &mut AiExecutionRecord,
    output: &mut File,
) -> Result<WorkerOutcome, String> {
    let access = validate_connection_id(data_dir, &record.id)?;
    if access.connection_id != request.connection_id {
        return Err("AI execution connection settings changed".to_string());
    }
    let connect = crate::ssh_service::connect_worker(data_dir, &record.id, request.command.clone());
    tokio::pin!(connect);
    let mut connect_cancel_poll = tokio::time::interval(Duration::from_millis(200));
    let session = loop {
        tokio::select! {
            result = &mut connect => break result?,
            _ = connect_cancel_poll.tick() => {
                if paths.cancel.exists() {
                    return Ok(WorkerOutcome::Cancelled);
                }
            }
        }
    };
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|error| format!("Could not open SSH execution channel: {error}"))?;
    channel
        .exec(true, request.command.as_bytes().to_vec())
        .await
        .map_err(|error| format!("Could not execute remote command: {error}"))?;

    record.status = AiExecutionStatus::Running;
    write_json(&paths.status, record)?;

    let mut cancel_poll = tokio::time::interval(Duration::from_millis(200));
    let timeout = if request.timeout_seconds == 0 {
        Duration::from_secs(365 * 24 * 60 * 60)
    } else {
        Duration::from_secs(request.timeout_seconds)
    };
    let timeout_sleep = tokio::time::sleep(timeout);
    tokio::pin!(timeout_sleep);
    let mut exit_status = None;

    let outcome = loop {
        tokio::select! {
            message = channel.wait() => {
                match message {
                    Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                        output
                            .write_all(&data)
                            .map_err(|error| format!("Could not write execution output: {error}"))?;
                        output
                            .flush()
                            .map_err(|error| format!("Could not flush execution output: {error}"))?;
                    }
                    Some(message) => {
                        if update_command_completion(&message, &mut exit_status) {
                            break WorkerOutcome::Completed(exit_status);
                        }
                    }
                    None => {
                        break WorkerOutcome::Completed(exit_status);
                    }
                }
            }
            _ = cancel_poll.tick() => {
                if paths.cancel.exists() {
                    record.status = AiExecutionStatus::Cancelling;
                    let _ = write_json(&paths.status, record);
                    let _ = channel.signal(Sig::TERM).await;
                    let _ = channel.eof().await;
                    let _ = channel.close().await;
                    break WorkerOutcome::Cancelled;
                }
            }
            _ = &mut timeout_sleep => {
                let _ = channel.signal(Sig::TERM).await;
                let _ = channel.eof().await;
                let _ = channel.close().await;
                break WorkerOutcome::TimedOut;
            }
        }
    };

    Ok(outcome)
}

fn update_command_completion(message: &ChannelMsg, exit_status: &mut Option<u32>) -> bool {
    match message {
        ChannelMsg::ExitStatus {
            exit_status: status,
        } => {
            *exit_status = Some(*status);
            false
        }
        ChannelMsg::Eof => false,
        ChannelMsg::Close => true,
        _ => false,
    }
}

pub(crate) fn validate_connection_id(
    data_dir: &Path,
    id: &str,
) -> Result<AiConnectionIdRecord, String> {
    resolve_ssh_target(data_dir, id).map(|(access, _)| access)
}

fn resolve_connection_id(data_dir: &Path, id: &str) -> Result<AiConnectionIdRecord, String> {
    let record = list_connection_ids(data_dir)?
        .into_iter()
        .find(|record| record.id == id)
        .ok_or_else(|| "AI connection ID not found".to_string())?;
    if !record.enabled {
        return Err("AI connection ID is disabled".to_string());
    }
    Ok(record)
}

pub(crate) fn list_group_servers(data_dir: &Path, id: &str) -> Result<AiGroupServers, String> {
    let profile = crate::config_sync::configuration_dir(data_dir)?;
    let data_dir = profile.as_path();
    let group = resolve_connection_id(data_dir, id)?
        .group
        .ok_or_else(|| "This AI connection ID refers to a single server".to_string())?;
    let servers = list_group_connections(data_dir, &group)?
        .into_iter()
        .map(|connection| AiGroupServer {
            server_id: connection.id,
            name: connection.name,
            notes: connection.notes,
        })
        .collect();
    Ok(AiGroupServers { group, servers })
}

pub(crate) fn ssh_target_id(id: String, server_id: Option<&str>) -> Result<String, String> {
    if id.contains('.') {
        return Err("Use the AI connection ID in id and the selected server ID in serverId".into());
    }
    match server_id {
        Some(server_id) => {
            validate_id(server_id, "server ID")?;
            Ok(format!("{id}.{server_id}"))
        }
        None => Ok(id),
    }
}

fn resolve_ssh_target(
    data_dir: &Path,
    id: &str,
) -> Result<(AiConnectionIdRecord, SavedConnection), String> {
    let profile = crate::config_sync::configuration_dir(data_dir)?;
    let data_dir = profile.as_path();
    // The gateway username carries both selectors so every channel can recheck membership.
    let (access_id, server_id) = id
        .split_once('.')
        .map_or((id, None), |(access_id, server_id)| {
            (access_id, Some(server_id))
        });
    let mut access = resolve_connection_id(data_dir, access_id)?;
    let connection = match (access.group.as_deref(), server_id) {
        (Some(group), Some(server_id)) => {
            let connection = load_connection(data_dir, server_id)
                .ok()
                .filter(|connection| connection.group == group)
                .ok_or_else(|| {
                    "The selected server is not in this AI connection group".to_string()
                })?;
            access.connection_id = connection.id.clone();
            connection
        }
        (Some(_), None) => {
            return Err("Call ssh_group_list and provide a serverId for this group ID".into())
        }
        (None, Some(_)) => {
            return Err("This AI connection ID refers to a single server; omit serverId".into())
        }
        (None, None) => load_connection(data_dir, &access.connection_id)?,
    };
    Ok((access, connection))
}

fn load_connection(data_dir: &Path, connection_id: &str) -> Result<SavedConnection, String> {
    let safe_id = sanitize_file_segment(connection_id);
    if safe_id.is_empty() || safe_id != connection_id {
        return Err("Invalid saved connection ID".to_string());
    }
    let connection = read_connection_file(data_dir, &safe_id)?
        .ok_or_else(|| format!("Could not find saved connection {connection_id}"))?;
    if connection.id != connection_id {
        return Err("Saved connection ID does not match the requested ID".to_string());
    }
    Ok(connection)
}

pub(crate) fn ai_connection_params(
    data_dir: &Path,
    id: &str,
) -> Result<(AiConnectionIdRecord, SshConnectionParams), String> {
    let (access, connection) = resolve_ssh_target(data_dir, id)?;
    Ok((
        access,
        SshConnectionParams::from(&connection_config(connection)),
    ))
}

fn connection_config(connection: SavedConnection) -> ConnectionConfig {
    ConnectionConfig {
        id: Some(connection.id),
        host: connection.host,
        port: connection.port,
        username: connection.username,
        auth_type: connection.auth_type,
        password: connection.password,
        private_key: connection.private_key,
        private_key_passphrase: connection.private_key_passphrase,
        totp_secret: connection.totp_secret,
        enable_x11_forwarding: connection.enable_x11_forwarding,
        x11_display: connection.x11_display,
    }
}

fn write_connection_ids(data_dir: &Path, records: &[AiConnectionIdRecord]) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(records)
        .map_err(|error| format!("Could not serialize AI connection IDs: {error}"))?;
    write_private_file(&data_dir.join(CONNECTION_IDS_FILE), &content)
        .map_err(|error| format!("Could not write AI connection IDs: {error}"))
}

fn executions_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(EXECUTIONS_DIR)
}

fn id_output_dir(data_dir: &Path, id: &str) -> Result<PathBuf, String> {
    validate_id(id, "AI connection ID")?;
    Ok(executions_dir(data_dir).join(id))
}

fn execution_paths(
    data_dir: &Path,
    id: &str,
    execution_id: &str,
) -> Result<ExecutionPaths, String> {
    validate_id(execution_id, "execution ID")?;
    let directory = id_output_dir(data_dir, id)?;
    let metadata_directory = directory.join(".star-ssh");
    Ok(ExecutionPaths {
        request: metadata_directory.join(format!("{execution_id}.request.json")),
        output: directory.join(format!("{execution_id}.log")),
        status: metadata_directory.join(format!("{execution_id}.status.json")),
        cancel: metadata_directory.join(format!("{execution_id}.cancel")),
        metadata_directory,
        directory,
    })
}

fn find_execution(
    data_dir: &Path,
    execution_id: &str,
) -> Result<(AiExecutionRecord, ExecutionPaths), String> {
    validate_id(execution_id, "execution ID")?;
    let result = list_executions(data_dir, false)?
        .executions
        .into_iter()
        .find(|record| record.execution_id == execution_id)
        .ok_or_else(|| "SSH execution not found".to_string())?;
    let paths = execution_paths(data_dir, &result.id, execution_id)?;
    Ok((result, paths))
}

fn validate_id(id: &str, label: &str) -> Result<(), String> {
    let safe_id = sanitize_file_segment(id);
    if safe_id.is_empty() || safe_id != id {
        return Err(format!("Invalid {label}"));
    }
    Ok(())
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<T, String> {
    let content = fs::read_to_string(path)
        .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    serde_json::from_str(&content)
        .map_err(|error| format!("Could not parse {}: {error}", path.display()))
}

fn write_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> Result<(), String> {
    let content = serde_json::to_string_pretty(value)
        .map_err(|error| format!("Could not serialize {}: {error}", path.display()))?;
    fs::write(path, content).map_err(|error| format!("Could not write {}: {error}", path.display()))
}

fn display_path(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

fn reveal_path(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(format!("/select,{}", path.display()))
            .spawn()
            .map_err(|error| format!("Could not open Explorer: {error}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("-R")
            .arg(path)
            .spawn()
            .map_err(|error| format!("Could not reveal output file: {error}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = path.parent().unwrap_or(path);
        Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .map_err(|error| format!("Could not open output folder: {error}"))?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn get_ai_mcp_config(app: AppHandle) -> Result<String, String> {
    let executable = std::env::current_exe()
        .map_err(|error| format!("Could not resolve StarSSH executable: {error}"))?;
    let data_dir = ensure_data_dir(&app)?;
    serde_json::to_string_pretty(&json!({
        "mcpServers": {
            "star-ssh": {
                "command": display_path(&executable),
                "args": ["mcp", "--data-dir", display_path(&data_dir)]
            }
        }
    }))
    .map_err(|error| format!("Could not serialize MCP configuration: {error}"))
}

#[tauri::command]
pub(crate) fn list_ai_connection_ids(app: AppHandle) -> Result<Vec<AiConnectionIdRecord>, String> {
    list_connection_ids(&crate::config_sync::ensure_configuration_dir(&app)?)
}

#[tauri::command]
pub(crate) fn create_ai_connection_id(
    app: AppHandle,
    connection_id: String,
    label: String,
) -> Result<AiConnectionIdRecord, String> {
    create_connection_id(&crate::config_sync::ensure_configuration_dir(&app)?, connection_id, label)
}

#[tauri::command]
pub(crate) fn create_ai_group_id(
    app: AppHandle,
    group: String,
    label: String,
) -> Result<AiConnectionIdRecord, String> {
    create_group_id(&crate::config_sync::ensure_configuration_dir(&app)?, group, label)
}

#[tauri::command]
pub(crate) fn set_ai_connection_id_enabled(
    app: AppHandle,
    id: String,
    enabled: bool,
) -> Result<AiConnectionIdRecord, String> {
    set_connection_id_enabled(&crate::config_sync::ensure_configuration_dir(&app)?, &id, enabled)
}

#[tauri::command]
pub(crate) fn delete_ai_connection_id(app: AppHandle, id: String) -> Result<(), String> {
    delete_connection_id(&crate::config_sync::ensure_configuration_dir(&app)?, &id)
}

#[tauri::command]
pub(crate) fn list_ai_ssh_executions(app: AppHandle) -> Result<Vec<AiExecutionRecord>, String> {
    Ok(list_executions(&ensure_data_dir(&app)?, false)?.executions)
}

#[tauri::command]
pub(crate) fn terminate_ai_ssh_execution(
    app: AppHandle,
    execution_id: String,
) -> Result<AiExecutionTerminateResult, String> {
    terminate_execution(&ensure_data_dir(&app)?, &execution_id)
}

#[tauri::command]
pub(crate) fn delete_ai_ssh_execution(app: AppHandle, execution_id: String) -> Result<(), String> {
    delete_execution(&ensure_data_dir(&app)?, &execution_id)
}

#[tauri::command]
pub(crate) fn reveal_ai_ssh_execution(app: AppHandle, execution_id: String) -> Result<(), String> {
    reveal_execution(&ensure_data_dir(&app)?, &execution_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_data_dir() -> PathBuf {
        std::env::temp_dir().join(format!("star-ssh-ai-test-{}", Uuid::new_v4()))
    }

    fn write_test_connection(data_dir: &Path, id: &str) {
        fs::create_dir_all(data_dir).unwrap();
        write_test_connection_file(
            &data_dir.join(format!("{id}.json")),
            &SavedConnection {
                id: id.to_string(),
                name: "测试服务器".to_string(),
                host: "127.0.0.1".to_string(),
                port: 22,
                username: "tester".to_string(),
                auth_type: "password".to_string(),
                password: "secret".to_string(),
                private_key: String::new(),
                private_key_passphrase: None,
                totp_secret: None,
                auto_load_file_manager: false,
                install_star_ssh_helper: false,
                enable_x11_forwarding: false,
                x11_display: "localhost:0".to_string(),
                group: String::new(),
                order: 0,
                notes: String::new(),
                created_at: 0,
                updated_at: 0,
            },
        );
    }

    fn write_test_connection_file(path: &Path, connection: &SavedConnection) {
        crate::connection_file::write(path, &serde_json::to_vec(connection).unwrap()).unwrap();
    }

    fn write_test_execution(
        data_dir: &Path,
        id: &str,
        execution_id: &str,
        status: AiExecutionStatus,
    ) {
        let paths = execution_paths(data_dir, id, execution_id).unwrap();
        fs::create_dir_all(&paths.metadata_directory).unwrap();
        File::create(&paths.output).unwrap();
        write_json(
            &paths.status,
            &AiExecutionRecord {
                execution_id: execution_id.to_string(),
                id: id.to_string(),
                connection_id: "conn-test".to_string(),
                command: "true".to_string(),
                status,
                exit_code: None,
                error: None,
                created_at: 1,
                started_at: None,
                finished_at: None,
                worker_pid: None,
                output_directory: display_path(&paths.directory),
                output_path: display_path(&paths.output),
                status_path: display_path(&paths.status),
                output_bytes: 0,
            },
        )
        .unwrap();
    }

    #[test]
    fn manages_multiple_connection_ids() {
        let data_dir = test_data_dir();
        write_test_connection(&data_dir, "conn-test");
        let legacy_id = "ssh-a1b2c3d4e5f6";
        write_connection_ids(
            &data_dir,
            &[AiConnectionIdRecord {
                id: legacy_id.to_string(),
                connection_id: "conn-test".to_string(),
                group: None,
                label: "旧连接 ID".to_string(),
                enabled: true,
                created_at: 0,
            }],
        )
        .unwrap();

        let first = create_connection_id(&data_dir, "conn-test".to_string(), String::new())
            .expect("first ID");
        let second =
            create_connection_id(&data_dir, "conn-test".to_string(), "另一个用途".to_string())
                .expect("second ID");
        assert_ne!(first.id, second.id);
        for id in [&first.id, &second.id] {
            let suffix = id.strip_prefix("starssh-").expect("new ID prefix");
            assert_eq!(suffix.len(), 12);
            assert!(suffix.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
        assert_eq!(list_connection_ids(&data_dir).unwrap().len(), 3);

        let disabled = set_connection_id_enabled(&data_dir, &first.id, false).unwrap();
        assert!(!disabled.enabled);
        assert!(resolve_connection_id(&data_dir, &first.id).is_err());

        delete_connection_id(&data_dir, &first.id).unwrap();
        assert_eq!(list_connection_ids(&data_dir).unwrap().len(), 2);
        let (legacy, _) = ai_connection_params(&data_dir, legacy_id).unwrap();
        assert_eq!(legacy.id, legacy_id);
        assert_eq!(legacy.connection_id, "conn-test");
        let _ = fs::remove_dir_all(data_dir);
    }

    #[test]
    fn group_id_lists_only_its_servers_and_checks_current_membership() {
        let data_dir = test_data_dir();
        for (id, group, order) in [
            ("first", "应用", 2),
            ("second", "应用", 1),
            ("outside", "其他", 0),
        ] {
            write_test_connection(&data_dir, id);
            let path = data_dir.join(format!("{id}.json"));
            let mut connection = read_connection_file(&data_dir, id).unwrap().unwrap();
            connection.group = group.to_string();
            connection.order = order;
            connection.notes = format!("{id} 的备注");
            write_test_connection_file(&path, &connection);
        }

        assert!(create_group_id(&data_dir, "不存在".into(), String::new()).is_err());
        let group = create_group_id(&data_dir, "应用".into(), String::new()).unwrap();
        assert!(group.id.starts_with("starssh-group-"));
        let listed =
            serde_json::to_value(list_group_servers(&data_dir, &group.id).unwrap()).unwrap();
        assert_eq!(
            listed,
            json!({
                "group": "应用",
                "servers": [
                    { "serverId": "second", "name": "测试服务器", "notes": "second 的备注" },
                    { "serverId": "first", "name": "测试服务器", "notes": "first 的备注" }
                ]
            })
        );

        let first = ssh_target_id(group.id.clone(), Some("first")).unwrap();
        let outside = ssh_target_id(group.id.clone(), Some("outside")).unwrap();
        assert_eq!(
            validate_connection_id(&data_dir, &first)
                .unwrap()
                .connection_id,
            "first"
        );
        assert!(validate_connection_id(&data_dir, &outside).is_err());
        assert!(validate_connection_id(&data_dir, &group.id).is_err());

        let path = data_dir.join("first.json");
        let mut moved = read_connection_file(&data_dir, "first").unwrap().unwrap();
        moved.group = "其他".to_string();
        write_test_connection_file(&path, &moved);
        assert!(ai_connection_params(&data_dir, &first).is_err());
        assert_eq!(
            list_group_servers(&data_dir, &group.id)
                .unwrap()
                .servers
                .len(),
            1
        );

        set_connection_id_enabled(&data_dir, &group.id, false).unwrap();
        assert!(list_group_servers(&data_dir, &group.id).is_err());
        let second = ssh_target_id(group.id.clone(), Some("second")).unwrap();
        assert!(validate_connection_id(&data_dir, &second).is_err());
        let _ = fs::remove_dir_all(data_dir);
    }

    #[test]
    fn active_execution_list_is_scoped_to_enabled_ai_connection_id() {
        let data_dir = test_data_dir();
        write_test_connection(&data_dir, "conn-test");
        let first =
            create_connection_id(&data_dir, "conn-test".to_string(), "first".to_string()).unwrap();
        let second =
            create_connection_id(&data_dir, "conn-test".to_string(), "second".to_string()).unwrap();
        write_test_execution(
            &data_dir,
            &first.id,
            "exec-first",
            AiExecutionStatus::Running,
        );
        write_test_execution(
            &data_dir,
            &first.id,
            "exec-finished",
            AiExecutionStatus::Succeeded,
        );
        write_test_execution(
            &data_dir,
            &second.id,
            "exec-second",
            AiExecutionStatus::Connecting,
        );

        let result = list_active_executions_for_id(&data_dir, &first.id).unwrap();
        assert_eq!(result.executions.len(), 1);
        assert_eq!(result.executions[0].id, first.id);
        assert_eq!(result.executions[0].execution_id, "exec-first");

        set_connection_id_enabled(&data_dir, &first.id, false).unwrap();
        assert!(list_active_executions_for_id(&data_dir, &first.id).is_err());
        let _ = fs::remove_dir_all(data_dir);
    }

    #[test]
    fn groups_execution_files_by_connection_id() {
        let data_dir = test_data_dir();
        let first = execution_paths(&data_dir, "ssh-first", "exec-one").unwrap();
        let second = execution_paths(&data_dir, "ssh-first", "exec-two").unwrap();
        let other = execution_paths(&data_dir, "ssh-other", "exec-three").unwrap();

        assert_eq!(first.directory, second.directory);
        assert_ne!(first.output, second.output);
        assert_ne!(first.directory, other.directory);
        assert!(first.output.ends_with("exec-one.log"));
    }

    #[test]
    fn reads_persisted_execution_status_and_current_output_size() {
        let data_dir = test_data_dir();
        let paths = execution_paths(&data_dir, "ssh-status", "exec-status").unwrap();
        fs::create_dir_all(&paths.metadata_directory).unwrap();
        fs::write(&paths.output, b"hello").unwrap();
        write_json(
            &paths.status,
            &AiExecutionRecord {
                execution_id: "exec-status".to_string(),
                id: "ssh-status".to_string(),
                connection_id: "conn-test".to_string(),
                command: "printf hello".to_string(),
                status: AiExecutionStatus::Succeeded,
                exit_code: Some(0),
                error: None,
                created_at: 1,
                started_at: Some(2),
                finished_at: Some(3),
                worker_pid: Some(4),
                output_directory: display_path(&paths.directory),
                output_path: display_path(&paths.output),
                status_path: display_path(&paths.status),
                output_bytes: 0,
            },
        )
        .unwrap();

        let record = get_execution_status(&data_dir, "exec-status").unwrap();
        assert!(matches!(record.status, AiExecutionStatus::Succeeded));
        assert_eq!(record.exit_code, Some(0));
        assert_eq!(record.output_bytes, 5);
        let _ = fs::remove_dir_all(data_dir);
    }

    #[test]
    fn waits_for_exit_status_after_eof() {
        let mut exit_status = None;
        assert!(!update_command_completion(
            &ChannelMsg::Eof,
            &mut exit_status
        ));
        assert!(!update_command_completion(
            &ChannelMsg::ExitStatus { exit_status: 0 },
            &mut exit_status,
        ));
        assert_eq!(exit_status, Some(0));
        assert!(update_command_completion(
            &ChannelMsg::Close,
            &mut exit_status,
        ));
    }

    #[test]
    fn close_without_exit_status_remains_unknown() {
        let mut exit_status = None;
        assert!(!update_command_completion(
            &ChannelMsg::Eof,
            &mut exit_status
        ));
        assert!(update_command_completion(
            &ChannelMsg::Close,
            &mut exit_status,
        ));
        assert_eq!(exit_status, None);
    }
}
