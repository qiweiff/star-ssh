use super::*;
use crate::helper_transfer as helper;

pub(super) fn timed_out(error: &str) -> bool {
    ["timeout", "timed out", "deadline exceeded", "超时"]
        .iter()
        .any(|s| error.contains(s))
}

// A nested Docker error may be a timeout even when recovery finished.
pub(super) fn upgrade_failure(error: &str) -> Option<&'static str> {
    if error.contains("更新失败，自动回滚也失败") {
        return Some(
            "更新和自动回滚均失败，请查询 compose.status 并确认是否执行 compose.recoverUpgrade",
        );
    }
    if error.contains("更新失败，已自动回滚至") {
        return Some("更新失败，已自动恢复原版本。请查询 compose.status 核实状态");
    }
    None
}

pub(super) fn safe_error(error: &str) -> String {
    if let Some(message) = upgrade_failure(error) {
        return message.into();
    }
    if timed_out(error) {
        return "操作超时，请先查询实际状态，避免重复提交".into();
    }
    for (needle, description) in [
        (
            "配对待核实",
            "成员已准备，请核实主节点是否接纳。若未接纳可在成员端取消待配对。",
        ),
        ("主节点发起", "请改由集群主节点发起配对"),
        (
            "Redis 安装待核实",
            "请先查询 compose.status 核实安装和健康状态，勿重复提交",
        ),
        (
            "Redis 监听方式",
            "请先核对并单独审批 compose.rebind，使 Redis 仅监听目标回环端口",
        ),
        (
            "Redis 状态异常",
            "请先核实 Redis 状态和保留的数据卷，暂不安装或创建转发",
        ),
        (
            "转发规则已存在",
            "已有冲突或未启用的规则，请用 forward.list 核实",
        ),
        ("本机端口占用", "本机端口已占用，请更换本机端口"),
        (
            "缺少 Docker",
            "先查询 docker.engine.status，单独审批 Docker 安装或启动与 Compose 插件安装",
        ),
        ("参数", "参数无效，请检查操作定义"),
        ("商店数据卷", "请使用应用商店的数据卷管理操作"),
        (
            "容器网络",
            "请核对容器网络与编排是否一致，避免重建时丢失额外连接",
        ),
        (
            "重新查询 compose.status",
            "更新条件已变化，请重新查询 compose.status",
        ),
        (
            "转发由其他会话持有",
            "请在端口转发面板核实，不能操作其他终端或 MCP 授权持有的转发",
        ),
        (
            "Compose 操作已提交",
            "操作已提交，请先用 compose.status 核实结果",
        ),
        (
            "仍在使用此账户",
            "仍有证书使用此账户，请先更换证书账户或移除关联",
        ),
        ("已允许公钥认证", "当前登录账号已允许公钥认证，无需重复启用"),
        ("D-Bus", "请检查服务器的 D-Bus 系统总线与 systemd 是否可用"),
        (
            "frp 配置含有不支持",
            "frp 配置字段或格式不受支持，原配置未修改",
        ),
        (
            "新库创建失败",
            "恢复需要未占用的新数据库名，请先核对数据库列表",
        ),
        ("未收到退出状态", "连接中断，请核实实际状态"),
        ("closed", "连接中断，请核实实际状态"),
        ("并发通道已满", "AI 并发通道已满，请稍后重试"),
        (
            "已有 daemon.json",
            "检测到现有 daemon.json，请将 dataRoot 设为空字符串、mirrors 设为空数组以保留配置",
        ),
        (
            "版本校验失败",
            "应用版本校验失败，请检查安装包和 systemd 隔离环境",
        ),
        ("Docker", "请先检查 Docker 与 Compose 运行状态"),
        (
            "helper",
            "远端 helper 不可用，请先检查 helper.status、授权与协议版本",
        ),
        ("权限", "权限不足，请检查账号与本机授权"),
        ("permission", "权限不足，请检查账号与本机授权"),
        (
            "转发规则已变化",
            "转发规则已变化，请用 forward.list 核实并重新生成计划",
        ),
        ("变化", "状态已变化，请重新查询"),
        ("占用", "资源正在使用"),
        ("桌面", "请确认 StarSSH 桌面端正在运行，无需打开服务器终端"),
        ("not found", "资源不存在"),
        ("不存在", "资源不存在"),
        ("已存在", "资源已存在"),
        ("未安装", "依赖未安装"),
        ("冲突", "配置冲突，请重新预览"),
        ("版本", "版本已变化，请重新预览"),
        ("OTP", "请在 StarSSH 完成登录验证"),
        ("指纹", "请在 StarSSH 核对主机指纹"),
    ] {
        if error.contains(needle) {
            return description.into();
        }
    }
    "请求失败，请在 StarSSH 核实状态和操作权限".to_owned()
}
pub(super) async fn check_helper(s: &SharedSshSession) -> Result<(), String> {
    let platform = helper::detect_remote_platform(s).await?;
    if !helper::is_remote_helper_current(s, &platform)
        .await
        .map_err(|e| e.to_string())?
    {
        return Err("helper 不兼容，请先执行 helper.prepare".into());
    }
    Ok(())
}
pub(super) async fn preview(
    t: &Target,
    a: Action,
    args: &Value,
    pool: &Arc<SshPool>,
) -> Result<(Target, Value), String> {
    if device::local_only(a.name) {
        let mut p = json!({"summary":a.label,"scope":"本机当前配置","approval":true,"resource":catalog::project(args,"name id group oldName newName revision version")});
        device::preview(t, a, args, &mut p)?;
        t.verify(a)?;
        return Ok((t.clone(), p));
    }
    // Stopping or deleting a rule must work even if the server is offline.
    if matches!(a.name, "forward.disable" | "forward.delete") {
        let mut report = json!({"summary":a.label,"target":t.display,"approval":a.approval(),"resources":{"id":args["id"]}});
        operations::preview(t, a, args, &mut report).await?;
        t.verify(a)?;
        return Ok((t.clone(), report));
    }
    let lease = pool
        .ai_channel(&t.root, &t.selector, Some(format!("预检 · {}", a.label)))
        .await?;
    if a.helper {
        check_helper(&lease.session.handle).await?;
    }
    let current = resolve(&t.root, &t.selector, a)?;
    if current.binding != t.binding
        || current.pin.as_ref() != Some(&lease.session.trusted)
        || (t.pin.is_some() && current.pin != t.pin)
    {
        return Err("预检期间连接或指纹变化".into());
    }
    let mut report = json!({"summary":a.label,"target":t.display,"approval":a.approval(),"resources":catalog::project(args,"id name service reference instance project path version revision action kind listenAddr targetAddr forwardType file")});
    let key = SshConnectionParams::from(&current.connection).cache_key();
    SESSION
        .scope(
            Scoped {
                key,
                session: lease.session.handle.clone(),
                action: a,
            },
            async {
                if a.name == "compose.redisConnect" {
                    return redis::preview(&current, args, &mut report).await;
                }
                match module(a.name) {
                    "docker" | "program" | "forward" => {
                        operations::preview(&current, a, args, &mut report).await?
                    }
                    "store" | "compose" | "database" => {
                        applications::preview(&current, a, args, &mut report).await?
                    }
                    "nginx" | "website" | "cert" | "ca" => {
                        web::preview(&current, a, args, &mut report).await?
                    }
                    "cluster" => cluster::preview(&current, a, args, &mut report).await?,
                    _ => workspace::preview(&current, a, args, &mut report).await?,
                }
                Ok::<_, String>(())
            },
        )
        .await?;
    Ok((current, report))
}
pub(super) async fn local(
    t: &Target,
    a: Action,
    args: &Value,
    app: Option<&AppHandle>,
    job: Option<&Entry>,
) -> Option<Result<Value, String>> {
    match module(a.name) {
        "ca" if !a.helper => Some(web::local(a, args, app, job)),
        _ if device::local_only(a.name) => {
            Some(device::execute(t, a, args, app.cloned(), job).await)
        }
        "forward" => Some(operations::forward(t, a, args, app, job).await),
        "store" if a.name == "store.catalog" => {
            Some(applications::catalog_read(app, args["refresh"] == true).await)
        }
        _ => None,
    }
}
pub(super) async fn remote(
    t: &Target,
    a: Action,
    args: &Value,
    s: &SharedSshSession,
    app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    if let Some(e) = job {
        e.progress(&t.dir, a.label)
    }
    if a.name == "compose.redisConnect" {
        return redis::execute(t, a, args, app.ok_or("请打开桌面")?, job.ok_or("缺少计划")?).await;
    }
    match module(a.name) {
        "nginx" | "website" | "cert" | "ca" => return web::execute(t, a, args, app, job).await,
        "cluster" => return cluster::execute(t, a, args, app, job).await,
        "docker" => return operations::docker(t, a, args, s, job).await,
        "program" => return operations::program(t, a, args, job).await,
        "store" | "compose" | "database" => {
            return applications::execute(t, a, args, app, job).await
        }
        _ => {}
    }
    let connection = t.connection.clone();
    match a.name {
        "system.overview" => {
            helper::get_star_ssh_overview(
                crate::models::OverviewRequest { connection },
                args["details"] == true,
            )
            .await
        }
        "helper.status" => {
            let platform = helper::detect_remote_platform(s).await?;
            let ready = helper::is_remote_helper_current(s, &platform)
                .await
                .map_err(|e| e.to_string())?;
            Ok(json!({"platform":platform,"ready":ready,"transferAllowed":t.helper}))
        }
        "helper.prepare" => {
            if let Some(e) = job {
                e.progress(&t.dir, "准备远端 helper")
            }
            let result = helper::install_helper_with_session(s).await?;
            Ok(
                json!({"installed":result.installed,"version":result.version,"platform":result.platform}),
            )
        }
        _ => workspace::execute(t, a, args, s, app, job).await,
    }
}
