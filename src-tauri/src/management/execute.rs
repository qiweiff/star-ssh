use super::*;
use crate::helper_transfer as helper;

pub(super) fn safe_error(error: &str) -> String {
    for (needle, description) in [
        (
            "helper",
            "远端 helper 不可用，请先检查 helper.status、授权与协议版本",
        ),
        ("timed out", "操作超时，请核实实际状态"),
        ("timeout", "操作超时，请核实实际状态"),
        ("closed", "连接中断，请核实实际状态"),
        ("权限", "权限不足，请检查账号与本机授权"),
        ("permission", "权限不足，请检查账号与本机授权"),
        ("变化", "状态已变化，请重新查询"),
        ("占用", "资源正在使用"),
        ("桌面", "请打开 StarSSH 并连接目标服务器"),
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
    _args: &Value,
    pool: &Arc<SshPool>,
) -> Result<(Target, Value), String> {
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
    Ok((current, json!({"summary":a.label})))
}
pub(super) async fn local(
    _t: &Target,
    _a: Action,
    _args: &Value,
    _app: Option<&AppHandle>,
    _job: Option<&Entry>,
) -> Option<Result<Value, String>> {
    None
}
pub(super) async fn remote(
    t: &Target,
    a: Action,
    args: &Value,
    s: &SharedSshSession,
    _app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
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
        _ => Err("未实现的操作".into()),
    }
}
