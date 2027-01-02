use crate::{
    connection_file,
    local_ipc::write_private_file,
    models::{ConnectionConfig, SavedConnection},
    paths::{ensure_data_dir, sanitize_file_segment},
    pure_ssh::SshConnectionParams,
    saved_connections::{ensure_connection_group, list_group_connections, read_connection_file},
};
use rmcp::schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    fs,
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;
use uuid::Uuid;

pub(crate) const CONNECTION_IDS_FILE: &str = "_ai_connection_ids.json";
static CONNECTION_ID_UPDATES: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiConnectionIdRecord {
    pub(crate) id: String,
    pub(crate) connection_id: String,
    // None selects one saved connection. Some("") selects the built-in default group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) group: Option<String>,
    pub(crate) label: String,
    pub(crate) enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) management: Option<crate::management::Policy>,
    // Old binaries see enabled=false for managed-only grants.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) managed_only: bool,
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
#[serde(rename_all = "camelCase")]
pub(crate) struct AiSshSessionStatus {
    #[schemars(description = "StarSSH AI 连接 ID")]
    pub(crate) id: String,
    #[schemars(description = "目标的内部保存连接 ID，勿替代输入 id 或网关用户名")]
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
    #[schemars(description = "本机 SSH 网关配置，connected 为 false 时也可能返回")]
    pub(crate) gateway: Option<crate::mcp_ssh_gateway::AiSshGatewayInfo>,
}

fn connection_id_prefix(group: Option<&str>) -> &'static str {
    if group.is_some() {
        "starssh-group-"
    } else {
        "starssh-"
    }
}

pub(crate) fn validate_alias(id: &str, group: bool) -> Result<(), String> {
    let prefix = connection_id_prefix(group.then_some(""));
    if !id.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == 12 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
    }) {
        return Err("AI 连接 ID 格式无效".into());
    }
    Ok(())
}

pub(crate) fn list_connection_ids(data_dir: &Path) -> Result<Vec<AiConnectionIdRecord>, String> {
    let path = data_dir.join(CONNECTION_IDS_FILE);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let mut records: Vec<AiConnectionIdRecord> = read_json(&path)?;
    for record in &mut records {
        if record.managed_only {
            record.enabled = record.management.as_ref().is_some_and(|p| !p.raw);
            record.managed_only = false;
        }
    }
    let mut seen = std::collections::HashSet::new();
    for record in &records {
        validate_alias(&record.id, record.group.is_some())?;
        if !seen.insert(&record.id) || record.group.is_some() != record.connection_id.is_empty() {
            return Err("AI 连接 ID 重复或目标无效".into());
        }
    }
    records.sort_by_key(|record| std::cmp::Reverse(record.created_at));
    Ok(records)
}

#[cfg(test)]
pub(crate) fn create_connection_id(
    data_dir: &Path,
    connection_id: String,
    label: String,
) -> Result<AiConnectionIdRecord, String> {
    create_connection_id_with_policy(data_dir, connection_id, label, None)
}
fn create_connection_id_with_policy(
    data_dir: &Path,
    connection_id: String,
    label: String,
    policy: Option<crate::management::Policy>,
) -> Result<AiConnectionIdRecord, String> {
    let _lock = lock_connection_id_updates()?;
    let _files = crate::config_sync::lock_profile_writes(data_dir)?;
    let connection = load_connection(data_dir, &connection_id)?;
    create_id(
        data_dir,
        connection_id,
        None,
        &label,
        connection.name,
        policy,
    )
}

fn group_label(group: &str) -> &str {
    match group {
        "" => "默认分组",
        "默认分组" => "默认分组（自定义）",
        name => name,
    }
}

#[cfg(test)]
pub(crate) fn create_group_id(
    data_dir: &Path,
    group: String,
    label: String,
) -> Result<AiConnectionIdRecord, String> {
    create_group_id_with_policy(data_dir, group, label, None)
}
fn create_group_id_with_policy(
    data_dir: &Path,
    group: String,
    label: String,
    policy: Option<crate::management::Policy>,
) -> Result<AiConnectionIdRecord, String> {
    let _lock = lock_connection_id_updates()?;
    let _files = crate::config_sync::lock_profile_writes(data_dir)?;
    ensure_connection_group(data_dir, &group)?;
    let default_label = group_label(&group).to_owned();
    create_id(
        data_dir,
        String::new(),
        Some(group),
        &label,
        default_label,
        policy,
    )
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
    mut policy: Option<crate::management::Policy>,
) -> Result<AiConnectionIdRecord, String> {
    let mut records = list_connection_ids(data_dir)?;
    if let Some(p) = policy.as_mut() {
        p.prepare_server_grant()?;
    }
    let prefix = connection_id_prefix(group.as_deref());
    let id = loop {
        let candidate = format!("{prefix}{}", &Uuid::new_v4().simple().to_string()[..12]);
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
        management: policy,
        managed_only: false,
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
    expected: Option<serde_json::Value>,
) -> Result<AiConnectionIdRecord, String> {
    let _lock = lock_connection_id_updates()?;
    let _files = crate::config_sync::lock_profile_writes(data_dir)?;
    let mut records = list_connection_ids(data_dir)?;
    let record = records
        .iter_mut()
        .find(|record| record.id == id)
        .ok_or_else(|| "AI connection ID not found".to_string())?;
    if enabled {
        let mut target = if let Some(group) = &record.group {
            json!({"group":group})
        } else {
            let c = load_connection(data_dir, &record.connection_id)?;
            json!({"connectionId": c.id, "host": c.host, "port":c.port, "username":c.username})
        };
        if let Some(p) = &record.management {
            target["management"] = json!(p);
        }
        if expected.as_ref() != Some(&target) {
            return Err("授权目标已变化，请重新核对后再授权".into());
        }
    }
    record.enabled = enabled;
    if let Some(grant) = record.management.as_mut() {
        grant.renew();
    }
    let updated = record.clone();
    write_connection_ids(data_dir, &records)?;
    Ok(updated)
}

pub(crate) fn delete_connection_id(data_dir: &Path, id: &str) -> Result<(), String> {
    let _lock = lock_connection_id_updates()?;
    let _files = crate::config_sync::lock_profile_writes(data_dir)?;
    let mut records = list_connection_ids(data_dir)?;
    let original_len = records.len();
    records.retain(|record| record.id != id);
    if records.len() == original_len {
        return Err("AI connection ID not found".to_string());
    }
    write_connection_ids(data_dir, &records)
}

pub(crate) fn validate_connection_id(
    data_dir: &Path,
    id: &str,
) -> Result<AiConnectionIdRecord, String> {
    let (access, _) = resolve_ssh_target(data_dir, id)?;
    if access.management.as_ref().is_some_and(|p| !p.raw) {
        return Err("此 ID 未授权原始 SSH / SFTP，请使用 StarSSH 管理工具".into());
    }
    Ok(access)
}

fn resolve_connection_id(data_dir: &Path, id: &str) -> Result<AiConnectionIdRecord, String> {
    if crate::config_sync::local::has_pending_install(data_dir)? {
        return Err("配置尚未完成同步，请在 StarSSH 中重试同步".into());
    }
    let record = list_connection_ids(data_dir)?
        .into_iter()
        .find(|record| record.id == id)
        .ok_or_else(|| "AI connection ID not found".to_string())?;
    if !record.enabled {
        return Err(
            "AI connection ID is disabled on this device. Enable it in StarSSH → AI / MCP → 连接 ID → 允许本机使用.".into(),
        );
    }
    Ok(record)
}

pub(crate) fn list_group_servers(data_dir: &Path, id: &str) -> Result<AiGroupServers, String> {
    let profile = crate::config_sync::configuration_dir(data_dir)?;
    let data_dir = profile.as_path();
    let _files = connection_file::lock_writes(data_dir)?;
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
    Ok(AiGroupServers {
        group: group_label(&group).to_owned(),
        servers,
    })
}

pub(crate) fn ssh_target_id(id: String, server_id: Option<&str>) -> Result<String, String> {
    if id.starts_with(crate::management::local_id::PREFIX) {
        return Err("本机 MCP ID 不能用于 SSH，请使用服务器或分组 ID".into());
    }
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

pub(crate) fn resolve_ssh_target(
    data_dir: &Path,
    id: &str,
) -> Result<(AiConnectionIdRecord, SavedConnection), String> {
    if id.starts_with(crate::management::local_id::PREFIX) {
        return Err("本机 MCP ID 不能用于 SSH".into());
    }
    let profile = crate::config_sync::configuration_dir(data_dir)?;
    let data_dir = profile.as_path();
    let _files = connection_file::lock_writes(data_dir)?;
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
                .filter(|connection| connection.groups.contains(group))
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

pub(crate) fn connection_config(connection: SavedConnection) -> ConnectionConfig {
    ConnectionConfig {
        id: Some(connection.id),
        host_key_connection_id: None,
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

impl AiConnectionIdRecord {
    pub(crate) fn on_disk(mut self) -> Self {
        self.managed_only = self.enabled && self.management.as_ref().is_some_and(|p| !p.raw);
        self.enabled &= !self.managed_only;
        self
    }
}

pub(crate) fn write_connection_ids(
    data_dir: &Path,
    records: &[AiConnectionIdRecord],
) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(
        &records
            .iter()
            .cloned()
            .map(AiConnectionIdRecord::on_disk)
            .collect::<Vec<_>>(),
    )
    .map_err(|error| format!("Could not serialize AI connection IDs: {error}"))?;
    write_private_file(&data_dir.join(CONNECTION_IDS_FILE), &content)
        .map_err(|error| format!("Could not write AI connection IDs: {error}"))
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

fn display_path(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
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
    policy: Option<crate::management::Policy>,
) -> Result<AiConnectionIdRecord, String> {
    let record = create_connection_id_with_policy(
        &crate::config_sync::ensure_configuration_dir(&app)?,
        connection_id,
        label,
        policy,
    )?;
    crate::config_sync::changed(&app);
    Ok(record)
}

#[tauri::command]
pub(crate) fn create_ai_group_id(
    app: AppHandle,
    group: String,
    label: String,
    policy: Option<crate::management::Policy>,
) -> Result<AiConnectionIdRecord, String> {
    let record = create_group_id_with_policy(
        &crate::config_sync::ensure_configuration_dir(&app)?,
        group,
        label,
        policy,
    )?;
    crate::config_sync::changed(&app);
    Ok(record)
}

#[tauri::command]
pub(crate) fn set_ai_connection_id_enabled(
    app: AppHandle,
    id: String,
    enabled: bool,
    expected: Option<serde_json::Value>,
) -> Result<AiConnectionIdRecord, String> {
    set_connection_id_enabled(
        &crate::config_sync::ensure_configuration_dir(&app)?,
        &id,
        enabled,
        expected,
    )
}

#[tauri::command]
pub(crate) fn delete_ai_connection_id(app: AppHandle, id: String) -> Result<(), String> {
    delete_connection_id(&crate::config_sync::ensure_configuration_dir(&app)?, &id)?;
    crate::config_sync::changed(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn managed_id_never_opens_the_raw_gateway() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        write_test_connection(d, "conn");
        let policy = serde_json::from_value(json!({"mode":"inspect","raw":false})).unwrap();
        let entry = create_connection_id_with_policy(d, "conn".into(), String::new(), Some(policy))
            .unwrap();
        let disk: Vec<AiConnectionIdRecord> = read_json(&d.join(CONNECTION_IDS_FILE)).unwrap();
        assert!(!disk[0].enabled && disk[0].managed_only);
        assert!(resolve_ssh_target(d, &entry.id).is_ok());
        assert!(validate_connection_id(d, &entry.id).is_err());
        set_connection_id_enabled(d, &entry.id, false, None).unwrap();
        assert!(resolve_ssh_target(d, &entry.id).is_err());
    }

    fn test_data_dir() -> PathBuf {
        std::env::temp_dir().join(format!("star-ssh-ai-test-{}", Uuid::new_v4()))
    }

    fn write_test_connection(data_dir: &Path, id: &str) {
        fs::create_dir_all(data_dir).unwrap();
        write_test_connection_file(
            &data_dir.join(format!("{id}.json")),
            &SavedConnection {
                host_key_fingerprint: None,
                host_key_unverified: false,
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
                groups: Default::default(),
                notes: String::new(),
                created_at: 0,
                updated_at: 0,
            },
        );
    }

    fn write_test_connection_file(path: &Path, connection: &SavedConnection) {
        crate::connection_file::write(path, &serde_json::to_vec(connection).unwrap()).unwrap();
    }

    #[test]
    fn rejects_invalid_connection_ids_before_resolving_a_server() {
        let data_dir = test_data_dir();
        write_test_connection(&data_dir, "conn-test");
        let id = "ssh-a1b2c3d4e5f6";
        write_connection_ids(
            &data_dir,
            &[AiConnectionIdRecord {
                id: id.to_string(),
                connection_id: "conn-test".to_string(),
                group: None,
                management: None,
                managed_only: false,
                label: "test".to_string(),
                enabled: true,
                created_at: 0,
            }],
        )
        .unwrap();

        assert!(list_connection_ids(&data_dir).is_err());
        assert!(ai_connection_params(&data_dir, id).is_err());
        let _ = fs::remove_dir_all(data_dir);
    }

    #[test]
    fn manages_multiple_connection_ids() {
        let data_dir = test_data_dir();
        write_test_connection(&data_dir, "conn-test");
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
        assert_eq!(list_connection_ids(&data_dir).unwrap().len(), 2);

        let disabled = set_connection_id_enabled(&data_dir, &first.id, false, None).unwrap();
        assert!(!disabled.enabled);
        assert!(resolve_connection_id(&data_dir, &first.id).is_err());

        delete_connection_id(&data_dir, &first.id).unwrap();
        assert_eq!(list_connection_ids(&data_dir).unwrap().len(), 1);
        let (access, _) = ai_connection_params(&data_dir, &second.id).unwrap();
        assert_eq!(access.id, second.id);
        assert_eq!(access.connection_id, "conn-test");
        let _ = fs::remove_dir_all(data_dir);
    }

    #[test]
    fn default_group_grant_tracks_members_without_matching_a_named_group() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let default = create_group_id(data, String::new(), String::new()).unwrap();
        assert_eq!(default.label, "默认分组");
        assert_eq!(default.group.as_deref(), Some(""));
        assert!(default.id.starts_with("starssh-group-"));
        let list = || list_group_servers(data, &default.id).unwrap();
        assert_eq!(list().group, "默认分组");
        assert!(list().servers.is_empty());

        write_test_connection(data, "only-default");
        write_test_connection(data, "shared");
        let path = data.join("shared.json");
        let mut shared = read_connection_file(data, "shared").unwrap().unwrap();
        shared.groups.move_from("", "默认分组", true).unwrap();
        shared.groups.set_order("", 1);
        write_test_connection_file(&path, &shared);
        let named = create_group_id(data, "默认分组".into(), String::new()).unwrap();
        assert_eq!(named.label, "默认分组（自定义）");
        assert_eq!(
            list()
                .servers
                .into_iter()
                .map(|s| s.server_id)
                .collect::<Vec<_>>(),
            ["only-default", "shared"]
        );
        let target = ssh_target_id(default.id.clone(), Some("shared")).unwrap();
        assert!(ai_connection_params(data, &target).is_ok());
        assert!(validate_connection_id(data, &default.id).is_err());
        assert!(validate_connection_id(
            data,
            &ssh_target_id(named.id.clone(), Some("only-default")).unwrap()
        )
        .is_err());

        shared.groups = crate::connection_groups::ConnectionGroups::selected(
            vec!["默认分组".into()],
            Some(&shared.groups),
            1,
        );
        write_test_connection_file(&path, &shared);
        assert_eq!(list().servers.len(), 1);
        assert!(ai_connection_params(data, &target).is_err());
        assert!(validate_connection_id(
            data,
            &ssh_target_id(named.id.clone(), Some("shared")).unwrap()
        )
        .is_ok());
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
            connection.groups = crate::connection_groups::ConnectionGroups::selected(
                vec![group.into()],
                None,
                order,
            );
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
        moved.groups.move_from("应用", "其他", false).unwrap();
        write_test_connection_file(&path, &moved);
        assert!(ai_connection_params(&data_dir, &first).is_err());
        assert_eq!(
            list_group_servers(&data_dir, &group.id)
                .unwrap()
                .servers
                .len(),
            1
        );

        set_connection_id_enabled(&data_dir, &group.id, false, None).unwrap();
        assert!(list_group_servers(&data_dir, &group.id).is_err());
        let second = ssh_target_id(group.id.clone(), Some("second")).unwrap();
        assert!(validate_connection_id(&data_dir, &second).is_err());
        let _ = fs::remove_dir_all(data_dir);
    }
}
