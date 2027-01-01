use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectRequest {
    pub(crate) id: Option<String>,
    pub(crate) host_key_connection_id: Option<String>,
    pub(crate) attempt_id: Option<String>,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_type: String,
    pub(crate) password: String,
    pub(crate) private_key: String,
    pub(crate) private_key_passphrase: Option<String>,
    pub(crate) totp_secret: Option<String>,
    pub(crate) enable_x11_forwarding: bool,
    pub(crate) x11_display: String,
    pub(crate) cols: u32,
    pub(crate) rows: u32,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionConfig {
    pub(crate) id: Option<String>,
    pub(crate) host_key_connection_id: Option<String>,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_type: String,
    pub(crate) password: String,
    pub(crate) private_key: String,
    pub(crate) private_key_passphrase: Option<String>,
    pub(crate) totp_secret: Option<String>,
    pub(crate) enable_x11_forwarding: bool,
    pub(crate) x11_display: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveConnectionRequest {
    pub(crate) id: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_type: String,
    pub(crate) password: String,
    pub(crate) private_key: String,
    pub(crate) private_key_passphrase: Option<String>,
    pub(crate) totp_secret: Option<String>,
    pub(crate) auto_load_file_manager: bool,
    pub(crate) install_star_ssh_helper: bool,
    pub(crate) enable_x11_forwarding: bool,
    pub(crate) x11_display: String,
    pub(crate) groups: Vec<String>,
    pub(crate) notes: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedConnection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) host_key_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) host_key_unverified: bool,
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) auth_type: String,
    pub(crate) password: String,
    pub(crate) private_key: String,
    pub(crate) private_key_passphrase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) totp_secret: Option<String>,
    pub(crate) auto_load_file_manager: bool,
    pub(crate) install_star_ssh_helper: bool,
    pub(crate) enable_x11_forwarding: bool,
    pub(crate) x11_display: String,
    #[serde(flatten)]
    pub(crate) groups: crate::connection_groups::ConnectionGroups,
    pub(crate) notes: String,
    pub(crate) created_at: u64,
    pub(crate) updated_at: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecentConnectionMeta {
    pub(crate) id: String,
    pub(crate) last_connected_at: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScriptLibraryItem {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) content: String,
    pub(crate) description: String,
    pub(crate) sort_order: u64,
    pub(crate) created_at: u64,
    pub(crate) updated_at: u64,
}

#[derive(Serialize)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub(crate) enum TerminalEvent {
    Output(String),
    Closed,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileListRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FilePathRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileWriteRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) path: String,
    pub(crate) content: String,
    pub(crate) expected_content: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileCreateRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) path: String,
    pub(crate) is_directory: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileRenameRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) old_path: String,
    pub(crate) new_path: String,
    #[serde(default)]
    pub(crate) overwrite: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileCopyRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) source_path: String,
    pub(crate) target_path: String,
    #[serde(default)]
    pub(crate) overwrite: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileChmodRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) path: String,
    pub(crate) permissions: String,
    pub(crate) owner_uid: Option<u32>,
    #[serde(default)]
    pub(crate) recursive: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteFilePermissions {
    pub(crate) permissions: String,
    pub(crate) owner_uid: Option<u32>,
    pub(crate) owners: Vec<RemoteFileOwner>,
}

#[derive(Debug, Serialize)]
pub(crate) struct RemoteFileOwner {
    pub(crate) uid: u32,
    pub(crate) name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileDeleteRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) path: String,
    pub(crate) is_directory: bool,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OsClipboardFile {
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) is_directory: bool,
    #[serde(default)]
    pub(crate) size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OsClipboardRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) files: Vec<OsClipboardFile>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OsClipboardDownloadEvent {
    pub(crate) task_id: String,
    pub(crate) name: String,
    pub(crate) source_path: String,
    pub(crate) status: String,
    pub(crate) error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileDownloadRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) remote_path: String,
    pub(crate) local_path: String,
    #[serde(default)]
    pub(crate) task_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileUploadRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) local_path: String,
    pub(crate) remote_path: String,
    #[serde(default)]
    pub(crate) task_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallHelperRequest {
    pub(crate) connection: ConnectionConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OverviewRequest {
    pub(crate) connection: ConnectionConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EnvironmentListRequest {
    pub(crate) connection: ConnectionConfig,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteEnvironmentVariable {
    pub(crate) key: String,
    pub(crate) value: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProcessListRequest {
    pub(crate) connection: ConnectionConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProcessKillRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) pid: u32,
    pub(crate) signal: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstallHelperResult {
    pub(crate) remote_path: String,
    pub(crate) platform: String,
    pub(crate) version: String,
    pub(crate) installed: bool,
    pub(crate) system_info: serde_json::Value,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteFileEntry {
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) kind: String,
    pub(crate) size: u64,
    pub(crate) permissions: String,
    pub(crate) modified_at: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteFileList {
    pub(crate) path: String,
    pub(crate) items: Vec<RemoteFileEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFileListRequest {
    pub(crate) path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFileWalkRequest {
    pub(crate) paths: Vec<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFileWalkEntry {
    pub(crate) path: String,
    pub(crate) relative_path: String,
    pub(crate) name: String,
    pub(crate) size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFileEntry {
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) kind: String,
    pub(crate) size: u64,
    pub(crate) modified_at: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFileList {
    pub(crate) path: String,
    pub(crate) parent_path: Option<String>,
    pub(crate) items: Vec<LocalFileEntry>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteFileTextProbe {
    pub(crate) is_text: bool,
    pub(crate) reason: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteFileTextContent {
    pub(crate) is_text: bool,
    pub(crate) reason: Option<String>,
    pub(crate) content: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileTransferProgress {
    pub(crate) task_id: String,
    pub(crate) transferred_bytes: u64,
    pub(crate) total_bytes: u64,
    pub(crate) phase: String,
}
