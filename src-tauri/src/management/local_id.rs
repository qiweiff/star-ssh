//! A device-local grant for one active configuration profile. Keep it out of
//! the synced server/group ID collection and the connection JSON directory scan.
use crate::{ai_ssh, config_sync, connection_file, paths::ensure_data_dir};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::Path};
use tauri::AppHandle;
use uuid::Uuid;

pub(crate) const PREFIX: &str = "starssh-local-";
const FILE: &str = "_mcp_local_id.bin";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LocalMcpScope {
    Connections,
    Keys,
    Scripts,
    Ca,
    Sync,
    Preferences,
    Desktop,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LocalMcpId {
    pub(super) id: String,
    pub(super) enabled: bool,
    pub(super) scopes: Vec<LocalMcpScope>,
    pub(super) revision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LocalMcpRequest {
    pub(super) enabled: bool,
    pub(super) scopes: Vec<LocalMcpScope>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredGrant {
    owner: String,
    item: LocalMcpId,
}

fn valid_token(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn valid_id(id: &str) -> bool {
    id.strip_prefix(PREFIX).is_some_and(valid_token)
}

fn check_scopes(scopes: &[LocalMcpScope]) -> Result<(), String> {
    if scopes.is_empty()
        || scopes
            .iter()
            .enumerate()
            .any(|(i, s)| scopes[..i].contains(s))
    {
        return Err("请选择至少一项本机管理权限，不能重复选择".into());
    }
    Ok(())
}

fn load_bound(dir: &Path, owner: &str) -> Result<Option<LocalMcpId>, String> {
    let path = dir.join(FILE);
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let stored: StoredGrant = serde_json::from_slice(&connection_file::read(&path)?)
        .map_err(|_| "本机 MCP ID 数据无效")?;
    if stored.owner != owner {
        return Ok(None);
    }
    let item = stored.item;
    if !valid_id(&item.id) || !valid_token(&item.revision) {
        return Err("本机 MCP ID 数据无效".into());
    }
    check_scopes(&item.scopes)?;
    Ok(Some(item))
}

pub(super) fn load_active(root: &Path, dir: &Path) -> Result<Option<LocalMcpId>, String> {
    let _root = connection_file::lock_writes(root)?;
    let (current, owner) = config_sync::configuration_profile(root)?;
    if current != dir {
        return Err("配置账号已切换，请刷新后重试".into());
    }
    load_bound(dir, &owner)
}

fn profile_token(dir: &Path, owner: &str) -> String {
    super::digest(&json!([dir, owner]))
}

// The caller holds the profile's cross-process write lock. Every save
// invalidates outstanding plans, including disable followed by re-enable.
fn replace_locked(
    dir: &Path,
    owner: String,
    expected: Option<LocalMcpId>,
    request: Option<LocalMcpRequest>,
) -> Result<Option<LocalMcpId>, String> {
    let current = load_bound(dir, &owner)?;
    if current != expected {
        return Err("本机 MCP ID 已变化，请刷新后重试".into());
    }
    let Some(request) = request else {
        if current.is_some() {
            fs::remove_file(dir.join(FILE)).map_err(|e| e.to_string())?;
        }
        return Ok(None);
    };
    check_scopes(&request.scopes)?;
    let item = LocalMcpId {
        id: current
            .map(|v| v.id)
            .unwrap_or_else(|| format!("{PREFIX}{}", Uuid::new_v4().simple())),
        enabled: request.enabled,
        scopes: request.scopes,
        revision: Uuid::new_v4().simple().to_string(),
    };
    let stored = StoredGrant { owner, item };
    connection_file::write(
        &dir.join(FILE),
        &serde_json::to_vec(&stored).map_err(|e| e.to_string())?,
    )?;
    Ok(Some(stored.item))
}

#[cfg(test)]
pub(crate) fn load(root: &Path) -> Result<Option<LocalMcpId>, String> {
    load_active(root, &config_sync::configuration_dir(root)?)
}

#[cfg(test)]
pub(crate) fn save(
    root: &Path,
    expected: Option<LocalMcpId>,
    request: Option<LocalMcpRequest>,
) -> Result<Option<LocalMcpId>, String> {
    let (dir, owner) = config_sync::configuration_profile(root)?;
    update_current(root, &profile_token(&dir, &owner), expected, request)
}

#[tauri::command]
pub(crate) fn get_local_mcp_id(app: AppHandle) -> Result<Value, String> {
    let root = ensure_data_dir(&app)?;
    let _files = connection_file::lock_writes(&root)?;
    let (dir, owner) = config_sync::configuration_profile(&root)?;
    Ok(json!({"profile": profile_token(&dir, &owner), "item": load_bound(&dir, &owner)?}))
}

#[tauri::command]
pub(crate) fn set_local_mcp_id(
    app: AppHandle,
    profile: String,
    expected: Option<LocalMcpId>,
    request: Option<LocalMcpRequest>,
) -> Result<Option<LocalMcpId>, String> {
    update_current(&ensure_data_dir(&app)?, &profile, expected, request)
}

fn update_current(
    root: &Path,
    profile: &str,
    expected: Option<LocalMcpId>,
    request: Option<LocalMcpRequest>,
) -> Result<Option<LocalMcpId>, String> {
    // Same lock order as account activation. A stale create has no prior
    // record for comparison, so bind even the empty form to its profile.
    // This file is not sync-managed; an interrupted sync must not block revocation.
    let _ids = ai_ssh::lock_connection_id_updates()?;
    let _root = connection_file::lock_writes(root)?;
    let (dir, owner) = config_sync::configuration_profile(root)?;
    if profile != profile_token(&dir, &owner) {
        return Err("配置账号已切换，请刷新后重试".into());
    }
    let _profile = (dir != root)
        .then(|| connection_file::lock_writes(&dir))
        .transpose()?;
    replace_locked(&dir, owner, expected, request)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(enabled: bool) -> Option<LocalMcpRequest> {
        Some(LocalMcpRequest {
            enabled,
            scopes: vec![LocalMcpScope::Keys, LocalMcpScope::Scripts],
        })
    }

    #[test]
    fn local_only_and_revocable() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        assert_eq!(load(dir).unwrap(), None);
        let first = save(dir, None, request(true)).unwrap().unwrap();
        assert!(valid_id(&first.id));
        assert!(!valid_id(&format!("{}.target", first.id)));
        assert_eq!(load(dir).unwrap().as_ref(), Some(&first));
        assert!(connection_file::is_encrypted(
            &fs::read(dir.join(FILE)).unwrap()
        ));
        assert!(ai_ssh::list_connection_ids(dir).unwrap().is_empty());
        assert!(crate::saved_connections::connection_paths(dir)
            .unwrap()
            .is_empty());
        let disabled = save(dir, Some(first.clone()), request(false))
            .unwrap()
            .unwrap();
        assert!(!disabled.enabled);
        assert_eq!(disabled.scopes, first.scopes);
        assert_eq!(disabled.id, first.id);
        let enabled = save(dir, Some(disabled), request(true)).unwrap().unwrap();
        assert_ne!(enabled.revision, first.revision);
        assert_eq!(enabled.id, first.id);
        assert!(save(dir, Some(first.clone()), None).is_err());
        assert_eq!(save(dir, Some(enabled), None).unwrap(), None);
        assert_eq!(load(dir).unwrap(), None);
        let next = save(dir, None, request(true)).unwrap().unwrap();
        assert_ne!(next.id, first.id);
    }

    #[test]
    fn a_first_login_reusing_the_same_directory_cannot_inherit_a_grant_or_draft() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let before = profile_token(root, "");
        let grant = save(root, None, request(true)).unwrap().unwrap();
        let first = "a".repeat(64);
        fs::write(
            root.join("_sync_v2_profile"),
            json!({"first":first,"active":first}).to_string(),
        )
        .unwrap();
        assert_eq!(config_sync::configuration_dir(root).unwrap(), root);
        assert_eq!(load_active(root, root).unwrap(), None);
        assert!(update_current(root, &before, None, request(true)).is_err());
        assert!(update_current(root, &before, Some(grant.clone()), None).is_err());
        let current = save(root, None, request(true)).unwrap().unwrap();
        assert_ne!(grant.id, current.id);
        assert_eq!(load_active(root, root).unwrap(), Some(current));
    }

    #[test]
    fn a_stale_empty_form_cannot_create_an_id_in_another_profile() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let profile = profile_token(root, "");
        let second = "b".repeat(64);
        fs::write(
            root.join("_sync_v2_profile"),
            json!({"first":"a".repeat(64),"active":second}).to_string(),
        )
        .unwrap();
        let dir = config_sync::configuration_dir(root).unwrap();
        fs::create_dir_all(&dir).unwrap();
        assert!(update_current(root, &profile, None, request(true)).is_err());
        let second_profile = profile_token(&dir, &second);
        let item = update_current(root, &second_profile, None, request(true)).unwrap();
        assert!(load_active(root, root).is_err());
        assert!(!root.join(FILE).exists());
        assert_eq!(load_active(root, &dir).unwrap(), item);
        assert!(item.is_some());
        fs::write(
            root.join("_sync_v2_profile"),
            json!({"first":"a".repeat(64),"active":"a".repeat(64)}).to_string(),
        )
        .unwrap();
        assert!(load_active(root, &dir).is_err());
        assert_eq!(load_active(root, root).unwrap(), None);
    }

    #[test]
    fn invalid_or_duplicate_scopes_fail_closed() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        for scopes in [vec![], vec![LocalMcpScope::Desktop; 2]] {
            assert!(save(
                dir,
                None,
                Some(LocalMcpRequest {
                    enabled: true,
                    scopes
                })
            )
            .is_err());
        }
        assert!(serde_json::from_value::<LocalMcpRequest>(
            json!({"enabled":true, "scopes":["ssh"]})
        )
        .is_err());
        assert!(serde_json::from_value::<LocalMcpRequest>(
            json!({"enabled":true, "scopes":["keys"], "id":"x"})
        )
        .is_err());
        connection_file::write(&dir.join(FILE), b"{}").unwrap();
        assert!(load(dir).is_err());
        assert!(save(dir, None, request(true)).is_err());
    }

    #[test]
    fn concurrent_creation_has_one_winner() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        std::thread::scope(|scope| {
            let a = scope.spawn(|| save(dir, None, request(true)));
            let b = scope.spawn(|| save(dir, None, request(true)));
            assert_ne!(a.join().unwrap().is_ok(), b.join().unwrap().is_ok());
        });
        assert!(load(dir).unwrap().unwrap().enabled);
    }
}
