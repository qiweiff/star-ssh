use crate::{
    ai_ssh::{list_connection_ids, lock_connection_id_updates, CONNECTION_IDS_FILE},
    config_sync::{changed, ensure_configuration_dir as ensure_data_dir},
    connection_file,
    connection_groups::ConnectionGroups,
    file_replace::LocalDownload,
    local_ipc::write_private_file,
    models::{RecentConnectionMeta, SaveConnectionRequest, SavedConnection, ScriptLibraryItem},
    paths::{current_timestamp, sanitize_file_segment},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cmp::Ordering,
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::AppHandle;
use uuid::Uuid;

#[tauri::command]
pub(crate) fn list_saved_connections(app: AppHandle) -> Result<Vec<SavedConnection>, String> {
    let _lock = lock_connection_id_updates()?;
    let files = read_saved_connection_files(&ensure_data_dir(&app)?)?;
    Ok(sorted_connections(files))
}

#[tauri::command]
pub(crate) fn get_saved_connection(app: AppHandle, id: String) -> Result<SavedConnection, String> {
    let _lock = lock_connection_id_updates()?;
    let dir = ensure_data_dir(&app)?;
    let _files = crate::config_sync::lock_profile_writes(&dir)?;
    read_connection_file(&dir, &id)?
        .filter(|record| record.id == id)
        .ok_or_else(|| "这条连接已被删除或不在当前账号中".into())
}

pub(crate) fn list_group_connections(
    data_dir: &Path,
    group: &str,
) -> Result<Vec<SavedConnection>, String> {
    let mut files = read_saved_connection_files(data_dir)?;
    files.retain(|(_, connection)| connection.groups.contains(group));
    files.sort_by(|(_, a), (_, b)| compare_in_group(a, b, group));
    Ok(files
        .into_iter()
        .map(|(_, connection)| connection)
        .collect())
}

fn sorted_connections(files: Vec<(PathBuf, SavedConnection)>) -> Vec<SavedConnection> {
    let mut connections: Vec<_> = files
        .into_iter()
        .map(|(_, connection)| connection)
        .collect();
    connections.sort_by(|a, b| {
        a.groups
            .first()
            .cmp(&b.groups.first())
            .then_with(|| compare_ties(a, b))
    });
    connections
}

fn compare_in_group(left: &SavedConnection, right: &SavedConnection, group: &str) -> Ordering {
    left.groups
        .order_in(group)
        .cmp(&right.groups.order_in(group))
        .then_with(|| compare_ties(left, right))
}

fn compare_ties(left: &SavedConnection, right: &SavedConnection) -> Ordering {
    left.created_at
        .cmp(&right.created_at)
        .then_with(|| left.id.cmp(&right.id))
}

fn read_saved_connection_files(data_dir: &Path) -> Result<Vec<(PathBuf, SavedConnection)>, String> {
    connection_paths(data_dir)?
        .into_iter()
        .map(|path| {
            let connection = read_connection_path(&path)?;
            Ok((path, connection))
        })
        .collect()
}

pub(crate) fn connection_paths(data_dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    for entry in
        fs::read_dir(data_dir).map_err(|error| format!("Could not read data folder: {error}"))?
    {
        let entry = entry.map_err(|error| format!("Could not read connection file: {error}"))?;
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("json") {
            continue;
        }
        // Skip groups file and other internal files
        let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if file_name.starts_with('_') {
            continue;
        }

        files.push(path);
    }
    Ok(files)
}

pub(crate) fn read_connection_document(path: &Path) -> Result<(SavedConnection, Value), String> {
    let parse_error = |error| format!("Could not parse {}: {error}", path.display());
    let mut doc: Value =
        serde_json::from_slice(&connection_file::read(path)?).map_err(parse_error)?;
    if doc.get("extraGroupIds").is_some() {
        let group_ids = path.with_file_name(crate::config_sync::local::GROUP_IDS);
        let ids: std::collections::BTreeMap<String, String> =
            crate::config_sync::local::read_optional(&group_ids)?;
        let names = ids.into_iter().map(|(name, id)| (id, name)).collect();
        ConnectionGroups::restore_local_extras(&mut doc, &names)?;
    }
    let saved = SavedConnection::deserialize(&doc).map_err(parse_error)?;
    Ok((saved, doc))
}

fn read_connection_path(path: &Path) -> Result<SavedConnection, String> {
    read_connection_document(path).map(|(connection, _)| connection)
}

pub(crate) fn read_connection_file(
    data_dir: &Path,
    id: &str,
) -> Result<Option<SavedConnection>, String> {
    let path = data_dir.join(format!("{}.json", sanitize_file_segment(id)));
    if !path.exists() {
        return Ok(None);
    }
    read_connection_path(&path).map(Some)
}

#[tauri::command]
pub(crate) fn save_connection(
    app: AppHandle,
    request: SaveConnectionRequest,
    expected: Option<SavedConnection>,
) -> Result<SavedConnection, String> {
    let _lock = lock_connection_id_updates()?;
    let data_dir = ensure_data_dir(&app)?;
    let _files_lock = crate::config_sync::lock_profile_writes(&data_dir)?;
    let connection = save_connection_in(&data_dir, request, expected)?;
    changed(&app);
    Ok(connection)
}

fn save_connection_in(
    data_dir: &Path,
    request: SaveConnectionRequest,
    expected: Option<SavedConnection>,
) -> Result<SavedConnection, String> {
    let now = current_timestamp()?;
    let existing = match request.id.as_deref() {
        Some(id) => read_connection_file(data_dir, id)?,
        None => None,
    };
    // A host-key decision during editing must not turn an unchanged draft into a copy.
    let mut expected = expected;
    if let (Some(base), Some(current)) = (&mut expected, &existing) {
        base.host_key_fingerprint
            .clone_from(&current.host_key_fingerprint);
        base.host_key_unverified = current.host_key_unverified;
    }
    if expected.is_some() && expected.as_ref() != existing.as_ref() {
        return Err("连接草稿版本已过期".into());
    }
    let id = existing
        .as_ref()
        .map(|connection| connection.id.clone())
        .unwrap_or_else(new_connection_id);
    let name = request.name.unwrap_or_else(|| {
        format!(
            "{}@{}:{}",
            request.username.trim(),
            request.host.trim(),
            request.port
        )
    });
    let created_at = existing
        .as_ref()
        .map(|connection| connection.created_at)
        .unwrap_or(now);
    let groups =
        ConnectionGroups::selected(request.groups, existing.as_ref().map(|c| &c.groups), now);

    let totp_secret = request
        .totp_secret
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if let Some(value) = &totp_secret {
        crate::ssh_totp::validate_ssh_totp(value)?;
    }
    let same_server = existing
        .as_ref()
        .filter(|old| old.port == request.port && old.host.eq_ignore_ascii_case(&request.host));
    let connection = SavedConnection {
        host_key_fingerprint: same_server.and_then(|old| old.host_key_fingerprint.clone()),
        host_key_unverified: same_server.is_some_and(|old| old.host_key_unverified),
        id: id.clone(),
        name,
        host: request.host,
        port: request.port,
        username: request.username,
        auth_type: request.auth_type,
        password: request.password,
        private_key: request.private_key,
        private_key_passphrase: request.private_key_passphrase,
        totp_secret,
        auto_load_file_manager: request.auto_load_file_manager,
        install_star_ssh_helper: request.install_star_ssh_helper,
        enable_x11_forwarding: request.enable_x11_forwarding,
        x11_display: request.x11_display,
        groups,
        notes: request.notes,
        created_at,
        updated_at: now,
    };
    let path = data_dir.join(format!("{id}.json"));
    let content = serde_json::to_vec_pretty(&connection)
        .map_err(|error| format!("Could not serialize connection: {error}"))?;
    if let Some(old) = &existing {
        revoke_changed_target(data_dir, old, &connection)?;
    }
    connection_file::write(&path, &content)?;
    Ok(connection)
}

// Revoke before replacing the saved target. On write failure the safe state
// is to require reauthorization, even if the previous connection is retained.
fn revoke_changed_target(
    dir: &Path,
    old: &SavedConnection,
    new: &SavedConnection,
) -> Result<(), String> {
    if old.host == new.host && old.port == new.port && old.username == new.username {
        return Ok(());
    }
    let mut aliases = list_connection_ids(dir)?;
    let mut changed = false;
    for record in &mut aliases {
        if record.connection_id == old.id && record.enabled {
            record.enabled = false;
            changed = true;
        }
    }
    if changed {
        crate::ai_ssh::write_connection_ids(dir, &aliases)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn import_saved_connection(
    app: AppHandle,
    path: PathBuf,
) -> Result<SavedConnection, String> {
    let _lock = lock_connection_id_updates()?;
    let data_dir = ensure_data_dir(&app)?;
    let _files_lock = crate::config_sync::lock_profile_writes(&data_dir)?;
    let saved = import_saved_connection_file(&data_dir, &path)?;
    changed(&app);
    Ok(saved)
}

fn import_saved_connection_file(data_dir: &Path, source: &Path) -> Result<SavedConnection, String> {
    if !source
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
    {
        return Err("请选择 StarSSH 连接 JSON 文件".into());
    }

    let content = fs::read_to_string(source).map_err(|error| format!("无法读取文件：{error}"))?;
    let content = content.trim_start_matches('\u{feff}');
    if !content.trim_start().starts_with('{') {
        return Err("文件应包含一条 StarSSH 连接记录".into());
    }
    let invalid_format = |error: serde_json::Error| {
        format!(
            "StarSSH 连接格式无效（第 {} 行，第 {} 列）",
            error.line(),
            error.column()
        )
    };
    let document: Value = serde_json::from_str(content).map_err(invalid_format)?;
    if document.get("extraGroupIds").is_some() {
        return Err(
            "文件包含无法在本机还原的分组 ID，请在来源设备升级 StarSSH 后重新导出连接".into(),
        );
    }
    let mut connection: SavedConnection = serde_json::from_value(document)
        .map_err(|_| "StarSSH 连接格式无效，请检查连接字段和分组信息")?;
    if connection.host.trim().is_empty()
        || connection.username.trim().is_empty()
        || connection.port == 0
    {
        return Err("连接记录中的主机、账号或端口无效".into());
    }
    if !matches!(
        connection.auth_type.as_str(),
        "password" | "privateKey" | "keyboardInteractive"
    ) {
        return Err("连接记录中的认证方式无效".into());
    }
    if let Some(value) = &connection.totp_secret {
        crate::ssh_totp::validate_ssh_totp(value)?;
    }

    // A plaintext file can never grant trust, even if it claims to be verified.
    if let Some(pin) = &connection.host_key_fingerprint {
        crate::host_keys::validate_fingerprint(pin)?;
    }
    connection.host_key_unverified = connection.host_key_fingerprint.is_some();
    connection.id = new_connection_id();
    let destination = data_dir.join(format!("{}.json", connection.id));
    let content = serde_json::to_vec_pretty(&connection)
        .map_err(|error| format!("无法序列化连接：{error}"))?;
    connection_file::write(&destination, &content)?;
    Ok(connection)
}

const GROUPS_FILE: &str = "_groups.json";
const RECENT_CONNECTIONS_FILE: &str = "_recent_connections.json";
const SCRIPTS_FILE: &str = "_scripts.json";

#[tauri::command]
pub(crate) fn list_custom_groups(app: AppHandle) -> Result<Vec<String>, String> {
    read_custom_groups(&ensure_data_dir(&app)?.join(GROUPS_FILE))
}

#[tauri::command]
pub(crate) fn connection_group_catalog(app: AppHandle) -> Result<Value, String> {
    let _lock = lock_connection_id_updates()?;
    let dir = ensure_data_dir(&app)?;
    let _files = crate::config_sync::lock_profile_writes(&dir)?;
    let identities: std::collections::BTreeMap<String, String> =
        crate::config_sync::local::read_optional(&dir.join(crate::config_sync::local::GROUP_IDS))?;
    Ok(json!({ "groups": read_custom_groups(&dir.join(GROUPS_FILE))?, "ids": identities }))
}

pub(crate) fn read_custom_groups(path: &Path) -> Result<Vec<String>, String> {
    if !path.exists() {
        return Ok(vec![String::new()]);
    }
    let content =
        fs::read_to_string(path).map_err(|error| format!("Could not read groups: {error}"))?;
    let mut groups: Vec<String> = serde_json::from_str(&content)
        .map_err(|error| format!("Could not parse groups: {error}"))?;
    // The built-in section has no group ID. Keep its first position, or default
    // to the top, without rewriting the file during startup or sync reads.
    let default_index = groups.iter().position(String::is_empty).unwrap_or(0);
    groups.retain(|name| !name.is_empty());
    groups.insert(default_index, String::new());
    Ok(groups)
}

fn validate_group_order(groups: &[String]) -> Result<(), String> {
    if groups.iter().filter(|name| name.is_empty()).count() != 1 {
        return Err("分组列表必须且只能包含一个默认分组".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn save_custom_groups(
    app: AppHandle,
    groups: Vec<String>,
    expected: Option<Vec<String>>,
) -> Result<(), String> {
    let _lock = lock_connection_id_updates()?;
    let dir = ensure_data_dir(&app)?;
    let _files = crate::config_sync::lock_profile_writes(&dir)?;
    let path = dir.join(GROUPS_FILE);
    if let Some(base) = expected {
        if base != read_custom_groups(&path)? {
            return Err("分组列表已更新，请重试".into());
        }
    }
    write_custom_groups(&path, &groups)?;
    changed(&app);
    Ok(())
}

fn write_custom_groups(path: &Path, groups: &[String]) -> Result<(), String> {
    validate_group_order(groups)?;
    let content = serde_json::to_string_pretty(&groups)
        .map_err(|error| format!("Could not serialize groups: {error}"))?;
    write_private_file(path, content.as_bytes())
        .map_err(|error| format!("Could not write groups: {error}"))
}

pub(crate) fn ensure_connection_group(data_dir: &Path, group: &str) -> Result<(), String> {
    let path = data_dir.join(GROUPS_FILE);
    let mut groups = read_custom_groups(&path)?;
    if !groups.iter().any(|name| name == group) {
        if list_group_connections(data_dir, group)?.is_empty() {
            return Err("找不到该分组".into());
        }
        // Keep an implicit group available after its last server moves out.
        groups.push(group.to_string());
        write_custom_groups(&path, &groups)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn delete_custom_group(app: AppHandle, group: String) -> Result<(), String> {
    delete_custom_group_in(&ensure_data_dir(&app)?, &group)?;
    changed(&app);
    Ok(())
}

fn delete_custom_group_in(data_dir: &Path, group: &str) -> Result<(), String> {
    let _lock = lock_connection_id_updates()?;
    let _files = crate::config_sync::lock_profile_writes(data_dir)?;
    if group.is_empty() || !list_group_connections(data_dir, group)?.is_empty() {
        return Err("只能删除已命名的空分组".into());
    }
    let path = data_dir.join(GROUPS_FILE);
    let mut groups = read_custom_groups(&path)?;
    groups.retain(|name| name != group);
    let mut changes = Vec::new();
    if let Some(change) = stage_group_id_change(data_dir, group, None)? {
        changes.push(change);
    }
    if path.exists() {
        changes.push(stage_group_list_change(path, &groups)?);
    }
    commit_group_changes(changes)
}

#[tauri::command]
pub(crate) fn rename_connection_group(
    app: AppHandle,
    old_name: String,
    new_name: String,
) -> Result<(Vec<String>, Vec<SavedConnection>), String> {
    let result = rename_connection_group_in(&ensure_data_dir(&app)?, &old_name, new_name.trim())?;
    changed(&app);
    Ok(result)
}

fn rename_connection_group_in(
    data_dir: &Path,
    old_name: &str,
    new_name: &str,
) -> Result<(Vec<String>, Vec<SavedConnection>), String> {
    let _lock = lock_connection_id_updates()?;
    let _files_lock = crate::config_sync::lock_profile_writes(data_dir)?;
    if old_name.is_empty() || new_name.is_empty() {
        return Err("分组名称不能为空".into());
    }

    let groups_path = data_dir.join(GROUPS_FILE);
    let mut groups = read_custom_groups(&groups_path)?;
    let mut connections = read_saved_connection_files(data_dir)?;
    if old_name == new_name {
        return Ok((groups, sorted_connections(connections)));
    }
    if groups.iter().any(|name| name == new_name)
        || connections
            .iter()
            .any(|(_, connection)| connection.groups.contains(new_name))
    {
        return Err("该分组名称已存在".into());
    }

    let mut replacements = Vec::new();
    let updated_at = current_timestamp()?;
    for (path, connection) in &mut connections {
        if !connection.groups.contains(old_name) {
            continue;
        }
        connection.groups.move_from(old_name, new_name, false)?;
        replacements.push(stage_connection_update(path, |document| {
            connection.groups.write_to(document);
            document["updatedAt"] = json!(updated_at);
        })?);
        connection.updated_at = updated_at;
    }

    let mut custom_group_found = false;
    for group in &mut groups {
        if group == old_name {
            *group = new_name.into();
            custom_group_found = true;
        }
    }
    if !custom_group_found && replacements.is_empty() {
        return Err("找不到要重命名的分组".into());
    }
    if let Some(change) = stage_group_id_change(data_dir, old_name, Some(new_name))? {
        replacements.push(change);
    }
    let identity_path = data_dir.join(crate::config_sync::local::GROUP_IDS);
    let mut identities: std::collections::BTreeMap<String, String> =
        crate::config_sync::local::read_optional(&identity_path)?;
    if let Some(id) = identities.remove(old_name) {
        identities.insert(new_name.to_owned(), id);
        let content = serde_json::to_vec(&identities).map_err(|e| e.to_string())?;
        let original = fs::read(&identity_path).map_err(|e| e.to_string())?;
        replacements.push((
            identity_path.clone(),
            stage_group_file(&identity_path, &content)?,
            Some(stage_group_file(&identity_path, &original)?),
        ));
    }
    if custom_group_found {
        replacements.push(stage_group_list_change(groups_path, &groups)?);
    }
    commit_group_changes(replacements)?;
    Ok((groups, sorted_connections(connections)))
}

type GroupFileChange = (PathBuf, LocalDownload, Option<LocalDownload>);

fn stage_connection_update(
    path: &Path,
    update: impl FnOnce(&mut Value),
) -> Result<GroupFileChange, String> {
    let original =
        fs::read(path).map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let mut document: Value =
        serde_json::from_slice(&connection_file::decrypt(path, &original)?)
            .map_err(|error| format!("Could not parse {}: {error}", path.display()))?;
    update(&mut document);
    let updated = serde_json::to_vec_pretty(&document)
        .map_err(|error| format!("Could not serialize connection: {error}"))?;
    Ok((
        path.to_path_buf(),
        connection_file::stage(path, &updated)?,
        Some(stage_group_file(path, &original)?),
    ))
}

fn stage_group_id_change(
    data_dir: &Path,
    old_name: &str,
    new_name: Option<&str>,
) -> Result<Option<GroupFileChange>, String> {
    let mut ids = list_connection_ids(data_dir)?;
    if !ids.iter().any(|id| id.group.as_deref() == Some(old_name)) {
        return Ok(None);
    }
    match new_name {
        Some(new_name) => {
            for id in &mut ids {
                if id.group.as_deref() == Some(old_name) {
                    id.group = Some(new_name.to_string());
                }
            }
        }
        None => ids.retain(|id| id.group.as_deref() != Some(old_name)),
    }
    let path = data_dir.join(CONNECTION_IDS_FILE);
    let original =
        fs::read(&path).map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let updated = serde_json::to_vec_pretty(&ids.into_iter().map(crate::ai_ssh::AiConnectionIdRecord::on_disk).collect::<Vec<_>>())
        .map_err(|error| format!("Could not serialize AI connection IDs: {error}"))?;
    let replacement = stage_group_file(&path, &updated)?;
    let backup = stage_group_file(&path, &original)?;
    Ok(Some((path, replacement, Some(backup))))
}

fn stage_group_list_change(path: PathBuf, groups: &[String]) -> Result<GroupFileChange, String> {
    let updated = serde_json::to_vec_pretty(groups)
        .map_err(|error| format!("Could not serialize groups: {error}"))?;
    let replacement = stage_group_file(&path, &updated)?;
    Ok((path, replacement, None))
}

fn commit_group_changes(replacements: Vec<GroupFileChange>) -> Result<(), String> {
    // Install the group list last. Restore any files already replaced if a commit fails.
    let mut committed = Vec::<(PathBuf, Option<LocalDownload>)>::new();
    for (path, replacement, backup) in replacements {
        if let Err(error) = replacement.commit() {
            let mut message = format!("Could not replace {}: {error}", path.display());
            for (path, backup) in committed.into_iter().rev() {
                let restore = match backup {
                    Some(backup) => backup.commit(),
                    None => fs::remove_file(&path),
                };
                if let Err(error) = restore {
                    message.push_str(&format!("\nCould not restore {}: {error}", path.display()));
                }
            }
            return Err(message);
        }
        committed.push((path, backup));
    }
    Ok(())
}

fn stage_group_file(path: &Path, content: &[u8]) -> Result<LocalDownload, String> {
    let mut replacement = LocalDownload::new(path)
        .map_err(|error| format!("Could not stage {}: {error}", path.display()))?;
    let file = replacement.file.as_mut().expect("staged file is open");
    #[cfg(unix)]
    file.set_permissions(
        fs::metadata(path)
            .map_err(|error| format!("Could not read permissions for {}: {error}", path.display()))?
            .permissions(),
    )
    .map_err(|error| format!("Could not stage {}: {error}", path.display()))?;
    file.write_all(content)
        .map_err(|error| format!("Could not stage {}: {error}", path.display()))?;
    Ok(replacement)
}

#[tauri::command]
pub(crate) fn list_script_library(app: AppHandle) -> Result<Vec<ScriptLibraryItem>, String> {
    read_scripts(&ensure_data_dir(&app)?.join(SCRIPTS_FILE))
}
fn read_scripts(path: &Path) -> Result<Vec<ScriptLibraryItem>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }

    let content =
        fs::read_to_string(&path).map_err(|error| format!("Could not read scripts: {error}"))?;
    let mut scripts: Vec<ScriptLibraryItem> = serde_json::from_str(&content)
        .map_err(|error| format!("Could not parse scripts: {error}"))?;
    scripts.sort_by(|left, right| {
        left.sort_order
            .cmp(&right.sort_order)
            .then_with(|| right.created_at.cmp(&left.created_at))
    });
    Ok(scripts)
}

#[tauri::command]
pub(crate) fn save_script_library(
    app: AppHandle,
    scripts: Vec<ScriptLibraryItem>,
    expected: Option<Vec<ScriptLibraryItem>>,
) -> Result<(), String> {
    let _lock = lock_connection_id_updates()?;
    let dir = ensure_data_dir(&app)?;
    let _files = crate::config_sync::lock_profile_writes(&dir)?;
    let path = dir.join(SCRIPTS_FILE);
    if let Some(base) = expected {
        if base != read_scripts(&path)? {
            return Err("脚本库已更新，请再次保存草稿".into());
        }
    }
    let content = serde_json::to_string_pretty(&scripts)
        .map_err(|error| format!("Could not serialize scripts: {error}"))?;
    write_private_file(&path, content.as_bytes())
        .map_err(|error| format!("Could not write scripts: {error}"))?;
    changed(&app);
    Ok(())
}

#[tauri::command]
pub(crate) fn delete_saved_connection(app: AppHandle, id: String) -> Result<(), String> {
    let _lock = lock_connection_id_updates()?;
    let data_dir = ensure_data_dir(&app)?;
    let _files_lock = crate::config_sync::lock_profile_writes(&data_dir)?;
    let path = data_dir.join(format!("{}.json", sanitize_file_segment(&id)));
    if path.exists() {
        fs::remove_file(path).map_err(|error| format!("Could not delete connection: {error}"))?;
    }
    let mut aliases = list_connection_ids(&data_dir)?;
    if aliases.iter().any(|record| record.connection_id == id) {
        aliases.retain(|record| record.connection_id != id);
        crate::ai_ssh::write_connection_ids(&data_dir, &aliases)?;
    }
    let mut metadata = read_recent_connection_metadata(&data_dir)?;
    metadata.retain(|item| item.id != id);
    write_recent_connection_metadata(&data_dir, &metadata)?;
    changed(&app);
    Ok(())
}

#[tauri::command]
pub(crate) fn read_private_key_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|error| format!("Could not read private key file: {error}"))
}

#[tauri::command]
pub(crate) fn export_saved_connection(
    app: AppHandle,
    id: String,
    path: PathBuf,
) -> Result<(), String> {
    let _lock = lock_connection_id_updates()?;
    let root = crate::paths::ensure_data_dir(&app)?;
    export_saved_connection_to(
        &crate::config_sync::configuration_dir(&root)?,
        &root,
        &id,
        &path,
    )
}

fn export_saved_connection_to(
    data_dir: &Path,
    root: &Path,
    id: &str,
    destination: &Path,
) -> Result<(), String> {
    let parent = destination.parent().ok_or("请选择导出位置")?;
    let parent = parent
        .canonicalize()
        .map_err(|error| format!("无法打开导出目录：{error}"))?;
    let root = root
        .canonicalize()
        .map_err(|error| format!("无法打开应用数据目录：{error}"))?;
    if parent.starts_with(&root) {
        return Err("请选择应用数据目录以外的位置导出连接文件".into());
    }
    let name = destination.file_name().ok_or("请输入导出文件名")?;
    let source = data_dir.join(format!("{}.json", sanitize_file_segment(id)));
    let (connection, mut doc) = read_connection_document(&source)?;
    let known = crate::host_keys::known_hosts(data_dir)?;
    let trusted = known.get(&crate::host_keys::identity(
        &connection.host,
        connection.port,
    ));
    if let (Some(trusted), Some(pin)) = (trusted, &connection.host_key_fingerprint) {
        if pin != trusted {
            return Err("本机信任的指纹与连接记录不一致，请连接并核对后再导出".into());
        }
    }
    if let Some(pin) = trusted {
        doc["hostKeyFingerprint"] = json!(pin);
    }
    doc.as_object_mut().unwrap().remove("hostKeyUnverified");
    let content = serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?;
    write_private_file(&parent.join(name), &content)
        .map_err(|error| format!("无法导出连接文件：{error}"))?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionDropTarget {
    source_group: String,
    group: String,
    anchor_id: Option<String>,
    above: bool,
    keep_source: bool,
}

#[tauri::command]
pub(crate) fn move_saved_connection(
    app: AppHandle,
    id: String,
    target: ConnectionDropTarget,
) -> Result<Vec<SavedConnection>, String> {
    let result = move_saved_connection_in(&ensure_data_dir(&app)?, &id, target)?;
    changed(&app);
    Ok(result)
}

fn move_saved_connection_in(
    data_dir: &Path,
    id: &str,
    target: ConnectionDropTarget,
) -> Result<Vec<SavedConnection>, String> {
    let _lock = lock_connection_id_updates()?;
    let _files_lock = crate::config_sync::lock_profile_writes(data_dir)?;
    let files = read_saved_connection_files(data_dir)?;
    let group = target.group.as_str();
    let (mut destination, mut remaining): (Vec<_>, Vec<_>) = files
        .into_iter()
        .partition(|(_, connection)| connection.groups.contains(group));
    destination.sort_by(|(_, left), (_, right)| compare_in_group(left, right, group));

    let source_position = destination
        .iter()
        .position(|(_, connection)| connection.id == id);
    let mut source = match source_position {
        Some(index) => destination.remove(index),
        None => {
            let index = remaining
                .iter()
                .position(|(_, connection)| connection.id == id)
                .ok_or("找不到要移动的连接")?;
            remaining.remove(index)
        }
    };
    source
        .1
        .groups
        .move_from(&target.source_group, group, target.keep_source)?;
    let insert_at = match target.anchor_id.as_deref() {
        Some(anchor) => {
            let anchor_index = destination
                .iter()
                .position(|(_, connection)| connection.id == anchor)
                .ok_or("找不到目标连接")?;
            anchor_index + if target.above { 0 } else { 1 }
        }
        None => {
            if destination.is_empty()
                && !group.is_empty()
                && source_position.is_none()
                && !read_custom_groups(&data_dir.join(GROUPS_FILE))?
                    .iter()
                    .any(|name| name == group)
            {
                return Err("找不到目标分组".into());
            }
            destination.len()
        }
    };

    destination.insert(insert_at, source);
    if source_position == Some(insert_at) {
        remaining.extend(destination);
        return Ok(sorted_connections(remaining));
    }

    let mut replacements = Vec::new();
    for (index, (path, connection)) in destination.iter_mut().enumerate() {
        let order = index as u64;
        let moved_group = connection.id == id && target.source_group != group;
        if connection.groups.order_in(group) == Some(order) && !moved_group {
            continue;
        }
        connection.groups.set_order(group, order);
        if moved_group {
            connection.updated_at = current_timestamp()?;
        }
        replacements.push(stage_connection_update(path, |document| {
            connection.groups.write_to(document);
            if moved_group {
                document["updatedAt"] = json!(connection.updated_at);
            }
        })?);
    }
    commit_group_changes(replacements)?;
    remaining.extend(destination);
    Ok(sorted_connections(remaining))
}

#[tauri::command]
pub(crate) fn list_recent_connection_metadata(
    app: AppHandle,
) -> Result<Vec<RecentConnectionMeta>, String> {
    read_recent_connection_metadata(&ensure_data_dir(&app)?)
}

#[tauri::command]
pub(crate) fn mark_recent_connection(app: AppHandle, id: String) -> Result<(), String> {
    let _lock = lock_connection_id_updates()?;
    let data_dir = ensure_data_dir(&app)?;
    let _files = crate::config_sync::lock_profile_writes(&data_dir)?;
    let now = current_timestamp()?;
    let mut metadata = read_recent_connection_metadata(&data_dir)?;
    if let Some(item) = metadata.iter_mut().find(|item| item.id == id) {
        item.last_connected_at = now;
    } else {
        metadata.push(RecentConnectionMeta {
            id,
            last_connected_at: now,
        });
    }
    write_recent_connection_metadata(&data_dir, &metadata)?;
    changed(&app);
    Ok(())
}

fn read_recent_connection_metadata(dir: &Path) -> Result<Vec<RecentConnectionMeta>, String> {
    let path = dir.join(RECENT_CONNECTIONS_FILE);
    if !path.exists() {
        return Ok(Vec::new());
    }

    let content = fs::read_to_string(&path)
        .map_err(|error| format!("Could not read recent connections: {error}"))?;
    serde_json::from_str(&content)
        .map_err(|error| format!("Could not parse recent connections: {error}"))
}

fn write_recent_connection_metadata(
    dir: &Path,
    metadata: &[RecentConnectionMeta],
) -> Result<(), String> {
    let path = dir.join(RECENT_CONNECTIONS_FILE);
    let content = serde_json::to_string_pretty(metadata)
        .map_err(|error| format!("Could not serialize recent connections: {error}"))?;
    write_private_file(&path, content.as_bytes())
        .map_err(|error| format!("Could not write recent connections: {error}"))
}

fn new_connection_id() -> String {
    format!("conn-{}", Uuid::new_v4().simple())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_plaintext_storage_and_exports_encrypted_connections_as_json() {
        let root = std::env::temp_dir().join(format!("starssh-storage-{}", Uuid::new_v4()));
        let data_dir = root.join("app");
        fs::create_dir_all(&data_dir).unwrap();
        let id = "conn-test";
        let source = data_dir.join(format!("{id}.json"));
        let original = serde_json::to_vec_pretty(&json!({
            "id": id, "name": "Example", "host": "example.invalid", "port": 22,
            "username": "test", "authType": "privateKey", "password": "",
            "privateKey": "private key fixture", "privateKeyPassphrase": "old passphrase",
            "autoLoadFileManager": false, "installStarSshHelper": false,
            "enableX11Forwarding": false, "x11Display": "", "group": "", "order": 1,
            "notes": "", "createdAt": 1, "updatedAt": 1, "extra": {"preserve": true},
        }))
        .unwrap();
        fs::write(&source, &original).unwrap();
        assert!(read_connection_file(&data_dir, id).is_err());
        assert_eq!(fs::read(&source).unwrap(), original);

        connection_file::write(&source, &original).unwrap();
        let encrypted = fs::read(&source).unwrap();
        assert!(connection_file::is_encrypted(&encrypted));
        assert!(!encrypted.windows(14).any(|part| part == b"old passphrase"));
        let mut tampered = encrypted.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(connection_file::decrypt(&source, &tampered).is_err());
        assert!(export_saved_connection_to(&data_dir, &data_dir, id, &source).is_err());
        let export = root.join("share.json");
        export_saved_connection_to(&data_dir, &data_dir, id, &export).unwrap();
        assert_eq!(fs::read(&export).unwrap(), original);
        assert_eq!(fs::read(&source).unwrap(), encrypted);

        let mut document: Value = serde_json::from_slice(&original).unwrap();
        document["totpSecret"] = json!("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
        document["authType"] = json!("keyboardInteractive");
        connection_file::write(&source, &serde_json::to_vec(&document).unwrap()).unwrap();
        export_saved_connection_to(&data_dir, &data_dir, id, &export).unwrap();
        let shared: Value = serde_json::from_slice(&fs::read(&export).unwrap()).unwrap();
        assert_eq!(shared, document);
        let single =
            crate::ai_ssh::create_connection_id(&data_dir, id.into(), "demo".into()).unwrap();
        let old = read_connection_file(&data_dir, id).unwrap().unwrap();
        let mut updated = old.clone();
        updated.name = "New label".into();
        revoke_changed_target(&data_dir, &old, &updated).unwrap();
        assert!(crate::ai_ssh::validate_connection_id(&data_dir, &single.id).is_ok());
        updated.username = "another-user".into();
        revoke_changed_target(&data_dir, &old, &updated).unwrap();
        assert!(crate::ai_ssh::validate_connection_id(&data_dir, &single.id).is_err());
        let imported = import_saved_connection_file(&data_dir, &export).unwrap();
        assert_eq!(
            imported.totp_secret.as_deref(),
            document["totpSecret"].as_str()
        );

        let pin = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        crate::host_keys::write_trusted(
            &data_dir,
            &[("[example.invalid]:22".into(), pin.into())].into(),
        )
        .unwrap();
        export_saved_connection_to(&data_dir, &data_dir, id, &export).unwrap();
        let mut json: Value = serde_json::from_slice(&fs::read(&export).unwrap()).unwrap();
        assert_eq!(json["hostKeyFingerprint"], pin);
        assert_eq!(json["extra"]["preserve"], true);
        json["hostKeyUnverified"] = json!(false);
        fs::write(&export, json.to_string()).unwrap();
        let other = root.join("other");
        fs::create_dir(&other).unwrap();
        let imported = import_saved_connection_file(&other, &export).unwrap();
        assert!(imported.host_key_unverified);
        assert_eq!(imported.host_key_fingerprint.as_deref(), Some(pin));
        assert!(crate::host_keys::known_hosts(&other).unwrap().is_empty());
        json["hostKeyFingerprint"] = json!("invalid");
        fs::write(&export, json.to_string()).unwrap();
        assert!(import_saved_connection_file(&other, &export).is_err());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn group_order_recovers_one_default_group_without_rewriting_on_read() {
        let root = std::env::temp_dir().join(format!("starssh-groups-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join(GROUPS_FILE);
        assert_eq!(read_custom_groups(&path).unwrap(), [""]);
        assert!(!path.exists());
        for (stored, expected) in [
            (r#"[]"#, vec![""]),
            (r#"["team","lab"]"#, vec!["", "team", "lab"]),
            (r#"["team","","lab",""]"#, vec!["team", "", "lab"]),
            (r#"["team","lab",""]"#, vec!["team", "lab", ""]),
        ] {
            fs::write(&path, stored).unwrap();
            let groups = read_custom_groups(&path).unwrap();
            assert_eq!(groups, expected);
            assert_eq!(fs::read_to_string(&path).unwrap(), stored);
            write_custom_groups(&path, &groups).unwrap();
            let written: Vec<String> = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(written, expected);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn group_order_rejects_malformed_files_and_invalid_writes() {
        let root = std::env::temp_dir().join(format!("starssh-groups-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join(GROUPS_FILE);
        for invalid in [r#"["team","#, r#"["",null]"#, r#"{}"#] {
            fs::write(&path, invalid).unwrap();
            assert!(read_custom_groups(&path).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), invalid);
        }
        let original = r#"["","team"]"#;
        fs::write(&path, original).unwrap();
        for invalid in [
            vec!["team".into()],
            vec!["".into(), "team".into(), "".into()],
        ] {
            assert!(write_custom_groups(&path, &invalid).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn moving_a_saved_connection_keeps_destination_order_and_other_groups_intact() {
        let dir = std::env::temp_dir().join(format!("starssh-move-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(GROUPS_FILE), r#"["","team","empty"]"#).unwrap();
        let saved_file = |id: &str| dir.join(format!("{id}.json"));
        for (id, group, order, created_at) in [
            ("added", "team", 30, 3),
            ("older", "team", 30, 1),
            ("other", "other", 5, 1),
            ("existing", "", 9, 1),
        ] {
            let document = json!({
                "id": id, "name": id, "host": "example.invalid", "port": 22,
                "username": "test", "authType": "password", "password": "", "privateKey": "",
                "autoLoadFileManager": false, "installStarSshHelper": false,
                "enableX11Forwarding": false, "x11Display": "",
                "group": group, "order": order, "createdAt": created_at, "updatedAt": 9,
                "notes": "",
                "extra": {"preserve": true},
            });
            connection_file::write(&saved_file(id), document.to_string().as_bytes()).unwrap();
        }
        let ids_in_group = |group| {
            list_group_connections(&dir, group)
                .unwrap()
                .into_iter()
                .map(|connection| connection.id)
                .collect::<Vec<_>>()
        };
        let read = |id| String::from_utf8(connection_file::read(&saved_file(id)).unwrap()).unwrap();
        let other_original = read("other");
        assert_eq!(ids_in_group("team"), ["older", "added"]);

        let move_added = |source: &str, target: &str, anchor: Option<&str>, above| {
            move_saved_connection_in(
                &dir,
                "added",
                ConnectionDropTarget {
                    source_group: source.into(),
                    group: target.into(),
                    anchor_id: anchor.map(str::to_owned),
                    above,
                    keep_source: false,
                },
            )
        };
        move_added("team", "team", Some("older"), true).unwrap();
        assert_eq!(ids_in_group("team"), ["added", "older"]);
        let added: Value = serde_json::from_str(&read("added")).unwrap();
        assert_eq!(added["updatedAt"], 9);
        assert_eq!(added["extra"]["preserve"], true);

        move_added("team", "", None, false).unwrap();
        assert_eq!(ids_in_group(""), ["existing", "added"]);
        move_added("", "empty", None, false).unwrap();
        assert_eq!(ids_in_group("empty"), ["added"]);
        move_added("empty", "team", Some("older"), false).unwrap();
        assert_eq!(ids_in_group("team"), ["older", "added"]);
        assert_eq!(read("other"), other_original);

        let added_original = read("added");
        assert!(move_added("team", "team", Some("other"), false).is_err());
        assert!(move_added("team", "deleted", None, false).is_err());
        assert_eq!(read("added"), added_original);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 6);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn saving_a_multi_group_connection_keeps_one_id_and_detects_stale_group_edits() {
        let dir = std::env::temp_dir().join(format!("starssh-save-groups-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let save = |base: Option<&SavedConnection>, groups: &[&str]| {
            let request = serde_json::from_value(json!({
                "id": base.map(|c| &c.id), "name": "Demo", "host":"server.invalid", "port":22,
                "username":"test", "authType":"password", "password":"", "privateKey":"",
                "autoLoadFileManager":false, "installStarSshHelper":false,
                "enableX11Forwarding":false, "x11Display":"", "groups":groups, "notes":""
            }))
            .unwrap();
            save_connection_in(&dir, request, base.cloned())
        };
        let first = save(None, &[" A ", "B", "A"]).unwrap();
        let loaded = read_connection_file(&dir, &first.id).unwrap().unwrap();
        assert_eq!(loaded, first);
        assert_eq!(loaded.groups.names().collect::<Vec<_>>(), ["A", "B"]);
        let updated = save(Some(&loaded), &["B", "C"]).unwrap();
        assert_eq!(updated.id, first.id);
        assert_eq!(updated.groups.order_in("B"), first.groups.order_in("B"));
        assert!(save(Some(&first), &["D"]).is_err());
        assert!(list_group_connections(&dir, "A").unwrap().is_empty());
        assert_eq!(
            list_group_connections(&dir, "C").unwrap(),
            [updated.clone()]
        );
        let mixed = save(Some(&updated), &["", "B", "C"]).unwrap();
        assert_eq!(mixed.groups.names().collect::<Vec<_>>(), ["B", "C", ""]);
        assert_eq!(
            read_connection_file(&dir, &mixed.id).unwrap().unwrap(),
            mixed
        );
        assert!(save(Some(&updated), &["C"]).is_err());
        let cleared = save(Some(&mixed), &[]).unwrap();
        assert_eq!(cleared.groups.names().collect::<Vec<_>>(), [""]);
        assert_eq!(cleared.groups.order_in(""), mixed.groups.order_in(""));
        assert_eq!(list_group_connections(&dir, "").unwrap(), [cleared]);
        assert_eq!(connection_paths(&dir).unwrap().len(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn grouped_drops_keep_one_record_and_isolate_order_and_mcp_membership() {
        use crate::ai_ssh::{create_group_id, ssh_target_id, validate_connection_id};
        let dir = std::env::temp_dir().join(format!("starssh-drops-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(GROUPS_FILE), r#"["","A","B","C"]"#).unwrap();
        for (id, group, order) in [("shared", "A", 1), ("a", "A", 0), ("b", "B", 0)] {
            let doc = json!({
                "id":id, "host":"example.invalid", "port":22, "username":"test", "name":id,
                "authType":"password", "password":"", "privateKey":"", "notes":"",
                "autoLoadFileManager":false, "installStarSshHelper":false, "enableX11Forwarding":false,
                "x11Display":"", "group":group, "order":order, "createdAt":1, "updatedAt":1,
                "futureProperty":true
            });
            connection_file::write(&dir.join(format!("{id}.json")), doc.to_string().as_bytes())
                .unwrap();
        }
        let members = |name| {
            list_group_connections(&dir, name)
                .unwrap()
                .into_iter()
                .map(|c| c.id)
                .collect::<Vec<_>>()
        };
        let drag = |from: &str, to: &str, keep, before: Option<&str>| {
            move_saved_connection_in(
                &dir,
                "shared",
                ConnectionDropTarget {
                    source_group: from.into(),
                    group: to.into(),
                    keep_source: keep,
                    anchor_id: before.map(str::to_owned),
                    above: true,
                },
            )
        };
        let access = |name: &str| {
            let id = create_group_id(&dir, name.into(), String::new()).unwrap();
            ssh_target_id(id.id, Some("shared")).unwrap()
        };
        let (a, b, default) = (access("A"), access("B"), access(""));
        assert!(validate_connection_id(&dir, &default).is_err());
        assert!(validate_connection_id(&dir, &b).is_err());
        assert_eq!(drag("A", "B", true, Some("b")).unwrap().len(), 3);
        assert_eq!(members("A"), ["a", "shared"]);
        assert_eq!(members("B"), ["shared", "b"]);
        assert!(validate_connection_id(&dir, &b).is_ok());
        drag("B", "B", false, None).unwrap();
        drag("A", "A", false, Some("a")).unwrap();
        assert_eq!(members("B"), ["b", "shared"]);
        assert_eq!(members("A"), ["shared", "a"]);
        assert!(drag("A", "B", false, None).is_err());
        drag("A", "", true, None).unwrap();
        assert_eq!(members(""), ["shared"]);
        assert_eq!(members("A"), ["shared", "a"]);
        assert_eq!(members("B"), ["b", "shared"]);
        assert!(drag("B", "", true, None).is_err());
        assert!(validate_connection_id(&dir, &default).is_ok());
        drag("", "C", false, None).unwrap();
        assert!(members("").is_empty());
        assert!(validate_connection_id(&dir, &default).is_err());
        drag("C", "", false, None).unwrap();
        assert_eq!(members(""), ["shared"]);
        assert!(validate_connection_id(&dir, &default).is_ok());
        assert!(drag("C", "A", true, None).is_err());
        assert!(delete_custom_group_in(&dir, "B").is_err());
        rename_connection_group_in(&dir, "B", "DB").unwrap();
        assert_eq!(members("DB"), ["b", "shared"]);
        assert_eq!(members(""), ["shared"]);
        assert!(validate_connection_id(&dir, &b).is_ok());
        drag("DB", "C", false, None).unwrap();
        assert_eq!(members("DB"), ["b"]);
        assert_eq!(members("C"), ["shared"]);
        assert_eq!(members("A"), ["shared", "a"]);
        assert!(validate_connection_id(&dir, &b).is_err());
        assert!(validate_connection_id(&dir, &a).is_ok());
        let doc: Value =
            serde_json::from_slice(&connection_file::read(&dir.join("shared.json")).unwrap())
                .unwrap();
        assert_eq!(doc["futureProperty"], true);
        assert_eq!(doc["defaultGroupOrder"], 0);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn import_preserves_connection_settings_and_assigns_a_new_id() {
        let dir = std::env::temp_dir().join(format!("starssh-import-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let original_id = new_connection_id();
        let source = dir.join(format!("{original_id}.json"));
        let mut document = json!({
            "id": original_id, "name": "Example", "host": "example.invalid", "port": 2222,
            "username": "test", "authType": "privateKey", "password": "", "privateKey": "sample",
            "privateKeyPassphrase": "test passphrase", "autoLoadFileManager": true,
            "installStarSshHelper": false, "enableX11Forwarding": true, "x11Display": ":1",
            "group": "example", "order": 5, "defaultGroupOrder": 0,
            "extraGroups": [{"group":"second","order":2}],
            "notes": "test notes", "createdAt": 1, "updatedAt": 2,
        });
        let mut passthrough = document.clone();
        passthrough.as_object_mut().unwrap().remove("extraGroups");
        passthrough["extraGroupIds"] = json!([{"group":"opaque-id","order":2}]);
        fs::write(&source, passthrough.to_string()).unwrap();
        assert!(import_saved_connection_file(&dir, &source)
            .unwrap_err()
            .contains("重新导出"));
        assert_eq!(connection_paths(&dir).unwrap().len(), 1);
        let original = document.to_string();
        fs::write(&source, &original).unwrap();

        let imported = import_saved_connection_file(&dir, &source).unwrap();
        assert_ne!(imported.id, original_id);
        assert_eq!(fs::read_to_string(&source).unwrap(), original);
        let destination = dir.join(format!("{}.json", imported.id));
        let stored = fs::read(&destination).unwrap();
        assert!(connection_file::is_encrypted(&stored));
        let saved: Value =
            serde_json::from_slice(&connection_file::read(&destination).unwrap()).unwrap();
        document["id"] = json!(imported.id);
        assert_eq!(saved, document);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);

        fs::remove_file(source).unwrap();
        fs::remove_file(destination).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn invalid_connection_files_do_not_create_saved_connections() {
        let dir = std::env::temp_dir().join(format!("starssh-import-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let source = dir.join("connection.json");
        for content in ["{broken json", "{}", "[]"] {
            fs::write(&source, content).unwrap();
            assert!(import_saved_connection_file(&dir, &source).is_err());
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        }
        fs::remove_file(source).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn rename_group_updates_all_members_and_keeps_empty_groups_ordered() {
        let dir = std::env::temp_dir().join(format!("starssh-rename-group-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let groups_path = dir.join(GROUPS_FILE);
        fs::write(&groups_path, r#"["","before","old","empty","after"]"#).unwrap();
        let connection = json!({
            "id": "first", "name": "Example", "host": "example.invalid", "port": 22,
            "username": "test", "authType": "password", "password": "sample", "privateKey": "",
            "autoLoadFileManager": false, "installStarSshHelper": false, "enableX11Forwarding": false,
            "x11Display": "", "group": "old", "order": 5,
            "notes": "", "createdAt": 1, "updatedAt": 1, "extra": {"preserve": true},
        });
        let first = dir.join("first.json");
        let second = dir.join("second.json");
        connection_file::write(&first, connection.to_string().as_bytes()).unwrap();
        let mut next = connection.clone();
        next["id"] = json!("second");
        next["order"] = json!(3);
        connection_file::write(&second, next.to_string().as_bytes()).unwrap();
        let access = crate::ai_ssh::create_group_id(&dir, "old".into(), String::new()).unwrap();
        let empty_access =
            crate::ai_ssh::create_group_id(&dir, "empty".into(), String::new()).unwrap();

        assert!(rename_connection_group_in(&dir, "old", "empty").is_err());
        assert_eq!(
            connection_file::read(&first).unwrap(),
            connection.to_string().as_bytes()
        );
        let (groups, updated) = rename_connection_group_in(&dir, "old", "new").unwrap();
        assert_eq!(groups, ["", "before", "new", "empty", "after"]);
        assert_eq!(updated[0].id, "second");
        assert_eq!(updated[1].id, "first");
        let listed = crate::ai_ssh::list_group_servers(&dir, &access.id).unwrap();
        assert_eq!(listed.group, "new");
        assert_eq!(listed.servers.len(), 2);
        assert!(delete_custom_group_in(&dir, "new").is_err());

        for path in [&first, &second] {
            let written: Value =
                serde_json::from_slice(&connection_file::read(path).unwrap()).unwrap();
            assert_eq!(written["group"], "new");
            assert_eq!(written["extra"], connection["extra"]);
            assert_eq!(written["password"], connection["password"]);
        }
        rename_connection_group_in(&dir, "empty", "still-empty").unwrap();
        assert_eq!(
            read_custom_groups(&groups_path).unwrap(),
            ["", "before", "new", "still-empty", "after"]
        );
        let listed = crate::ai_ssh::list_group_servers(&dir, &empty_access.id).unwrap();
        assert_eq!(listed.group, "still-empty");
        assert!(listed.servers.is_empty());
        delete_custom_group_in(&dir, "still-empty").unwrap();
        write_custom_groups(
            &groups_path,
            &["".into(), "new".into(), "still-empty".into()],
        )
        .unwrap();
        assert!(crate::ai_ssh::list_group_servers(&dir, &empty_access.id).is_err());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 5);
        fs::remove_dir_all(dir).unwrap();
    }
}
