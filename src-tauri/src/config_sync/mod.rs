mod account;
mod crypto;
mod engine;
mod host_keys;
pub(crate) mod local;
mod mcp;
mod progress;
#[cfg(test)]
mod tests;
use crate::{
    ai_ssh::lock_connection_id_updates, connection_file, local_ipc::write_private_file,
    paths::ensure_data_dir, site_certs::ca::CA_LIBRARY_CHANGED,
};
use account::{Api, Session};
use engine::SyncState;
pub(crate) use host_keys::can_confirm_host_key;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Emitter};

type Items = BTreeMap<String, Value>;
const STATE: &str = "_sync_v2_state";
const PROFILE: &str = "_sync_v2_profile";
const PROFILES_DIR: &str = "_sync_profiles";
static ENGINE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn locked<T>(dir: &Path, op: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let _ids = lock_connection_id_updates()?;
    let _files = connection_file::lock_writes(dir)?;
    op()
}
// Called after taking the ID lock. Do not let a local edit race a half-applied
// revocation or change what a pending journal expects to find on disk.
pub(crate) fn lock_profile_writes(dir: &Path) -> Result<fs::File, String> {
    let guard = connection_file::lock_writes(dir)?;
    if local::has_pending_install(dir)? {
        return Err("配置上次写入未完成，请先在「配置同步」中重试同步".into());
    }
    Ok(guard)
}

fn read_sealed<T: DeserializeOwned>(dir: &Path, name: &str) -> Result<Option<T>, String> {
    let path = dir.join(name);
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let bytes = connection_file::read(&path)?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|e| format!("读取同步状态失败：{e}"))
}
fn save_sealed<T: Serialize>(dir: &Path, name: &str, v: &T) -> Result<(), String> {
    connection_file::write(
        &dir.join(name),
        &serde_json::to_vec(v).map_err(|e| e.to_string())?,
    )
}

#[derive(Default, Serialize, Deserialize)]
struct Profile {
    first: String,
    active: String,
}
fn scope(s: &Session) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(
        format!("{}\0{}", s.server, s.user_id).as_bytes(),
    ))
}
pub(crate) fn configuration_dir(root: &Path) -> Result<PathBuf, String> {
    configuration_profile(root).map(|(dir, _)| dir)
}
// The first synchronized profile shares the pre-login directory. Access grants
// must distinguish these two owners even when their paths are identical.
pub(crate) fn configuration_profile(root: &Path) -> Result<(PathBuf, String), String> {
    let p: Profile = local::read_optional(&root.join(PROFILE))?;
    if p.active == p.first {
        return Ok((root.into(), p.active));
    }
    if !is_profile_scope(&p.active) {
        return Err("配置账号目录无效".into());
    }
    Ok((root.join(PROFILES_DIR).join(&p.active), p.active))
}
fn is_profile_scope(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}
pub(crate) fn ensure_configuration_dir(app: &AppHandle) -> Result<PathBuf, String> {
    configuration_dir(&ensure_data_dir(app)?)
}
fn activate(root: &Path, s: &Session) -> Result<(), String> {
    let mut p: Profile = local::read_optional(&root.join(PROFILE))?;
    let scope = scope(s);
    if p.first.is_empty() {
        p.first = scope.clone()
    }
    if p.first == scope {
        save_sealed(root, account::SESSION, s)?;
    } else {
        let dir = root.join(PROFILES_DIR).join(&scope);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let _files = connection_file::lock_writes(&dir)?;
        save_sealed(&dir, account::SESSION, s)?;
    }
    // Switch the shared pointer only after this profile's credentials are durable.
    p.active = scope;
    write_private_file(
        &root.join(PROFILE),
        &serde_json::to_vec(&p).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}
fn save_session(root: &Path, s: &Session) -> Result<(), String> {
    let dir = bound_dir(root, s)?;
    locked(&dir, || save_sealed(&dir, account::SESSION, s))
}

fn bound_dir(root: &Path, s: &Session) -> Result<PathBuf, String> {
    let p: Profile = local::read_optional(&root.join(PROFILE))?;
    if p.active != scope(s) {
        return Err("同步账号已切换，请重新登录".into());
    }
    configuration_dir(root)
}
pub(crate) fn process_lock(root: &Path) -> Result<fs::File, String> {
    let file = fs::OpenOptions::new()
        .write(true)
        .read(true)
        .create(true)
        .truncate(false)
        .open(root.join("_sync_v2.lock"))
        .map_err(|e| e.to_string())?;
    file.try_lock()
        .map_err(|_| "另一个窗口正在同步，请稍后重试")?;
    Ok(file)
}
pub(crate) fn changed(app: &AppHandle) {
    if let Ok(dir) = ensure_configuration_dir(app) {
        progress::Progress::invalidate(&dir)
    }
    let _ = app.emit("sync-config-dirty", ());
}
fn applied(app: &AppHandle, profile_changed: bool) {
    let _ = app.emit("sync-config-applied", profile_changed);
    let _ = app.emit(CA_LIBRARY_CHANGED, ());
}

pub(crate) fn recover_on_start(root: &Path) -> Result<(), String> {
    let dir = configuration_dir(root)?;
    locked(&dir, || {
        progress::Progress::invalidate(&dir);
        local::recover(&dir)
    })
}
#[tauri::command]
pub(crate) async fn sync_authenticate(
    app: AppHandle,
    server: String,
    username: String,
    password: String,
    code: String,
    register: bool,
) -> Result<bool, String> {
    let _engine = ENGINE.lock().await;
    let root = ensure_data_dir(&app)?;
    let _file = process_lock(&root)?;
    let api = Api::new(&server)?;
    let Some(s) = api
        .authenticate(&username, &password, &code, register)
        .await?
    else {
        return Ok(false);
    };
    let previous: Profile = local::read_optional(&root.join(PROFILE))?;
    let profile_changed = !previous.active.is_empty() && previous.active != scope(&s);
    locked(&root, || activate(&root, &s))?;
    recover_on_start(&root)?;
    applied(&app, profile_changed);
    Ok(true)
}
#[tauri::command]
pub(crate) async fn sync_status(app: AppHandle) -> Result<Value, String> {
    sync_status_for(app, None).await
}

pub(crate) async fn sync_status_for(
    app: AppHandle,
    recheck: Option<&(dyn Fn() -> Result<(), String> + Sync)>,
) -> Result<Value, String> {
    let _engine = ENGINE.lock().await;
    let root = ensure_data_dir(&app)?;
    let _file = recheck.map(|_| process_lock(&root)).transpose()?;
    if let Some(check) = recheck {
        // Initial sign-in may bind a new account to the same directory while queued.
        check()?;
    }
    let Some(s) = read_sealed::<Session>(&configuration_dir(&root)?, account::SESSION)? else {
        return Ok(Value::Null);
    };
    let dir = bound_dir(&root, &s)?;
    let status = locked(&dir, || {
        local::recover(&dir)?;
        let clean = progress::Progress::clean(&dir)?;
        let (revision, last_sync, pending, conflicts) = match clean {
            Some(p) if !p.has_conflicts => (p.revision, p.last_sync, 0, vec![]),
            clean => {
                let state = engine::checkpoint(&dir)?;
                let pending = if clean.is_some() {
                    0
                } else {
                    engine::diff(&state.base, &local::read_items(&dir, &s.key)?).len()
                };
                let conflicts = state
                    .conflicts
                    .iter()
                    .map(|(id, c)| {
                        let name = c.value["name"].as_str().unwrap_or(&c.item);
                        json!({"id":id,"item":c.item,"name":name})
                    })
                    .collect();
                (
                    state.revision,
                    clean.map_or(state.last_sync, |p| p.last_sync),
                    pending,
                    conflicts,
                )
            }
        };
        Ok(json!({
            "username":s.username,"server":s.server,"mfa":s.mfa,"revision":revision,
            "pending":pending,"lastSync":last_sync,"conflicts":conflicts
        }))
    });
    Ok(status.unwrap_or_else(|error| {
        json!({
            "username":s.username,"server":s.server,"mfa":s.mfa,"revision":0,"pending":0,
            "lastSync":0,"conflicts":[],"localError":error
        })
    }))
}
#[tauri::command]
pub(crate) async fn sync_action(
    app: AppHandle,
    action: String,
    params: Value,
) -> Result<Value, String> {
    sync_action_for(app, action, params, None).await
}

pub(crate) async fn sync_action_for(
    app: AppHandle,
    action: String,
    params: Value,
    recheck: Option<&(dyn Fn() -> Result<(), String> + Sync)>,
) -> Result<Value, String> {
    let _engine = ENGINE.lock().await;
    let root = ensure_data_dir(&app)?;
    let _file = process_lock(&root)?;
    if let Some(check) = recheck {
        // Initial sign-in may bind a new account to the same directory while queued.
        check()?;
    }
    if action == "hostKeys" {
        let dir = configuration_dir(&root)?;
        let session = read_sealed::<Session>(&dir, account::SESSION)?;
        if let Some(s) = &session {
            bound_dir(&root, s)?;
        }
        let rows = locked(&dir, || {
            host_keys::review(&dir, session.as_ref().map(|s| s.key.as_str()))
        })?;
        return Ok(json!({"profile": session.as_ref().map(scope), "rows": rows}));
    }
    let mut s = account::load(&root)?;
    let dir = bound_dir(&root, &s)?;
    let api = Api::new(&s.server)?;
    let notify = || applied(&app, false);
    match action.as_str() {
        "run" => engine::run(&root, &dir, &api, &mut s, &notify).await?,
        "trustHostKeys" => {
            if params["profile"] != scope(&s) {
                return Err("同步账号已切换，请重新核对服务器指纹".into());
            }
            locked(&dir, || host_keys::trust(&dir, &s.key, &params["rows"]))?;
            notify();
        }
        "history" => return Ok(api.authed(&root, &mut s, "history", json!({})).await?),
        "restore" => {
            engine::restore(
                &root,
                &dir,
                &api,
                &mut s,
                params["revision"].as_u64().ok_or("请选择历史版本")?,
                &notify,
            )
            .await?
        }
        "inspect" => {
            return locked(&dir, || {
                let state = engine::checkpoint(&dir)?;
                let conflict = state
                    .conflicts
                    .get(params["id"].as_str().unwrap_or(""))
                    .ok_or("冲突记录已处理")?;
                let items = local::read_items(&dir, &s.key)?;
                let current = items.get(&conflict.item).unwrap_or(&Value::Null);
                let mut detail = engine::conflict_detail(current, &conflict.value);
                detail["version"] = json!(engine::conflict_version(&s.key, current, conflict)?);
                Ok(detail)
            })
        }
        "resolve" => {
            locked(&dir, || {
                local::recover(&dir)?;
                let mut state = engine::checkpoint(&dir)?;
                let before = local::read_items(&dir, &s.key)?;
                let next = engine::resolve_conflict(
                    &mut state,
                    &before,
                    params["id"].as_str().unwrap_or(""),
                    params["version"].as_str().unwrap_or(""),
                    params["useSaved"] == true,
                    &s.key,
                )?;
                local::install(&dir, &before, &next, &state)
            })?;
            notify();
            engine::run(&root, &dir, &api, &mut s, &notify).await?
        }
        "logout" => {
            // Local credentials must also be removable offline or after server revocation.
            let _ = api.security(&root, &mut s, "logout", &params).await;
            match fs::remove_file(dir.join(account::SESSION)) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                result => result.map_err(|e| e.to_string())?,
            }
        }
        action => return api.security(&root, &mut s, action, &params).await,
    }
    Ok(Value::Null)
}
