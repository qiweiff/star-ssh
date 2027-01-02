//! Local, explicitly granted management actions. Neither MCP nor remote data
//! can select a Tauri command or supply the SSH login for a managed action.
mod applications;
mod catalog;
mod cluster;
mod device;
mod operations;
pub(crate) use operations::ForwardGrant;
mod redis;
mod shared;
mod web;
mod workspace;
use shared::*;
pub(crate) use shared::{desktop_lookup, Lookup};
mod execute;
mod journal;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod forward_tests;
use crate::{
    ai_ssh, config_sync, connection_file,
    models::ConnectionConfig,
    paths::{current_timestamp, ensure_data_dir},
    pure_ssh::{SharedSshSession, SshConnectionParams},
    ssh_pool::SshPool,
};
use catalog::{Action, Kind};
use journal::{Entry, State};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::AppHandle;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Mode {
    Off,
    Inspect,
    Operate,
    Full,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Policy {
    mode: Mode,
    pub(crate) raw: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    device: bool,
    #[serde(default)]
    actions: Vec<String>,
    #[serde(default)]
    generation: String,
}
impl Policy {
    pub(crate) fn synced() -> Self {
        Self {
            mode: Mode::Inspect,
            raw: false,
            device: false,
            actions: vec![],
            generation: String::new(),
        }
    }
    fn allows(&self, a: Action) -> bool {
        if a.device() && !self.device {
            return false;
        }
        match self.mode {
            Mode::Off => false,
            Mode::Inspect => a.read(),
            Mode::Operate => matches!(a.kind, Kind::Read | Kind::Routine),
            Mode::Full => true,
            Mode::Custom => self.actions.iter().any(|s| s == a.name),
        }
    }
    pub(crate) fn renew(&mut self) {
        self.generation = Uuid::new_v4().to_string();
    }
}
#[tauri::command]
pub(crate) fn set_ai_management(
    app: AppHandle,
    id: String,
    mut policy: Policy,
    expected: Value,
) -> Result<(), String> {
    let dir = config_sync::ensure_configuration_dir(&app)?;
    let _guard = ai_ssh::lock_connection_id_updates()?;
    let _files = config_sync::lock_profile_writes(&dir)?;
    let mut entries = ai_ssh::list_connection_ids(&dir)?;
    let r = entries
        .iter_mut()
        .find(|r| r.id == id)
        .ok_or("找不到授权")?;
    if serde_json::to_value(&*r).map_err(|e| e.to_string())? != expected {
        return Err("授权已变化，请刷新后重试".into());
    }
    for name in &policy.actions {
        catalog::get(name)?;
    }
    policy.renew();
    r.management = Some(policy);
    ai_ssh::write_connection_ids(&dir, &entries)
}

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Call {
    /// 用户提供的单机或分组 ID
    id: String,
    /// 分组目标的 serverId
    server_id: Option<String>,
    /// starssh_actions 返回的完整操作名
    action: String,
    /// 仅填写操作声明的字段，禁止传入登录凭据
    args: Option<Value>,
    /// 列表查询起始位置，默认 0
    offset: Option<usize>,
    /// 列表查询行数 1 至 200，默认 50
    limit: Option<usize>,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Task {
    id: String,
    server_id: Option<String>,
    /// 计划返回的 planId 即 taskId
    task_id: String,
}
#[derive(Serialize, Deserialize)]
pub(crate) enum Request {
    Query(Call),
    Plan(Call),
    Apply(Task),
    Status(Task),
    Cancel(Task),
}
pub(crate) fn actions(term: &str) -> Value {
    catalog::discover(term)
}

#[derive(Clone)]
struct Target {
    root: PathBuf,
    dir: PathBuf,
    selector: String,
    display: String,
    stamp: String,
    binding: String,
    pin: Option<crate::host_keys::TrustedHost>,
    connection: ConnectionConfig,
    helper: bool,
}
fn resolve(root: &Path, selector: &str, action: Action) -> Result<Target, String> {
    let dir = config_sync::configuration_dir(root)?;
    let (access, saved) = ai_ssh::resolve_ssh_target(root, selector)?;
    if !access.management.as_ref().is_some_and(|p| p.allows(action)) {
        return Err(
            "操作未授权。请在「AI / MCP → 连接 ID → 管理权限」核对，不要改用 SSH 绕过。".into(),
        );
    }
    // All forwarding actions return the current rule list, including create.
    if module(action.name) == "forward" && action.name != "forward.list" {
        let list = catalog::get("forward.list")?;
        if !access.management.as_ref().is_some_and(|p| p.allows(list)) {
            return Err("端口转发需要同时授权 forward.list，请核对管理权限。".into());
        }
    }
    let display = format!(
        "{} · {}@{}:{}",
        saved.name, saved.username, saved.host, saved.port
    );
    let helper = saved.install_star_ssh_helper;
    if (action.helper || action.name == "helper.prepare") && !helper {
        return Err("请在连接的高级功能中启用「传输 star-ssh-helper」".into());
    }
    let connection = ai_ssh::connection_config(saved);
    let params = SshConnectionParams::from(&connection);
    let binding = digest(&json!([
        env!("CARGO_PKG_VERSION"),
        dir,
        access,
        params.cache_key(),
        helper
    ]));
    let pin = params.trusted_host(root)?;
    let stamp = digest(&json!([binding, pin]));
    if dir != config_sync::configuration_dir(root)? {
        return Err("配置已切换".into());
    }
    Ok(Target {
        root: root.into(),
        dir,
        selector: selector.into(),
        connection,
        display,
        stamp,
        binding,
        pin,
        helper,
    })
}
fn digest(v: &Value) -> String {
    hex::encode(ring::digest::digest(
        &ring::digest::SHA256,
        v.to_string().as_bytes(),
    ))
}
impl Target {
    fn verify(&self, a: Action) -> Result<(), String> {
        if resolve(&self.root, &self.selector, a)?.stamp != self.stamp {
            return Err("连接、指纹或授权已变化，请重新生成计划".into());
        }
        Ok(())
    }
}
#[derive(Clone)]
struct Scoped {
    key: String,
    session: SharedSshSession,
    action: Action,
}
tokio::task_local!(static SESSION:Scoped);
// SFTP calls use a dedicated blocking runtime. Preserve the target and lease.
pub(crate) fn bind_blocking<R>(
    f: impl FnOnce() -> R + Send + 'static,
) -> impl FnOnce() -> R + Send + 'static {
    let captured = SESSION.try_with(Clone::clone).ok();
    move || match captured {
        Some(scope) => SESSION.sync_scope(scope, f),
        None => f(),
    }
}
pub(crate) fn scoped_session(
    params: &SshConnectionParams,
) -> Option<Result<SharedSshSession, String>> {
    SESSION
        .try_with(|s| {
            if s.key == params.cache_key() {
                Ok(s.session.clone())
            } else {
                Err("禁止更换管理目标".into())
            }
        })
        .ok()
}
pub(crate) fn in_managed_scope() -> bool {
    SESSION.try_with(|_| ()).is_ok()
}
pub(crate) fn preparing_helper() -> bool {
    SESSION
        .try_with(|s| s.action.name == "helper.prepare")
        .unwrap_or(false)
}

async fn run(
    t: &Target,
    action: Action,
    args: &Value,
    pool: Option<Arc<SshPool>>,
    app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    t.verify(action)?;
    if let Some(local) = execute::local(t, action, args, app.as_ref(), job).await {
        return local;
    }
    let key = SshConnectionParams::from(&t.connection).cache_key();
    let lease;
    let managed;
    let session = if let Some(pool) = pool {
        lease = pool
            .ai_channel(&t.root, &t.selector, Some(action.label.into()))
            .await?;
        lease.session.handle.clone()
    } else {
        managed = crate::ssh_service::managed_link(
            &t.root,
            t.selector.clone(),
            key.clone(),
            action.label.into(),
        )
        .await?;
        managed.0.clone()
    };
    let current = resolve(&t.root, &t.selector, action)?;
    if key != SshConnectionParams::from(&current.connection).cache_key()
        || (!action.read() && current.stamp != t.stamp)
    {
        return Err("连接或信任已变更，请重新生成计划".into());
    }
    SESSION
        .scope(
            Scoped {
                key,
                session: session.clone(),
                action,
            },
            async {
                if action.helper {
                    execute::check_helper(&session).await?;
                }
                current.verify(action)?;
                execute::remote(&current, action, args, &session, app, job).await
            },
        )
        .await
}

pub(crate) async fn handle(
    root: &Path,
    pool: Arc<SshPool>,
    request: Request,
) -> Result<Value, String> {
    let is_query = matches!(&request, Request::Query(_));
    match request {
        Request::Query(c) | Request::Plan(c) => {
            let a = catalog::get(&c.action)?;
            if is_query != a.read() {
                return Err("请按操作类型选择 starssh_query 或 starssh_plan".into());
            }
            if (!is_query && (c.offset.is_some() || c.limit.is_some()))
                || c.limit.is_some_and(|n| !(1..=200).contains(&n))
            {
                return Err("分页仅适用于查询，每页 1 至 200 条".into());
            }
            let args = c.args.unwrap_or_else(|| json!({}));
            a.validate(&args)?;
            let selector = ai_ssh::ssh_target_id(c.id, c.server_id.as_deref())?;
            let t = resolve(root, &selector, a)?;
            let value = if a.read() {
                let result = if shared::via_desktop(a.name) {
                    shared::lookup(&t, a.name, &args).await
                } else {
                    run(&t, a, &args, Some(pool), None, None).await
                };
                journal::audit(&t, a, result.is_ok())?;
                let data = result.map_err(|e| execute::safe_error(&e))?;
                if let Some(list) = data.as_array() {
                    let offset = c.offset.unwrap_or_default().min(list.len());
                    let end = (offset + c.limit.unwrap_or(50)).min(list.len());
                    json!({"data":&list[offset..end],"total":list.len(),"offset":offset})
                } else {
                    json!({"data":data})
                }
            } else {
                let (t, preview) = execute::preview(&t, a, &args, &pool)
                    .await
                    .map_err(|e| execute::safe_error(&e))?;
                t.verify(a)?;
                journal::plan(&t, a, args, preview)?
            };
            if value.to_string().len() > 200 * 1024 {
                return Err("结果过大，请缩小查询范围".into());
            }
            Ok(value)
        }
        Request::Apply(t) => journal::transition(root, t, State::Running, Some(pool)),
        Request::Status(t) => journal::transition(root, t, State::Status, None),
        Request::Cancel(t) => journal::transition(root, t, State::Cancelled, None),
    }
}

#[tauri::command]
pub(crate) fn management_options() -> Value {
    actions("")
}

#[tauri::command]
pub(crate) fn management_tasks(app: AppHandle) -> Result<Vec<Value>, String> {
    let mut tasks = journal::list(&config_sync::ensure_configuration_dir(&app)?)?;
    for task in &mut tasks {
        if task["action"] == "script.run" && task["args"].is_object() {
            task["args"]["scriptPreview"] = json!(device::script_text(app.clone(), &task["args"])
                .unwrap_or_else(|_| "脚本不存在或已修改，请拒绝".into()));
        }
    }
    Ok(tasks)
}
#[tauri::command]
pub(crate) async fn management_review(
    app: AppHandle,
    task_id: String,
    approve: bool,
    confirmation: Option<String>,
    local: Option<Value>,
) -> Result<(), String> {
    let root = ensure_data_dir(&app)?;
    journal::review(&root, app, task_id, approve, confirmation, local)
}
