use crate::{
    helper_transfer::{
        install_helper_with_session, is_helper_install_entry, run_helper_json, shell_escape_arg,
        write_remote_file, HELPER_TIMEOUT, REMOTE_HELPER_PATH, SERVICE_CHANGE_TIMEOUT,
    },
    models::ConnectionConfig,
    pure_ssh::{connect_cached, exec_command, open_sftp, SshClient, SshConnectionParams},
    site_certs::nginx::{REMOTE_NGINX_UPLOAD_PATH, REMOTE_SITE_CERTS_DIR},
};
use russh::client::Handle;
use russh_sftp::{
    client::{error::Error as SftpError, SftpSession},
    protocol::StatusCode,
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::LazyLock, time::Duration};
use tokio::sync::Mutex;
use uuid::Uuid;

pub(crate) const REMOTE_POINTER_DIR: &str = "/var/lib/star-ssh";
pub(crate) const REMOTE_POINTER_FILE: &str = "/var/lib/star-ssh/_data_location.json";
pub(crate) const DEFAULT_REMOTE_DATA_DIR: &str = "/var/lib/star-ssh";
const DATA_MARKER_FILE: &str = "_star_ssh.json";
const POINTER_TEMP_PREFIX: &str = "_data_location.json.tmp.";
const COPY_TEMP_PREFIX: &str = ".star-ssh-data-copy.";
// Deliberately not an ignored entry. A failed/interrupted copy cannot be
// selected as a complete existing data directory on the next attempt.
const PENDING_MIGRATION: &str = ".star-ssh-migration-pending";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) static DATA_DIR_UPDATES: Mutex<()> = Mutex::const_new(());

#[derive(Deserialize)]
struct HelperDataLayout {
    persistent: BTreeMap<String, String>,
    runtime: BTreeMap<String, String>,
}

static HELPER_DATA_LAYOUT: LazyLock<HelperDataLayout> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../helper/data-layout.json"))
        .expect("invalid bundled helper data layout")
});

fn persistent_entry_names() -> impl Iterator<Item = &'static str> {
    HELPER_DATA_LAYOUT
        .persistent
        .values()
        .map(String::as_str)
        .chain([DATA_MARKER_FILE])
}

const IGNORED_NAMES: &[&str] = &[
    ".",
    "..",
    "_data_location.json",
    "desktop.ini",
    "Thumbs.db",
    ".DS_Store",
    ".gitkeep",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteDataDirInfo {
    pub(crate) configured: bool,
    pub(crate) path: String,
    pub(crate) suggested_path: String,
    pub(crate) pointer_path: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct RemoteDataDirUpdate {
    #[serde(flatten)]
    info: RemoteDataDirInfo,
    migrated: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum TargetAction {
    Initialize,
    UseExisting,
    CopyFromSource(Vec<String>),
}

#[derive(Debug)]
struct DataDirChange {
    source: String,
    action: TargetAction,
}

impl DataDirChange {
    fn copies_site_data(&self) -> bool {
        matches!(&self.action, TargetAction::CopyFromSource(names) if
            ["certs", "websites", "nginx"].iter().any(|key|
                names.contains(&HELPER_DATA_LAYOUT.persistent[*key])))
    }

    fn verify_rewrite(&self, path: &str, response: &serde_json::Value) -> Result<(), String> {
        if response["ok"] != true
            || response["migratedFrom"].as_str() != Some(self.source.as_str())
            || response["migratedTo"].as_str() != Some(path)
        {
            return Err("远端 helper 未确认网站和证书路径已迁移，原目录已保留。".into());
        }
        Ok(())
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct RemoteDataDirContents {
    persistent: Vec<String>,
    foreign: Option<String>,
}

impl RemoteDataDirContents {
    fn record(&mut self, name: String) {
        if is_ignored_name(&name) {
            return;
        }
        if persistent_entry_names().any(|entry| entry == name) {
            self.persistent.push(name);
        } else if self.foreign.is_none() {
            self.foreign = Some(name);
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteDataDirRequest {
    pub(crate) connection: ConnectionConfig,
    #[serde(default)]
    pub(crate) path: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct DataLocationFile {
    path: String,
}

#[tauri::command]
pub(crate) async fn get_remote_data_dir(
    request: RemoteDataDirRequest,
) -> Result<RemoteDataDirInfo, String> {
    tokio::time::timeout(COMMAND_TIMEOUT, get_remote_data_dir_inner(request))
        .await
        .map_err(|_| {
            format!(
                "Remote data dir lookup timed out after {}s",
                COMMAND_TIMEOUT.as_secs()
            )
        })?
}

async fn get_remote_data_dir_inner(
    request: RemoteDataDirRequest,
) -> Result<RemoteDataDirInfo, String> {
    let params = SshConnectionParams::from(&request.connection);
    let session = connect_cached(&params).await?;
    let sftp = open_sftp(&session).await?;
    lookup_remote_data_dir(&sftp).await
}

async fn lookup_remote_data_dir(sftp: &SftpSession) -> Result<RemoteDataDirInfo, String> {
    let recorded = read_remote_pointer(sftp).await?;
    if let Some(path) = existing_recorded_directory(sftp, recorded.as_deref()).await? {
        return Ok(remote_data_dir_info(Some(path), None));
    }
    // The helper already uses the default directory when its pointer is unusable.
    let contents = inspect_remote_dir(sftp, DEFAULT_REMOTE_DATA_DIR).await?;
    let configured = (contents.foreign.is_none() && !contents.persistent.is_empty())
        .then_some(DEFAULT_REMOTE_DATA_DIR);
    Ok(remote_data_dir_info(configured, recorded.as_deref()))
}

fn describe_change(change: &DataDirChange) -> serde_json::Value {
    use serde_json::json;
    let mode = match &change.action {
        TargetAction::Initialize => "initialize",
        TargetAction::UseExisting => "useExisting",
        TargetAction::CopyFromSource(_) => "copy",
    };
    let mut summary = json!({"source": change.source, "mode": mode});
    if let TargetAction::CopyFromSource(names) = &change.action {
        let mut names = names.clone();
        names.sort();
        summary["entries"] = json!(names);
    }
    summary
}

pub(crate) async fn preview_remote_data_dir(
    request: RemoteDataDirRequest,
) -> Result<serde_json::Value, String> {
    let path = request.path.as_deref().unwrap_or("").trim();
    validate_remote_path(path)?;
    let session = connect_cached(&SshConnectionParams::from(&request.connection)).await?;
    let sftp = open_sftp(&session).await?;
    let change = plan_data_dir_change(&sftp, &normalize_data_path(path)).await?;
    Ok(describe_change(&change))
}

#[tauri::command]
pub(crate) async fn set_remote_data_dir(
    request: RemoteDataDirRequest,
) -> Result<RemoteDataDirUpdate, String> {
    apply_remote_data_dir(request, None).await
}

pub(crate) async fn apply_remote_data_dir(
    request: RemoteDataDirRequest,
    expected: Option<&serde_json::Value>,
) -> Result<RemoteDataDirUpdate, String> {
    let path = request
        .path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "请选择远端数据目录。".to_string())?;
    validate_remote_path(path)?;
    let normalized = normalize_data_path(path);
    let path = normalized.as_str();
    let params = SshConnectionParams::from(&request.connection);
    let session = connect_cached(&params).await?;
    let sftp = open_sftp(&session).await?;
    let _update = DATA_DIR_UPDATES.lock().await;
    let change = plan_data_dir_change(&sftp, path).await?;
    if expected.is_some_and(|v| v != &describe_change(&change)) {
        return Err("目录变化，请重新预检迁移方案".into());
    }
    let source = change.source.as_str();
    let switching_data = source != path && change.action != TargetAction::Initialize;
    // Service units and database bind mounts reference a specific absolute path.
    if source != path {
        let apps_dir = format!("{source}/{}", HELPER_DATA_LAYOUT.persistent["apps"]);
        let guard = exec_command(
            &session,
            &crate::app_store::migration_guard(&apps_dir),
            COMMAND_TIMEOUT,
        )
        .await?;
        if guard.exit_status != Some(0) {
            return Err(
                "应用商店仍有服务或数据库使用当前目录，停止后也会占用。请先备份，再卸载并保留数据，迁移后重新安装。".into(),
            );
        }
    }
    ensure_remote_path(&session, REMOTE_POINTER_DIR).await?;

    let copies_sites = change.copies_site_data();
    if copies_sites {
        // An older helper silently ignores --previous-root. Upgrade before
        // stopping services, and require explicit acknowledgement below.
        install_helper_with_session(&session).await?;
    }
    let nginx_running = if switching_data {
        match run_helper_json(&session, "site-certs nginx status --json", HELPER_TIMEOUT).await {
            Ok(status) => status["running"].as_bool() == Some(true),
            Err(e) if copies_sites => return Err(e),
            Err(_) => false,
        }
    } else {
        false
    };
    if nginx_running {
        run_helper_json(
            &session,
            "site-certs nginx stop --json",
            SERVICE_CHANGE_TIMEOUT,
        )
        .await?;
    }
    let result = async {
        match &change.action {
            TargetAction::Initialize => {
                ensure_remote_path(&session, path).await?;
                write_remote_marker(&session, path).await?;
            }
            TargetAction::CopyFromSource(names) => {
                ensure_remote_path(&session, path).await?;
                if copies_sites {
                    sftp.create_dir(format!("{path}/{PENDING_MIGRATION}"))
                        .await
                        .map_err(|e| format!("无法标记迁移目录。{e}"))?;
                }
                copy_starssh_data(&session, source, path, names).await?;
                if copies_sites {
                    verify_site_copy(&inspect_remote_dir(&sftp, path).await?, names)?;
                }
            }
            TargetAction::UseExisting => {}
        }
        write_remote_pointer(&session, &sftp, path).await
    }
    .await;
    if copies_sites && result.is_ok() {
        let migrated = async {
            let args = format!(
                "site-certs website rewrite-paths --previous-root {} --expected-root {} --json",
                shell_escape_arg(source),
                shell_escape_arg(path)
            );
            let reply = run_helper_json(&session, &args, SERVICE_CHANGE_TIMEOUT).await?;
            change.verify_rewrite(path, &reply)?;
            if nginx_running {
                let started = run_helper_json(
                    &session,
                    "site-certs nginx start --json",
                    SERVICE_CHANGE_TIMEOUT,
                )
                .await?;
                if started["running"] != true {
                    return Err("迁移后 Nginx 未正常启动。".to_string());
                }
            }
            Ok::<_, String>(())
        }
        .await;
        if read_remote_pointer(&sftp).await?.as_deref() != Some(path) {
            return Err("远端数据目录设置在迁移期间发生变化，已保留原目录。".into());
        }
        if let Err(error) = migrated {
            write_remote_pointer(&session, &sftp, source)
                .await
                .map_err(|e| format!("{error}。恢复原目录设置失败，两个目录均已保留。{e}"))?;
            if nginx_running {
                run_helper_json(
                    &session,
                    "site-certs nginx start --json",
                    SERVICE_CHANGE_TIMEOUT,
                )
                .await
                .map_err(|e| format!("{error}。已恢复原目录设置，Nginx 启动失败。{e}"))?;
            }
            return Err(format!("{error}。已恢复原目录设置，目标副本已保留。"));
        }
        if let TargetAction::CopyFromSource(names) = &change.action {
            verify_site_copy(&inspect_remote_dir(&sftp, path).await?, names)?;
            sftp.remove_dir(format!("{path}/{PENDING_MIGRATION}"))
                .await
                .map_err(|e| format!("未能确认迁移完成，已保留原目录。{e}"))?;
            remove_starssh_data(&session, source, names).await?;
        }
    } else if switching_data && result.is_ok() {
        let rewritten = run_remote_data_command(
            &session,
            &format!("{REMOTE_HELPER_PATH} site-certs website rewrite-paths --json"),
            "update website paths",
        )
        .await;
        if let (TargetAction::CopyFromSource(names), Ok(())) = (&change.action, rewritten) {
            let _ = remove_starssh_data(&session, source, names).await;
        }
    }
    if (nginx_running && result.is_err()) || (!copies_sites && switching_data && result.is_ok()) {
        let _ = run_helper_json(
            &session,
            "site-certs nginx start --json",
            SERVICE_CHANGE_TIMEOUT,
        )
        .await;
    }
    result?;
    Ok(RemoteDataDirUpdate {
        info: remote_data_dir_info(Some(path), None),
        migrated: matches!(change.action, TargetAction::CopyFromSource(_)),
    })
}

fn verify_site_copy(contents: &RemoteDataDirContents, names: &[String]) -> Result<(), String> {
    if contents.foreign.as_deref() != Some(PENDING_MIGRATION)
        || !names
            .iter()
            .all(|entry| contents.persistent.contains(entry))
    {
        return Err("未找到完整的迁移副本，已保留原目录。".into());
    }
    Ok(())
}

async fn plan_data_dir_change(sftp: &SftpSession, path: &str) -> Result<DataDirChange, String> {
    let recorded = read_remote_pointer(sftp).await?;
    let current = existing_recorded_directory(sftp, recorded.as_deref()).await?;
    let source = current.unwrap_or(DEFAULT_REMOTE_DATA_DIR);
    if is_nested_path(path, source) {
        return Err("不能把数据目录改到当前目录内部。".to_string());
    }
    if is_nested_path(source, path) {
        return Err("新目录不能是当前数据目录的上级目录。".to_string());
    }
    let target = inspect_remote_dir(sftp, path).await?;
    if let Some(name) = target.foreign {
        if name == PENDING_MIGRATION {
            return Err(format!(
                "目录 {path} 有未完成的迁移，请先核对备份或选择其他空目录。"
            ));
        }
        return Err(format!(
            "目录 {path} 中含有未识别的条目 {name:?}。请选择空目录或已有 StarSSH 数据的目录。"
        ));
    }
    let action = if !target.persistent.is_empty() {
        TargetAction::UseExisting
    } else if path == source {
        TargetAction::Initialize
    } else {
        let contents = inspect_remote_dir(sftp, source).await?;
        // A recorded source can have unrelated siblings. Move only its managed entries.
        if !contents.persistent.is_empty() && (current.is_some() || contents.foreign.is_none()) {
            TargetAction::CopyFromSource(contents.persistent)
        } else {
            TargetAction::Initialize
        }
    };
    Ok(DataDirChange {
        source: source.to_string(),
        action,
    })
}

fn remote_data_dir_info(configured: Option<&str>, recorded: Option<&str>) -> RemoteDataDirInfo {
    RemoteDataDirInfo {
        configured: configured.is_some(),
        path: configured.unwrap_or_default().to_string(),
        suggested_path: configured
            .or(recorded)
            .unwrap_or(DEFAULT_REMOTE_DATA_DIR)
            .to_string(),
        pointer_path: REMOTE_POINTER_FILE.to_string(),
    }
}

fn validate_remote_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/') || path.contains('\0') || path.split('/').any(|part| part == "..") {
        return Err("请输入不含上级目录引用的远端绝对路径。".to_string());
    }
    Ok(())
}

fn normalize_data_path(path: &str) -> String {
    let parts: Vec<_> = path
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    format!("/{}", parts.join("/"))
}

async fn read_remote_pointer(sftp: &SftpSession) -> Result<Option<String>, String> {
    match sftp.read(REMOTE_POINTER_FILE).await {
        Ok(bytes) => Ok(parse_remote_pointer(&bytes)),
        Err(error) if is_missing(&error) => Ok(None),
        Err(error) => Err(format!(
            "Could not read remote data folder setting: {error}"
        )),
    }
}

fn parse_remote_pointer(bytes: &[u8]) -> Option<String> {
    let parsed = serde_json::from_slice::<DataLocationFile>(bytes).ok()?;
    let path = parsed.path.trim();
    (path.starts_with('/') && !path.contains('\0')).then(|| normalize_data_path(path))
}

async fn write_remote_pointer(
    session: &Handle<SshClient>,
    sftp: &SftpSession,
    path: &str,
) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(&DataLocationFile {
        path: path.to_string(),
    })
    .map_err(|error| format!("Could not serialize remote data folder setting: {error}"))?;
    let temp = format!(
        "{REMOTE_POINTER_DIR}/{POINTER_TEMP_PREFIX}{}",
        Uuid::new_v4()
    );
    let result = async {
        write_remote_file(sftp, &temp, &content).await?;
        let command = format!(
            "mv -fT -- {} {}",
            shell_escape_arg(&temp),
            shell_escape_arg(REMOTE_POINTER_FILE),
        );
        run_remote_data_command(session, &command, "publish the data folder setting").await
    }
    .await;
    if result.is_err() {
        let _ = sftp.remove_file(&temp).await;
    }
    result
}

fn is_missing(error: &SftpError) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile)
}

async fn existing_recorded_directory<'a>(
    sftp: &SftpSession,
    recorded: Option<&'a str>,
) -> Result<Option<&'a str>, String> {
    let Some(path) = recorded else {
        return Ok(None);
    };
    match sftp.metadata(path).await {
        Ok(metadata) => Ok(metadata.is_dir().then_some(path)),
        Err(error) if is_missing(&error) => Ok(None),
        Err(error) => Err(format!(
            "Could not check remote data folder {path}: {error}"
        )),
    }
}

async fn inspect_remote_dir(
    sftp: &SftpSession,
    path: &str,
) -> Result<RemoteDataDirContents, String> {
    match sftp.metadata(path).await {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Err("Data folder path exists and is not a directory".to_string()),
        Err(error) if is_missing(&error) => return Ok(RemoteDataDirContents::default()),
        Err(error) => {
            return Err(format!(
                "Could not check remote data folder {path}: {error}"
            ))
        }
    }
    let entries = sftp
        .read_dir(path)
        .await
        .map_err(|error| format!("Could not list remote data folder {path}: {error}"))?;
    let mut contents = RemoteDataDirContents::default();
    for entry in entries {
        // The installer keeps its upload directory even after installing Nginx.
        if entry.path() == REMOTE_SITE_CERTS_DIR && entry.metadata().is_dir() {
            let mut children = sftp
                .read_dir(REMOTE_SITE_CERTS_DIR)
                .await
                .map_err(|error| format!("Could not list {REMOTE_SITE_CERTS_DIR}: {error}"))?;
            if children.all(|child| {
                let path = child.path();
                path == REMOTE_NGINX_UPLOAD_PATH
                    || path
                        .strip_prefix(REMOTE_NGINX_UPLOAD_PATH)
                        .and_then(|tail| tail.strip_prefix('-'))
                        .is_some_and(|id| {
                            id.len() == 32
                                && id.bytes().all(|b| b.is_ascii_hexdigit())
                                && !child.metadata().is_dir()
                        })
            }) {
                continue;
            }
        }
        contents.record(entry.file_name());
    }
    Ok(contents)
}

fn is_ignored_name(name: &str) -> bool {
    IGNORED_NAMES.contains(&name)
        || is_helper_install_entry(name)
        || HELPER_DATA_LAYOUT
            .runtime
            .values()
            .any(|entry| entry == name)
        || [POINTER_TEMP_PREFIX, COPY_TEMP_PREFIX]
            .iter()
            .any(|prefix| {
                name.strip_prefix(prefix)
                    .is_some_and(|suffix| Uuid::parse_str(suffix).is_ok())
            })
}

async fn ensure_remote_path(session: &Handle<SshClient>, path: &str) -> Result<(), String> {
    let command = format!("mkdir -p -- {}", shell_escape_arg(path));
    run_remote_data_command(session, &command, "create the data folder").await
}

async fn write_remote_marker(session: &Handle<SshClient>, path: &str) -> Result<(), String> {
    let marker = format!("{path}/{DATA_MARKER_FILE}");
    let command = format!(
        "if [ ! -f {marker} ]; then (set -C; printf '%s\\n' '{payload}' > {marker}); fi",
        marker = shell_escape_arg(&marker),
        payload = r#"{"app":"star-ssh"}"#
    );
    run_remote_data_command(session, &command, "write the data folder marker").await
}

async fn copy_starssh_data(
    session: &Handle<SshClient>,
    source: &str,
    target: &str,
    names: &[String],
) -> Result<(), String> {
    let staging = format!("{target}/{COPY_TEMP_PREFIX}{}", Uuid::new_v4());
    let command = format!(
        r#"set -e
source={source}
target={target}
staging={staging}
mkdir -m 700 -- "$staging"
published=''
cleanup() {{
    for name in $published; do
        if [ ! -e "$staging/$name" ] && [ ! -L "$staging/$name" ]; then
            rm -rf -- "$target/$name"
        fi
    done
    rm -rf -- "$staging"
}}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
for name in {names}; do
    if [ -e "$source/$name" ] || [ -L "$source/$name" ]; then
        cp -a -- "$source/$name" "$staging/"
    fi
done
for name in {names}; do
    if [ -e "$staging/$name" ] || [ -L "$staging/$name" ]; then
        published="$published $name"
        mv -nT -- "$staging/$name" "$target/$name"
        if [ -e "$staging/$name" ] || [ -L "$staging/$name" ]; then
            printf '%s\n' "Data folder entry already exists: $name" >&2
            exit 1
        fi
    fi
done
published=''"#,
        source = shell_escape_arg(source),
        target = shell_escape_arg(target),
        staging = shell_escape_arg(&staging),
        names = names
            .iter()
            .map(|name| shell_escape_arg(name))
            .collect::<Vec<_>>()
            .join(" "),
    );
    run_remote_data_command(session, &command, "copy data to the new folder").await
}

async fn remove_starssh_data(
    session: &Handle<SshClient>,
    source: &str,
    names: &[String],
) -> Result<(), String> {
    let paths = names
        .iter()
        .map(|name| shell_escape_arg(&format!("{source}/{name}")))
        .collect::<Vec<_>>()
        .join(" ");
    let command = format!("rm -rf -- {paths}");
    run_remote_data_command(session, &command, "clean up the former data folder").await
}

async fn run_remote_data_command(
    session: &Handle<SshClient>,
    command: &str,
    action: &str,
) -> Result<(), String> {
    let output = exec_command(session, command, COMMAND_TIMEOUT)
        .await
        .map_err(|error| format!("Could not {action}: {error}"))?;
    if output.exit_status != Some(0) {
        let message = output.stderr.trim();
        return Err(if message.is_empty() {
            format!("Could not {action} (exit status {:?})", output.exit_status)
        } else {
            format!("Could not {action}: {message}")
        });
    }
    Ok(())
}

fn is_nested_path(child: &str, parent: &str) -> bool {
    let child = child.trim_end_matches('/');
    let parent = parent.trim_end_matches('/');
    child != parent && (child.starts_with(&format!("{parent}/")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh_sftp::protocol::{Attrs, File, FileAttributes, Handle, Name, OpenFlags, Status};

    struct DefaultDataDir {
        entries: Vec<File>,
        installer_entries: Vec<File>,
        listed: bool,
    }

    fn classify_names<const N: usize>(names: [&str; N]) -> RemoteDataDirContents {
        let mut contents = RemoteDataDirContents::default();
        for name in names {
            contents.record(name.to_string());
        }
        contents
    }

    async fn default_dir_session(entries: &[&str], installer: &[&str]) -> SftpSession {
        let (client, server) = tokio::io::duplex(4096);
        let entries = entries
            .iter()
            .map(|&name| {
                let mut file = File::dummy(name);
                if name == "site-certs" {
                    file.attrs.permissions = Some(0o40700);
                }
                file
            })
            .collect();
        russh_sftp::server::run(
            server,
            DefaultDataDir {
                entries,
                installer_entries: installer.iter().copied().map(File::dummy).collect(),
                listed: false,
            },
        )
        .await;
        SftpSession::new(client).await.unwrap()
    }

    impl russh_sftp::server::Handler for DefaultDataDir {
        type Error = StatusCode;

        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }

        async fn open(
            &mut self,
            _: u32,
            path: String,
            _: OpenFlags,
            _: FileAttributes,
        ) -> Result<Handle, StatusCode> {
            assert_eq!(path, REMOTE_POINTER_FILE);
            Err(StatusCode::NoSuchFile)
        }

        async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
            if path != DEFAULT_REMOTE_DATA_DIR {
                return Err(StatusCode::NoSuchFile);
            }
            let mut attrs = FileAttributes::empty();
            attrs.permissions = Some(0o40700);
            Ok(Attrs { id, attrs })
        }

        async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, StatusCode> {
            assert!(path == DEFAULT_REMOTE_DATA_DIR || path == REMOTE_SITE_CERTS_DIR);
            self.listed = false;
            Ok(Handle { id, handle: path })
        }

        async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, StatusCode> {
            if self.listed {
                return Err(StatusCode::Eof);
            }
            self.listed = true;
            let files = if handle == DEFAULT_REMOTE_DATA_DIR {
                self.entries.clone()
            } else {
                self.installer_entries.clone()
            };
            Ok(Name { id, files })
        }

        async fn close(&mut self, id: u32, _: String) -> Result<Status, StatusCode> {
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: String::new(),
                language_tag: String::new(),
            })
        }
    }

    #[test]
    fn first_selection_and_reconnect_distinguish_setup_artifacts_from_data() {
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            for (entries, configured, action) in [
                (
                    &[
                        "certs",
                        "nginx-config.lock",
                        "cloudflare-origin.lock",
                        "star-ssh-helper",
                    ][..],
                    true,
                    TargetAction::UseExisting,
                ),
                (&["star-ssh-helper"][..], false, TargetAction::Initialize),
                (
                    &[
                        "star-ssh-helper",
                        "nginx-config.lock",
                        "cloudflare-origin.lock",
                        "site-certs",
                        "star-ssh-helper.upload.9d131b86-3251-49cc-8335-753b66bc7918",
                    ][..],
                    false,
                    TargetAction::Initialize,
                ),
            ] {
                let sftp = default_dir_session(entries, &["nginx-install"]).await;
                let info = lookup_remote_data_dir(&sftp).await.unwrap();
                assert_eq!(info.configured, configured);
                assert_eq!(
                    info.path,
                    if configured {
                        DEFAULT_REMOTE_DATA_DIR
                    } else {
                        ""
                    }
                );
                assert_eq!(info.suggested_path, DEFAULT_REMOTE_DATA_DIR);
                assert_eq!(
                    plan_data_dir_change(&sftp, DEFAULT_REMOTE_DATA_DIR)
                        .await
                        .unwrap()
                        .action,
                    action
                );
            }
        });
    }

    #[test]
    fn only_observed_persistent_entries_migrate_and_conflicts_identify_the_entry() {
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let root = [
                "certs",
                "site-certs",
                "nginx-config.lock",
                "star-ssh-helper",
            ];
            let sftp = default_dir_session(&root, &["nginx-install"]).await;
            let plan = plan_data_dir_change(&sftp, "/new-data").await.unwrap();
            assert_eq!(
                plan.action,
                TargetAction::CopyFromSource(vec!["certs".into()])
            );
            let sftp = default_dir_session(&root, &["foreign-data"]).await;
            let error = plan_data_dir_change(&sftp, DEFAULT_REMOTE_DATA_DIR)
                .await
                .unwrap_err();
            assert!(error.contains("site-certs"));
            let sftp = default_dir_session(
                &["star-ssh-helper", "nginx-config.lock", ".other.lock"],
                &[],
            )
            .await;
            let error = plan_data_dir_change(&sftp, DEFAULT_REMOTE_DATA_DIR)
                .await
                .unwrap_err();
            assert!(error.contains(DEFAULT_REMOTE_DATA_DIR) && error.contains(".other.lock"));
        });
    }

    #[test]
    fn only_verified_site_migrations_can_retire_old_files() {
        let mut change = DataDirChange {
            source: "/data one".into(),
            action: TargetAction::CopyFromSource(vec!["programs".into()]),
        };
        assert!(!change.copies_site_data());
        for name in ["certs", "nginx", "websites"] {
            change.action = TargetAction::CopyFromSource(vec![name.into()]);
            assert!(change.copies_site_data());
        }
        for response in [
            serde_json::json!({"ok":true,"updated":0}),
            serde_json::json!({"ok":true,"migratedFrom":"/elsewhere"}),
            serde_json::json!({"ok":false,"migratedFrom":"/data one","migratedTo":"/new"}),
            serde_json::json!({"ok":true,"migratedFrom":"/data one","migratedTo":"/wrong"}),
            serde_json::json!({"ok":true,"migratedFrom":"/data one"}),
        ] {
            assert!(change.verify_rewrite("/new", &response).is_err());
        }
        assert!(change
            .verify_rewrite(
                "/new",
                &serde_json::json!({"ok":true,"migratedFrom":"/data one","migratedTo":"/new"})
            )
            .is_ok());
    }

    #[tokio::test]
    async fn incomplete_migration_cannot_be_selected_or_finalized() {
        let entries = ["certs", PENDING_MIGRATION];
        let sftp = default_dir_session(&entries, &[]).await;
        assert!(plan_data_dir_change(&sftp, DEFAULT_REMOTE_DATA_DIR)
            .await
            .unwrap_err()
            .contains("未完成"));
        let names = ["certs".to_string()];
        assert!(verify_site_copy(&classify_names(entries), &names).is_ok());
        assert!(verify_site_copy(&classify_names(["certs"]), &names).is_err());
        assert!(verify_site_copy(&classify_names([PENDING_MIGRATION]), &names).is_err());
    }

    #[test]
    fn classifies_empty_and_helper_only() {
        assert_eq!(
            classify_names([
                "star-ssh-helper",
                "_data_location.json",
                "star-ssh-helper.upload.9d131b86-3251-49cc-8335-753b66bc7918",
                "_data_location.json.tmp.9d131b86-3251-49cc-8335-753b66bc7918",
                ".star-ssh-data-copy.9d131b86-3251-49cc-8335-753b66bc7918",
                "cloudflare-origin.lock",
                "nginx-config.lock",
            ]),
            RemoteDataDirContents::default()
        );
    }

    #[test]
    fn classifies_starssh_layout() {
        assert_eq!(
            classify_names([
                "nginx",
                "certs",
                "_star_ssh.json",
                "star-ssh-helper",
                "cloudflare-origin.lock",
                "star-ssh-helper.upload.9d131b86-3251-49cc-8335-753b66bc7918",
            ]),
            RemoteDataDirContents {
                persistent: vec!["nginx".into(), "certs".into(), "_star_ssh.json".into()],
                foreign: None
            }
        );
    }

    #[test]
    fn classifies_foreign_files() {
        for name in [
            "apps",
            "readme.txt",
            "_groups.json",
            "unrelated.lock",
            "star-ssh-helper.upload.notes.txt",
            "star-ssh-helper.upload.620.1780410356123",
            "star-ssh-helper.upload.12.",
            "star-ssh-helper.upload.1.2.bak",
        ] {
            assert_eq!(
                classify_names(["nginx", "nginx-config.lock", name]),
                RemoteDataDirContents {
                    persistent: vec!["nginx".to_string()],
                    foreign: Some(name.to_string())
                }
            );
        }
    }

    #[test]
    fn parses_valid_pointer_and_recovers_from_interrupted_writes() {
        assert_eq!(
            parse_remote_pointer(br#"{"path":" /opt/star-ssh-data "}"#).as_deref(),
            Some("/opt/star-ssh-data")
        );
        assert_eq!(parse_remote_pointer(br#"{"path":"/opt"#), None);
        assert_eq!(parse_remote_pointer(b""), None);
        assert_eq!(parse_remote_pointer(br#"{"path":"relative"}"#), None);
        assert_eq!(
            parse_remote_pointer(br#"{"path":"/var//lib/./star-ssh/"}"#).as_deref(),
            Some(DEFAULT_REMOTE_DATA_DIR)
        );
    }

    #[test]
    fn rejects_relative_paths() {
        assert!(validate_remote_path("var/lib/star-ssh").is_err());
        assert!(validate_remote_path("/var/lib/../etc").is_err());
        assert!(validate_remote_path("/opt/star-ssh-data").is_ok());
    }
}
