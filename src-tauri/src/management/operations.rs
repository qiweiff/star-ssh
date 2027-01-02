use super::*;
use crate::{docker as d, port_forward::rules as f, programs::programs_action, session::SshState};
use catalog::project;
use tauri::Manager;

async fn programs(t: &Target) -> Result<Value, String> {
    let v = programs_action(t.connection.clone(), crate::programs::ProgramAction::List).await?;
    Ok(v["programs"].clone())
}
fn program_row<'a>(list: &'a Value, args: &Value) -> Result<&'a Value, String> {
    list.as_array()
        .and_then(|rows| rows.iter().find(|r| r["id"] == args["id"]))
        .ok_or_else(|| "程序不存在".into())
}
fn version(row: &Value) -> String {
    digest(&json!([
        row["id"],
        row["name"],
        row["command"],
        row["workingDirectory"],
        row["note"]
    ]))
}
fn docker_check(a: Action, args: &Value) -> Result<(), String> {
    for k in [
        "name",
        "reference",
        "project",
        "container",
        "network",
        "configFiles",
        "service",
    ] {
        if let Some(name) = args[k].as_str() {
            if name.trim_start().starts_with('-') {
                return Err("拒绝选项形式的参数".into());
            }
        }
    }
    if a.name == "docker.compose.control"
        && matches!(args["action"].as_str(), Some("up" | "recreate"))
        && string(args, "configFiles").trim().is_empty()
    {
        return Err("此操作需要 configFiles 参数".into());
    }
    if args["tail"]
        .as_u64()
        .is_some_and(|n| !(1..=500).contains(&n))
    {
        return Err("日志参数超限".into());
    }
    if matches!(a.name, "docker.volume.delete" | "docker.volume.create")
        && string(args, "name")
            .trim()
            .to_ascii_lowercase()
            .starts_with("starssh-")
    {
        return Err("商店数据卷不能在此修改".into());
    }
    if a.name == "docker.prune" && args["kind"] == "volume" {
        return Err("请逐个删除非商店数据卷".into());
    }
    Ok(())
}
pub(super) async fn preview(
    t: &Target,
    a: Action,
    args: &Value,
    p: &mut Value,
) -> Result<(), String> {
    match module(a.name) {
        "program" if a.name != "program.create" => {
            let list = programs(t).await?;
            let row = program_row(&list, args)?;
            p["current"] = project(row, "id name state workingDirectory");
            p["version"] = json!(version(row));
            if a.name == "program.delete" {
                p["confirmation"] = row["name"].clone()
            }
        }
        "docker" => {
            docker_check(a, args)?;
            match a.name {
                "docker.volume.delete" => {
                    let current = d::docker_volume_inspect(request(t, args)?).await?;
                    if current["name"] != args["name"] {
                        return Err("卷名称变化".into());
                    }
                    p["confirmation"] = args["name"].clone();
                    p["version"] = json!(digest(&current));
                }
                "docker.container.control" | "docker.container.delete" => {
                    let row = d::docker_container_inspect(request(t, args)?).await?;
                    p["current"] = project(&row, "id name image state");
                    if row["id"].as_str().is_none_or(str::is_empty) {
                        return Err("容器不存在".into());
                    }
                }
                "docker.engine.install" | "docker.engine.compose" | "docker.engine.start" => {
                    p["current"] = project(
                        &d::docker_engine_status(t.connection.clone()).await?,
                        "state version platform arch compose",
                    );
                }
                "docker.prune" | "docker.image.prune" => {
                    p["space"] = d::docker_system_df(request(t, &json!({}))?).await?
                }
                _ => {}
            }
        }
        "forward" => {
            if a.name == "forward.create" {
                p["listen"] = args["listenAddr"].clone();
                p["destination"] = args["targetAddr"].clone();
                p["warning"] = json!("请核实监听的网卡和访问范围，非回环地址可对外开放");
            } else {
                let list = lookup(t, "forward.list", &json!({})).await?;
                p["current"] = list
                    .as_array()
                    .and_then(|rows| rows.iter().find(|r| r["id"] == args["id"]))
                    .ok_or("规则不存在")?
                    .clone();
                if p["current"]["enabled"] == true && p["current"]["inThisSession"] != true {
                    return Err("转发由其他会话持有".into());
                }
            }
        }
        _ => {}
    }
    Ok(())
}
pub(super) async fn program(
    t: &Target,
    a: Action,
    args: &Value,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let op = verb(a.name);
    if op == "list" {
        return Ok(project(
            &programs(t).await?,
            "id name workingDirectory state",
        ));
    }
    let id = if op == "create" {
        Uuid::new_v4().to_string()
    } else {
        let list = programs(t).await?;
        if job.ok_or("缺少计划")?.preview()["version"] != version(program_row(&list, args)?) {
            return Err("程序已变化".into());
        }
        string(args, "id")
    };
    let mut v = json!({"type":op,"id":id});
    if matches!(op, "create" | "update") {
        v["program"] = json!({"name":args["name"],"command":args["command"],"workingDirectory":args["workingDirectory"],"note":string(args,"note")});
    }
    let result = programs_action(t.connection.clone(), parse(v)?).await?;
    if op == "logs" {
        return Ok(log_summary(result));
    }
    let current = programs(t).await.map_err(|_| "操作已提交，回读 timeout")?;
    let row = program_row(&current, &json!({"id":id})).ok();
    Ok(json!({"id":id,"current":row.map(|r|project(r,"id name state"))}))
}

// A persistent listener carries the authorization identity, never the login
// credentials. Group membership, profile, connection, policy generation and
// trusted host are all part of the resolved target and must remain unchanged.
#[derive(Clone)]
pub(crate) struct ForwardGrant {
    root: PathBuf,
    selector: String,
    stamp: String,
    action: Action,
}

impl ForwardGrant {
    pub(crate) fn same_target(&self, other: &Self) -> bool {
        self.selector == other.selector && self.stamp == other.stamp
    }

    fn current(&self) -> Result<Target, String> {
        let t = resolve(&self.root, &self.selector, self.action)?;
        if t.stamp != self.stamp {
            return Err("连接、指纹或授权已变化，请重新生成计划".into());
        }
        Ok(t)
    }

    pub(crate) fn verify(&self) -> Result<(), String> {
        self.current().map(|_| ())
    }

    pub(crate) async fn connect(&self) -> Result<crate::ssh_service::ManagedLink, String> {
        let t = self.current()?;
        let pin = t.pin.as_ref().ok_or("请先核对服务器指纹")?;
        crate::ssh_service::managed_forward_link(
            &self.root,
            self.selector.clone(),
            SshConnectionParams::from(&t.connection).cache_key(),
            self.action.label.into(),
            pin,
        )
        .await
    }

    pub(crate) async fn wait_invalid(&self, link: &SharedSshSession) {
        // Changes may come from sync or a different process. Check the actual
        // grant on disk even if no new TCP connections are being accepted.
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if link.is_closed() {
                return;
            }
            let grant = self.clone();
            if !matches!(
                tokio::task::spawn_blocking(move || grant.verify()).await,
                Ok(Ok(()))
            ) {
                return;
            }
        }
    }
}

pub(super) async fn forward(
    t: &Target,
    a: Action,
    args: &Value,
    app: Option<&AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let state = app.ok_or("桌面不可用")?.state::<SshState>();
    let expected = job
        .and_then(|entry| entry.preview().get("current"))
        .cloned()
        .map(parse)
        .transpose()?;
    forward_with_state(t, a, args, &state, expected.as_ref()).await
}

pub(super) async fn forward_with_state(
    t: &Target,
    a: Action,
    args: &Value,
    state: &SshState,
    expected: Option<&f::PortForwardRuleInfo>,
) -> Result<Value, String> {
    let connection = f::PortForwardConnection {
        host: t.connection.host.clone(),
        username: t.connection.username.clone(),
        port: t.connection.port,
    };
    let grant = ForwardGrant {
        root: t.root.clone(),
        selector: t.selector.clone(),
        stamp: t.stamp.clone(),
        action: a,
    };
    let rules = f::RuleContext::background(state, &t.root, connection, grant);
    let id = string(args, "id");
    match a.name {
        "forward.list" => return value(rules.list()?),
        "forward.create" => rules.create(parse(args.clone())?).await?,
        "forward.enable" | "forward.disable" => {
            rules
                .change(&id, a.name == "forward.enable", expected)
                .await?
        }
        "forward.delete" => rules.remove(&id, expected).await?,
        _ => return Err("未知转发操作".into()),
    }
    value(rules.list().map_err(|_| "操作已提交，回读 timeout")?)
}

pub(super) async fn docker(
    t: &Target,
    a: Action,
    args: &Value,
    s: &SharedSshSession,
    job: Option<&Entry>,
) -> Result<Value, String> {
    docker_check(a, args)?;
    let c = t.connection.clone();
    if a.name == "docker.volume.delete" {
        approved(job, &string(args, "name"))?;
        let v = d::docker_volume_inspect(request(t, args)?).await?;
        if job.unwrap().preview()["version"] != digest(&v) {
            return Err("数据卷变化".into());
        }
    }
    let mut data = args.clone();
    if matches!(
        a.name,
        "docker.container.control" | "docker.container.delete"
    ) {
        // Operate on the immutable container ID even if the name is reused.
        data["name"] = job.ok_or("缺少计划")?.preview()["current"]["id"].clone();
    }
    if a.name.starts_with("docker.compose.") && data["configFiles"].is_null() {
        data["configFiles"] = json!("")
    }
    if a.name == "docker.compose.control" && data["service"].is_null() {
        data["service"] = json!("")
    }
    let args = &data;
    let v = match a.name {
        "docker.engine.status" => d::docker_engine_status(c).await?,
        "docker.engine.versions" => d::docker_engine_versions(c).await?,
        "docker.engine.install" | "docker.engine.compose" | "docker.engine.start" => {
            let mut v = args.clone();
            v["action"] = json!(verb(a.name));
            d::docker_engine_apply(c, parse(v)?, progress(t, job)).await?
        }
        "docker.image.pull" => {
            let cmd = format!(
                "docker pull {}",
                crate::helper_transfer::shell_escape_arg(&string(args, "reference"))
            );
            let task = job.ok_or("缺少拉取任务")?;
            task.progress(&t.dir, "正在拉取镜像");
            let out =
                workspace::command_summary(s, cmd, 900, journal::wait_cancel(&t.dir, task)).await?;
            if out["exitStatus"] != 0 {
                return Err("Docker pull failed".into());
            }
            return Ok(json!({"pulled":args["reference"]}));
        }
        "docker.dashboard" => d::docker_dashboard(request(t, args)?).await?,
        "docker.container.list" => d::docker_container_list(request(t, args)?).await?,
        "docker.container.inspect" => d::docker_container_inspect(request(t, args)?).await?,
        "docker.container.logs" => d::docker_container_logs(request(t, args)?).await?,
        "docker.container.control" => d::docker_container_control(request(t, args)?).await?,
        "docker.container.delete" => d::docker_container_delete(request(t, args)?).await?,
        "docker.container.run" => d::docker_container_run(request(t, args)?).await?,
        "docker.image.list" => d::docker_image_list(request(t, args)?).await?,
        "docker.image.delete" => d::docker_image_delete(request(t, args)?).await?,
        "docker.image.prune" => d::docker_image_prune(request(t, args)?).await?,
        "docker.compose.list" => d::docker_compose_list(request(t, args)?).await?,
        "docker.compose.ps" => d::docker_compose_ps(request(t, args)?).await?,
        "docker.compose.logs" => d::docker_compose_logs(request(t, args)?).await?,
        "docker.compose.control" => d::docker_compose_control(request(t, args)?).await?,
        "docker.system.df" => d::docker_system_df(request(t, args)?).await?,
        "docker.prune" => d::docker_prune(request(t, args)?).await?,
        "docker.network.list" => d::docker_network_list(request(t, args)?).await?,
        "docker.network.inspect" => d::docker_network_inspect(request(t, args)?).await?,
        "docker.network.create" => d::docker_network_create(request(t, args)?).await?,
        "docker.network.delete" => d::docker_network_delete(request(t, args)?).await?,
        "docker.network.connect" => d::docker_network_connect(request(t, args)?).await?,
        "docker.network.disconnect" => d::docker_network_disconnect(request(t, args)?).await?,
        "docker.volume.list" => d::docker_volume_list(request(t, args)?).await?,
        "docker.volume.inspect" => d::docker_volume_inspect(request(t, args)?).await?,
        "docker.volume.create" => d::docker_volume_create(request(t, args)?).await?,
        "docker.volume.delete" => d::docker_volume_delete(request(t, args)?).await?,
        _ => return Err("未知 Docker 操作".into()),
    };
    if verb(a.name) == "logs" {
        return Ok(log_summary(v));
    }
    if a.name == "docker.system.df" || a.name == "docker.engine.versions" {
        return Ok(v);
    }
    if !a.read() {
        return Ok(
            json!({"completed":true,"resource":project(args,"name project service reference")}),
        );
    }
    Ok(guarded(&v,"containerTotal containerRunning imageCount composeCount networkCount volumeCount id name driver image platform arch version compose action state status restartPolicy hostname networkMode workingDir cpuPercent memUsage memLimit createdAt composeProject composeService repoTag size created dangling configFiles scope subnet gateway mountpoint container"))
}
