//! Local, explicitly granted management actions. Neither MCP nor remote data
//! can select a Tauri command or supply the SSH login for a managed action.
mod applications;
mod catalog;
mod cluster;
mod device;
pub(crate) mod local_id;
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
pub(crate) use journal::watch;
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
    device: bool, // Legacy mixed grant. Never grants access to the desktop catalog.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    server_resources: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    auto_approve: bool,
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
            server_resources: false,
            auto_approve: false,
            actions: vec![],
            generation: String::new(),
        }
    }
    fn allows(&self, a: Action) -> bool {
        if a.local_scope().is_some()
            || (a.uses_local_input() && !self.device && !self.server_resources)
        {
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
    pub(crate) fn prepare_server_grant(&mut self) -> Result<(), String> {
        for name in &self.actions {
            if catalog::get(name)?.local_scope().is_some() {
                return Err("本机操作只能通过独立的本机 MCP ID 授权".into());
            }
        }
        self.device = false;
        self.server_resources = matches!(self.mode, Mode::Full | Mode::Custom);
        self.auto_approve &= self.server_resources;
        self.renew();
        Ok(())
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
    policy.prepare_server_grant()?;
    r.management = Some(policy);
    ai_ssh::write_connection_ids(&dir, &entries)
}

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Call {
    /// 本机操作仅传 starssh-local- 开头的本机 ID。服务器操作传单机或分组 ID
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
    /// 沿用计划的原始 ID，本机任务不传 serverId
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
struct Grant {
    root: PathBuf,
    dir: PathBuf,
    selector: String,
    display: String,
    auto_approve: bool,
    stamp: String,
}
#[derive(Clone)]
struct Target {
    grant: Grant,
    binding: String,
    pin: Option<crate::host_keys::TrustedHost>,
    connection: ConnectionConfig,
    helper: bool,
}
impl std::ops::Deref for Target {
    type Target = Grant;
    fn deref(&self) -> &Grant {
        &self.grant
    }
}

fn management_selector(id: String, server_id: Option<&str>) -> Result<String, String> {
    if id.starts_with(local_id::PREFIX) {
        if server_id.is_some() || !local_id::valid_id(&id) {
            return Err("请提供完整的本机 MCP ID，不要传 serverId".into());
        }
        return Ok(id);
    }
    ai_ssh::ssh_target_id(id, server_id)
}

fn local_stamp(dir: &Path, access: &local_id::LocalMcpId) -> String {
    digest(&json!([env!("CARGO_PKG_VERSION"), dir, access]))
}

fn resolve_grant(root: &Path, selector: &str, action: Action) -> Result<Grant, String> {
    let Some(scope) = action.local_scope() else {
        return resolve(root, selector, action).map(|t| t.grant);
    };
    if !local_id::valid_id(selector) {
        return Err("此操作需要独立的本机 MCP ID，请在「AI / MCP → 本机管理」中核对".into());
    }
    let dir = config_sync::configuration_dir(root)?;
    let access = local_id::load_active(root, &dir)?
        .filter(|a| a.enabled && a.id == selector && a.scopes.contains(&scope))
        .ok_or("本机 MCP ID 未启用或操作未授权，请在「AI / MCP → 本机管理」中核对")?;
    if !action.approval() || action.helper || dir != config_sync::configuration_dir(root)? {
        return Err("本机授权或配置已变化，请重新核对".into());
    }
    let stamp = local_stamp(&dir, &access);
    Ok(Grant {
        root: root.into(),
        dir,
        selector: selector.into(),
        display: "本机管理".into(),
        auto_approve: false,
        stamp,
    })
}

fn resolve(root: &Path, selector: &str, action: Action) -> Result<Target, String> {
    if action.local_scope().is_some() || selector.starts_with(local_id::PREFIX) {
        return Err("本机 MCP ID 与服务器、分组 ID 不可混用".into());
    }
    let (dir, owner) = config_sync::configuration_profile(root)?;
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
        owner,
        access,
        params.cache_key(),
        helper
    ]));
    let pin = params.trusted_host(root)?;
    let stamp = digest(&json!(["server-v2", binding, pin]));
    if (dir.clone(), owner) != config_sync::configuration_profile(root)? {
        return Err("配置已切换".into());
    }
    Ok(Target {
        grant: Grant {
            root: root.into(),
            dir,
            selector: selector.into(),
            display,
            auto_approve: access
                .management
                .as_ref()
                .is_some_and(|p| p.auto_approve && matches!(p.mode, Mode::Full | Mode::Custom)),
            stamp,
        },
        connection,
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
impl Grant {
    fn verify(&self, a: Action) -> Result<(), String> {
        if resolve_grant(&self.root, &self.selector, a)?.stamp != self.stamp {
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

async fn run_job(
    grant: &Grant,
    a: Action,
    job: &Entry,
    pool: Option<Arc<SshPool>>,
    app: Option<AppHandle>,
) -> Result<Value, String> {
    if a.local_scope().is_some() {
        let desktop = app.ok_or("请打开桌面端确认本机操作")?;
        // Keep profile-bound operations in the same account until completion.
        // sync.* rechecks inside the sync engine after it acquires this lock.
        let _profile = matches!(
            module(a.name),
            "ca" | "connection" | "group" | "key" | "script"
        )
        .then(|| config_sync::process_lock(&grant.root))
        .transpose()?;
        grant.verify(a)?;
        if module(a.name) == "ca" {
            return web::local(a, &job.args, Some(&desktop), Some(job));
        }
        return device::execute(grant, a, &job.args, Some(desktop), Some(job)).await;
    }
    let target = resolve(&grant.root, &grant.selector, a)?;
    if target.stamp != grant.stamp {
        return Err("授权变化".into());
    }
    run(&target, a, &job.args, pool, app, Some(job)).await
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
            let selector = management_selector(c.id, c.server_id.as_deref())?;
            if a.local_scope().is_some() {
                let grant = resolve_grant(root, &selector, a)?;
                let mut preview = json!({"summary":a.label,"scope":"本机当前配置","approval":true,"resource":catalog::project(&args,"name id group oldName newName revision version")});
                device::preview(a, &args, &mut preview)?;
                return journal::plan(&grant, a, args, preview);
            }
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
pub(crate) fn management_script_choices(app: AppHandle) -> Result<Value, String> {
    device::script_choices(app)
}
#[tauri::command]
pub(crate) fn management_tasks(app: AppHandle) -> Result<Vec<Value>, String> {
    journal::list(
        &ensure_data_dir(&app)?,
        &config_sync::ensure_configuration_dir(&app)?,
    )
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
