use super::*;
use std::fs::{File, OpenOptions};

use tauri::Emitter;

const TTL: u64 = 10 * 60;
const LIMIT: usize = 120;
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) enum State {
    Planned,
    Waiting,
    Queued,
    Running,
    Succeeded,
    Partial,
    HandedOff,
    Failed,
    Cancelled,
    Expired,
    Unknown,
    Status,
}

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Entry {
    id: String,
    created: u64,
    selector: String,
    target: String,
    #[serde(default)]
    local_target: Option<bool>,
    stamp: String,
    action: String,
    pub(super) args: Value,
    preview: Value,
    state: State,
    detail: String,
    result: Value,
    #[serde(skip)]
    pub(super) local: Value,
    #[serde(default)]
    cancel_requested: bool,
    #[serde(default)]
    auto_approved: bool,
}
impl Entry {
    pub(super) fn task_id(&self) -> &str {
        &self.id
    }
    pub(super) fn confirmation(&self) -> Option<&str> {
        self.preview["confirmation"].as_str()
    }
    pub(super) fn preview(&self) -> &Value {
        &self.preview
    }
    fn new(
        t: &Grant,
        a: Action,
        args: Value,
        preview: Value,
        state: State,
    ) -> Result<Self, String> {
        Ok(Self {
            id: Uuid::new_v4().to_string(),
            created: current_timestamp()?,
            selector: if state == State::Planned {
                t.selector.clone()
            } else {
                digest(&json!(t.selector))
            },
            target: t.display.clone(),
            local_target: Some(a.local_scope().is_some()),
            stamp: t.stamp.clone(),
            action: a.name.into(),
            args,
            preview,
            state,
            detail: String::new(),
            result: Value::Null,
            local: Value::Null,
            cancel_requested: false,
            auto_approved: false,
        })
    }
    fn pending(&self) -> bool {
        matches!(self.state, State::Planned | State::Waiting | State::Queued)
    }
    fn can_skip_input(&self, a: Action) -> bool {
        a.kind == Kind::Review
            && a.selection_for(&self.preview).is_none()
            && private_fields(a.name).is_empty()
            && self.preview.get("confirmation").is_none()
    }
    fn can_auto(&self, grant: &Grant, a: Action) -> bool {
        grant.auto_approve
            && self.local_target == Some(false)
            && a.local_scope().is_none()
            && self.can_skip_input(a)
            && (a.name != "cluster.add" || self.preview["memberAutoApprove"] == true)
    }
    fn finish(&mut self, state: State) {
        self.state = state;
        self.selector = digest(&json!(self.selector));
        self.args = Value::Null;
        self.preview = Value::Null;
    }
    fn data(&self, desktop: bool) -> Value {
        let mut v = json!({"taskId":self.id,"action":self.action,"state":self.state,"created":self.created,"detail":self.detail});
        if self.auto_approved {
            v["autoApproved"] = json!(true);
        }
        if desktop {
            if let Ok(a) = catalog::get(&self.action) {
                v["approval"] = json!(a.approval());
                if self.state == State::Waiting {
                    v["needsInput"] = json!(!self.can_skip_input(a));
                }
            }
            v["target"] = json!(self.target);
            v["localTarget"] = json!(self.local_target.unwrap_or(false));
            v["label"] = json!(catalog::get(&self.action)
                .map(|a| a.label)
                .unwrap_or(&self.action));
            if self.state == State::Waiting {
                v["args"] = self.args.clone();
                if let Some(obj) = v["args"].as_object_mut() {
                    obj.remove("memberId");
                }
                if let Some((kind, required)) = catalog::get(&self.action)
                    .ok()
                    .and_then(|a| a.selection_for(&self.preview))
                {
                    v["resourceKind"] = json!(kind);
                    v["resourceRequired"] = json!(required);
                }
                v["fields"] = json!(private_fields(&self.action));
                v["confirmation"] = self.preview["confirmation"].clone();
            }
        } else {
            v["result"] = self.result.clone();
        }
        if self.pending() {
            v["expiresAt"] = json!(self.created + TTL);
            v["preview"] = self.preview.clone();
            if self.state == State::Waiting {
                v["next"] = json!("请用户在 StarSSH 右下角或 AI / MCP → 操作记录核对并批准");
            } else if self.state == State::Queued {
                v["next"] =
                    json!("已自动同意，等待桌面执行，请保持 StarSSH 桌面运行并查询任务状态");
            }
        }
        v
    }
    pub(super) fn progress(&self, dir: &Path, detail: &str) {
        let _ = change(
            dir,
            |rows| {
                if let Some(e) = rows
                    .iter_mut()
                    .find(|e| e.id == self.id && e.state == State::Running)
                {
                    e.detail = detail.chars().take(150).collect();
                }
                Ok(())
            },
            true,
        );
    }
}
fn lock_file(dir: &Path, name: &str) -> Result<File, String> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(name))
        .map_err(|e| e.to_string())
}
// Both the service and UI can claim jobs. Persist the state before any side effect.
// The execution lock also distinguishes process death from a disconnected MCP client.
fn claim(dir: &Path) -> Result<File, String> {
    let f = lock_file(dir, "_mcp_execution.lock")?;
    f.try_lock()
        .map_err(|_| "另一项 AI 变更正在执行，请稍后重试")?;
    Ok(f)
}
fn change<T>(
    dir: &Path,
    f: impl FnOnce(&mut Vec<Entry>) -> Result<T, String>,
    write: bool,
) -> Result<T, String> {
    change_checked(None, dir, f, |_| write)
}

fn change_checked<T>(
    root: Option<&Path>,
    dir: &Path,
    f: impl FnOnce(&mut Vec<Entry>) -> Result<T, String>,
    write: impl FnOnce(&T) -> bool,
) -> Result<T, String> {
    let lock = lock_file(dir, "_mcp_tasks.lock")?;
    lock.lock().map_err(|e| e.to_string())?;
    let path = dir.join("_mcp_tasks.bin");
    let mut rows: Vec<Entry> = if path.try_exists().map_err(|e| e.to_string())? {
        serde_json::from_slice(&connection_file::read(&path)?).map_err(|_| "无法读取操作记录")?
    } else {
        Vec::new()
    };
    let now = current_timestamp()?;
    let mut dirty = false;
    // Reap invalid local requests before listing the queue or counting its slots.
    // A request created before the target split has no compatible grant stamp.
    let mut active = None;
    for e in &mut rows {
        if e.pending() && (now < e.created || now - e.created >= TTL) {
            e.finish(State::Expired);
            dirty = true;
        }
        if e.pending() {
            let stale = match (e.local_target, root) {
                (None, _) => true,
                (Some(true), Some(root)) => {
                    let current = active.get_or_insert_with(|| {
                        local_id::load_active(root, dir).map(|item| {
                            item.filter(|id| id.enabled).map(|id| local_stamp(dir, &id))
                        })
                    });
                    current
                        .as_ref()
                        .is_ok_and(|stamp| stamp.as_ref() != Some(&e.stamp))
                }
                _ => false,
            };
            if stale {
                e.finish(State::Cancelled);
                dirty = true;
            }
        }
        if e.state == State::Running && claim(dir).is_ok() {
            e.finish(State::Unknown);
            e.detail = "执行进程已结束，请核实实际状态，勿重复提交".into();
            dirty = true;
        }
    }
    let value = f(&mut rows)?;
    if write(&value) || dirty {
        while rows.len() > LIMIT {
            let i = rows
                .iter()
                .position(|r| !r.pending() && r.state != State::Running)
                .ok_or("待处理计划过多")?;
            rows.remove(i);
        }
        let data = serde_json::to_vec(&rows).map_err(|e| e.to_string())?;
        if data.len() > 8 * 1024 * 1024 {
            return Err("操作记录已满，请先取消待处理计划".into());
        }
        connection_file::write(&path, &data)?;
    }
    Ok(value)
}
struct Poll {
    work: Option<(Grant, Action, Entry, File)>,
    changed: bool,
    next: u64,
}

fn poll_desktop(root: &Path, dir: &Path, now: u64) -> Result<Poll, String> {
    change_checked(
        Some(root),
        dir,
        |rows| {
            let mut poll = Poll {
                work: None,
                changed: false,
                next: u64::MAX,
            };
            for e in rows.iter_mut() {
                if e.state == State::Running {
                    poll.next = poll.next.min(now + 15);
                }
                if !matches!(e.state, State::Waiting | State::Queued) {
                    continue;
                }
                if e.local_target == Some(true) && e.state == State::Waiting {
                    poll.next = poll.next.min(e.created + TTL);
                    continue;
                }
                // Never promote a manual request, even if its ID has since opted in.
                let grant = catalog::get(&e.action).and_then(|a| {
                    let t = resolve_grant(root, &e.selector, a)?;
                    a.validate(&e.args)?;
                    if t.dir != dir
                        || t.stamp != e.stamp
                        || !a.approval()
                        || (e.state == State::Queued && !(e.auto_approved && e.can_auto(&t, a)))
                    {
                        return Err("授权已变更".to_string());
                    }
                    Ok((t, a))
                });
                let Ok((t, a)) = grant else {
                    if config_sync::configuration_dir(root)? != dir {
                        return Err("配置已切换".into());
                    }
                    e.finish(State::Cancelled);
                    poll.changed = true;
                    continue;
                };
                if e.state == State::Waiting {
                    poll.next = poll.next.min(e.created + TTL);
                    continue;
                }
                if poll.work.is_some() {
                    poll.next = now + 1;
                    continue;
                }
                if let Ok(guard) = claim(dir) {
                    e.state = State::Running;
                    poll.work = Some((t, a, e.clone(), guard));
                    poll.changed = true;
                } else {
                    poll.next = now + 1;
                }
            }
            Ok(poll)
        },
        |poll| poll.changed,
    )
}

#[cfg(test)]
pub(super) fn poll_for_test(root: &Path) -> Result<Option<(String, File)>, String> {
    Ok(poll_desktop(root, root, current_timestamp()?)?
        .work
        .map(|(_, _, entry, guard)| (entry.id, guard)))
}

// The MCP service writes the journal in a separate process. Watching it in
// Rust keeps queued work independent of WebView timer throttling.
pub(crate) fn watch(app: AppHandle, root: PathBuf) {
    tauri::async_runtime::spawn(async move {
        let mut previous = None;
        let mut next = 0;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(900)).await;
            let Ok((dir, owner)) = config_sync::configuration_profile(&root) else {
                continue;
            };
            let Ok(now) = current_timestamp() else {
                continue;
            };
            let marks = [
                "_mcp_tasks.bin",
                ai_ssh::CONNECTION_IDS_FILE,
                "_mcp_local_id.bin",
            ]
            .map(|name| {
                std::fs::metadata(dir.join(name))
                    .ok()
                    .and_then(|meta| Some((meta.modified().ok()?, meta.len())))
            });
            let key = (dir.clone(), owner, marks);
            let changed = previous.as_ref() != Some(&key);
            if !changed && now < next {
                continue;
            }
            if marks[0].is_none() {
                if previous.is_some() {
                    let _ = app.emit_to("main", "mcp-approvals-changed", ());
                }
                previous = Some(key);
                next = u64::MAX;
                continue;
            }
            let root = root.clone();
            let Ok(Ok(poll)) =
                tauri::async_runtime::spawn_blocking(move || poll_desktop(&root, &dir, now)).await
            else {
                continue;
            };
            previous = Some(key);
            next = poll.next;
            if let Some((t, a, e, guard)) = poll.work {
                start(t, a, e, guard, None, Some(app.clone()));
            }
            if changed || poll.changed {
                let _ = app.emit_to("main", "mcp-approvals-changed", ());
            }
        }
    });
}

pub(super) fn audit(t: &Grant, a: Action, ok: bool) -> Result<(), String> {
    change(
        &t.dir,
        |rows| {
            rows.push(Entry::new(
                t,
                a,
                Value::Null,
                Value::Null,
                if ok { State::Succeeded } else { State::Failed },
            )?);
            Ok(())
        },
        true,
    )
}
pub(super) fn list(root: &Path, dir: &Path) -> Result<Vec<Value>, String> {
    change_checked(
        Some(root),
        dir,
        |rows| Ok(rows.iter().rev().map(|e| e.data(true)).collect()),
        |_| false,
    )
}
pub(super) fn plan(t: &Grant, a: Action, args: Value, preview: Value) -> Result<Value, String> {
    change_checked(
        Some(&t.root),
        &t.dir,
        |rows| {
            t.verify(a)?;
            if rows.iter().filter(|e| e.pending()).count() >= 24 {
                return Err("待处理计划过多，请先取消或等待过期".into());
            }
            let mut e = Entry::new(t, a, args, preview, State::Planned)?;
            let requires_approval = a.approval() && !e.can_auto(t, a);
            e.preview["approval"] = json!(requires_approval);
            let mut v = e.data(false);
            v["planId"] = json!(e.id);
            v["requiresApproval"] = json!(requires_approval);
            rows.push(e);
            Ok(v)
        },
        |_| true,
    )
}
pub(super) fn transition(
    root: &Path,
    task: Task,
    op: State,
    pool: Option<Arc<SshPool>>,
) -> Result<Value, String> {
    let selector = management_selector(task.id, task.server_id.as_deref())?;
    let dir = config_sync::configuration_dir(root)?;
    let (value, work) = change(
        &dir,
        |rows| {
            let e = rows
                .iter_mut()
                .find(|e| {
                    e.id == task.task_id
                        && (e.selector == selector || e.selector == digest(&json!(selector)))
                })
                .ok_or("找不到该目标的任务")?;
            let a = catalog::get(&e.action)?;
            let t = resolve_grant(root, &selector, a)?;
            if t.dir != dir || t.stamp != e.stamp {
                return Err("任务授权或目标已变更".into());
            }
            let mut work = None;
            match op {
                State::Running if e.state == State::Planned => {
                    a.validate(&e.args)?;
                    e.auto_approved = e.can_auto(&t, a);
                    if a.approval() && !e.auto_approved {
                        e.state = State::Waiting;
                    } else if e.auto_approved
                        && !matches!(
                            module(a.name),
                            "terminal" | "docker" | "program" | "tmux" | "cron"
                        )
                    {
                        // Operations using a desktop handle must run in the desktop process.
                        e.state = State::Queued;
                    } else {
                        match claim(&dir) {
                            Ok(guard) => {
                                e.state = State::Running;
                                work = Some((t, a, e.clone(), guard));
                            }
                            Err(_) if e.auto_approved => e.state = State::Queued,
                            Err(error) => return Err(error),
                        }
                    }
                }
                State::Cancelled if e.pending() => e.finish(State::Cancelled),
                State::Cancelled if e.state == State::Running && cancellable(&e.action) => {
                    e.cancel_requested = true;
                    e.detail = "已请求取消，等待操作停止。已经生效的步骤不会撤销".into();
                }
                State::Cancelled if e.state == State::Running => {
                    return Err("已进入执行阶段，当前操作不能安全中断，请查询结果".into())
                }
                _ => {}
            }
            Ok((e.data(false), work))
        },
        op != State::Status,
    )?;
    if let Some((t, a, e, guard)) = work {
        start(t, a, e, guard, pool, None)
    }
    Ok(value)
}
// Apply a desktop choice to the in-memory job, never to the shared journal or MCP preview.
fn apply_selection(
    a: Action,
    preview: &Value,
    args: &mut Value,
    local: Option<&Value>,
) -> Result<(), String> {
    let Some((kind, required)) = a.selection_for(preview) else {
        return Ok(());
    };
    let fields = local.unwrap_or(&Value::Null);
    let id = string(fields, "resourceId");
    if id.trim().is_empty() {
        return if required {
            Err("请选择这次操作要使用的本机资源".into())
        } else {
            Ok(())
        };
    }
    match kind {
        "script" => {
            let revision = string(fields, "resourceRevision");
            if revision.is_empty() {
                return Err("请重新选择脚本".into());
            }
            args["id"] = json!(id);
            args["expectedRevision"] = json!(revision);
        }
        "ca" => args["caId"] = json!(id),
        "key" => {
            args[if a.name == "ssh.installKey" {
                "id"
            } else {
                "keyId"
            }] = json!(id)
        }
        _ => return Err("未知的本机资源".into()),
    }
    Ok(())
}

pub(super) fn review(
    root: &Path,
    app: AppHandle,
    id: String,
    approve: bool,
    confirmation: Option<String>,
    local: Option<Value>,
) -> Result<(), String> {
    let dir = config_sync::configuration_dir(root)?;
    let work = change(
        &dir,
        |rows| {
            let e = rows
                .iter_mut()
                .find(|e| e.id == id && e.state == State::Waiting)
                .ok_or("该请求已失效或已处理")?;
            if !approve {
                e.finish(State::Cancelled);
                return Ok(None);
            }
            let a = catalog::get(&e.action)?;
            let t = resolve_grant(root, &e.selector, a)?;
            if t.dir != dir || t.stamp != e.stamp || !a.approval() {
                return Err("计划已变化，请重新申请".into());
            }
            if let Some(expected) = e.preview["confirmation"].as_str() {
                if confirmation.as_deref() != Some(expected) {
                    return Err("请准确输入完整的确认名称".into());
                }
            }
            let mut work = e.clone();
            a.validate(&work.args)?;
            apply_selection(a, &work.preview, &mut work.args, local.as_ref())?;
            if a.kind == Kind::Private || !private_fields(a.name).is_empty() {
                let values = local.as_ref().ok_or("请填写本机字段")?;
                work.local = json!({});
                for field in private_fields(a.name).split_whitespace() {
                    let key = field.trim_end_matches('?');
                    let v = string(values, key);
                    if !v.trim().is_empty() {
                        work.local[key] = json!(v);
                    } else if field == key {
                        return Err(format!("请填写 {key}"));
                    }
                }
            }
            let guard = claim(&dir)?;
            e.state = State::Running;
            Ok(Some((t, a, work, guard)))
        },
        true,
    )?;
    if let Some((t, a, e, guard)) = work {
        start(t, a, e, guard, None, Some(app))
    }
    Ok(())
}
fn cancellable(name: &str) -> bool {
    matches!(
        name,
        "cert.issue" | "cert.origin" | "file.upload" | "file.download" | "docker.image.pull"
    )
}
pub(super) async fn wait_cancel(dir: &Path, entry: &Entry) {
    loop {
        if change(
            dir,
            |rows| Ok(rows.iter().any(|r| r.id == entry.id && r.cancel_requested)),
            false,
        ) == Ok(true)
        {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }
}

async fn monitor_cancel(dir: &Path, app: Option<&AppHandle>, entry: &Entry) {
    use tauri::Manager;
    if let Some(app) =
        app.filter(|_| cancellable(&entry.action) && entry.action != "docker.image.pull")
    {
        loop {
            wait_cancel(dir, entry).await;
            let sent = if entry.action.starts_with("cert.") {
                crate::site_certs::progress::site_certs_issue_cancel(app.state(), entry.id.clone())
            } else {
                crate::remote_files::file_transfer_cancel(app.state(), entry.id.clone())
            };
            if sent == Ok(true) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
    }
    std::future::pending::<()>().await;
}
fn start(
    t: Grant,
    a: Action,
    e: Entry,
    guard: File,
    pool: Option<Arc<SshPool>>,
    app: Option<AppHandle>,
) {
    tokio::spawn(async move {
        let _guard = guard;
        let outcome = tokio::select! {
            result=run_job(&t, a, &e, pool, app.clone())=>result,
            _=monitor_cancel(&t.dir,app.as_ref(),&e)=>unreachable!(),
        };
        let success = outcome.is_ok();
        let saved = change(
            &t.dir,
            |rows| {
                let record = rows.iter_mut().find(|x| x.id == e.id).ok_or("任务不存在")?;
                match outcome {
                    Ok(v) => {
                        if matches!(a.name, "desktop.open" | "desktop.install" | "desktop.exit") {
                            record.finish(State::HandedOff);
                            record.detail = "已转交桌面，请在本机继续".into();
                        } else if a.name == "compose.redisConnect" && v["partial"] == true {
                            record.finish(State::Partial);
                            record.detail = "Redis 已就绪，请核实转发和连通性".into();
                        } else if let Some(code) =
                            v["exitStatus"].as_u64().filter(|code| *code != 0)
                        {
                            record.finish(State::Failed);
                            record.detail = format!("命令退出码 {code}");
                        } else if v.to_string().len() >= 32 * 1024 {
                            record.finish(State::Unknown);
                            record.detail = "操作返回内容过大，请核实状态并缩小查询范围".into();
                        } else {
                            record.finish(State::Succeeded);
                            record.detail = "操作已完成".into();
                        }
                        if v.to_string().len() < 32 * 1024 {
                            record.result = v;
                        }
                    }
                    Err(error) => {
                        let upgrade_failed = a.name == "compose.upgrade"
                            && execute::upgrade_failure(&error).is_some();
                        record.finish(
                            if record.cancel_requested
                                || (!upgrade_failed
                                    && (error.contains("待核实")
                                        || execute::timed_out(&error)
                                        || error.contains("closed")))
                            {
                                State::Unknown
                            } else {
                                State::Failed
                            },
                        );
                        record.detail = if record.cancel_requested {
                            "已请求取消，请核实实际结果".into()
                        } else {
                            execute::safe_error(&error)
                        };
                    }
                }
                Ok(())
            },
            true,
        );
        if saved.is_err() {
            eprintln!("Could not finalize management task")
        }
        if let Some(app) = app {
            if success && matches!(module(a.name), "connection" | "group" | "script") {
                let _ = app.emit("sync-config-applied", false);
            }
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_is_supplied_exclusively_by_the_desktop() {
        for (action, field) in [
            ("script.run", "id"),
            ("ca.trust.install", "caId"),
            ("ssh.installKey", "id"),
            ("ssh.verifyKey", "keyId"),
        ] {
            let a = catalog::get(action).unwrap();
            let mut args = json!({});
            let preview = json!({"requiresKeySelection":true});
            assert!(a.validate(&json!({(field):"from-mcp"})).is_err());
            assert!(apply_selection(a, &preview, &mut args, None).is_err());
            let selected = json!({"resourceId":"local-choice","resourceRevision":"approved"});
            apply_selection(a, &preview, &mut args, Some(&selected)).unwrap();
            assert_eq!(args[field], "local-choice");
            if action == "script.run" {
                assert_eq!(args["expectedRevision"], "approved");
                assert!(apply_selection(
                    a,
                    &preview,
                    &mut args,
                    Some(&json!({"resourceId":"without-revision"}))
                )
                .is_err());
            }
        }
        let mut args = json!({});
        apply_selection(
            catalog::get("ssh.verifyKey").unwrap(),
            &json!({}),
            &mut args,
            None,
        )
        .unwrap();
        assert_eq!(args, json!({}));
    }
    #[test]
    fn journal_expires_and_recovers_orphaned_jobs() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let mut row = Entry {
            id: "a".into(),
            created: current_timestamp().unwrap() - TTL,
            selector: "not-shared".into(),
            target: "example".into(),
            local_target: Some(false),
            stamp: "s".into(),
            action: "helper.prepare".into(),
            args: json!({"key":"private"}),
            preview: Value::Null,
            state: State::Waiting,
            detail: String::new(),
            result: Value::Null,
            local: Value::Null,
            cancel_requested: false,
            auto_approved: false,
        };
        let guard = claim(dir).unwrap();
        assert!(claim(dir).is_err());
        change(
            dir,
            |rows| {
                rows.push(row.clone());
                row.state = State::Running;
                row.id = "b".into();
                rows.push(row);
                Ok(())
            },
            true,
        )
        .unwrap();
        let data = list(dir, dir).unwrap();
        assert_eq!(data[0]["state"], "running");
        assert_eq!(data[1]["state"], "expired");
        drop(guard);
        let data = list(dir, dir).unwrap();
        assert_eq!(data[0]["state"], "unknown");
        assert!(!json!(data).to_string().contains("private"));
    }
}
