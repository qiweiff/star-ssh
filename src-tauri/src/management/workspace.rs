use super::*;
use crate::{
    cron as c, helper_transfer as h, remote_data as rd, remote_files as f, ssh_management as ssh,
    tmux as tm,
};
use catalog::project;
use tauri::Manager;

async fn processes(t: &Target) -> Result<Value, String> {
    let data = h::get_star_ssh_process_list(request(t, &json!({}))?).await?;
    Ok(project(&data["processes"],"pid ppid user state name parentName cpuPercent memoryRss memoryVsz startedAt threads priority nice fdCount readBytes writeBytes"))
}
async fn process_identity(t: &Target, args: &Value) -> Result<Value, String> {
    let rows = processes(t).await?;
    let row = rows
        .as_array()
        .into_iter()
        .flatten()
        .find(|r| r["pid"] == args["pid"])
        .ok_or("进程不存在")?;
    if args["pid"].as_u64().unwrap_or_default() <= 1 || string(row, "startedAt").is_empty() {
        return Err("不能确认进程身份".into());
    }
    Ok(project(row, "pid name user startedAt"))
}

fn revision(v: &str) -> String {
    digest(&json!(v))
}
async fn current_text(t: &Target, path: &str) -> Result<String, String> {
    let c = t.connection.clone();
    let path = path.to_string();
    let bytes = tauri::async_runtime::spawn_blocking(bind_blocking(move || {
        crate::sftp_files::file_read_prefix(&c, &path, 1024 * 1024 + 1)
    }))
    .await
    .map_err(|_| "文件读取失败")??;
    if bytes.len() > 1024 * 1024 || bytes.contains(&0) {
        return Err("请使用文件传输处理大型或二进制文件".into());
    }
    String::from_utf8(bytes).map_err(|_| "仅支持 UTF-8 文本".into())
}
fn text_path(a: Action, args: &Value) -> String {
    if module(a.name) == "hosts" {
        "/etc/hosts".into()
    } else {
        string(args, "path")
    }
}
fn fragment(text: &str, args: &Value) -> Result<Value, String> {
    let offset = args["offset"].as_u64().unwrap_or_default() as usize;
    let length = args["length"].as_u64().unwrap_or(4096).clamp(1, 6000) as usize;
    let lower = text.to_ascii_lowercase();
    if [
        "private key-----",
        "password",
        "passwd",
        "secret",
        "accesskey",
        "token",
        "authorization:",
        "api_key",
        "apikey",
        "cookie:",
        "credentials",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        return Err("内容可能包含敏感信息，仅可在桌面查看".into());
    }
    let part: String = text.chars().skip(offset).take(length).collect();
    Ok(
        json!({"content":part,"revision":revision(text),"offset":offset,"total":text.chars().count()}),
    )
}

fn cron_summary(v: &Value) -> Value {
    let mut out = json!({"periodic":project(&v["periodic"],"dir name")});
    for key in ["crontabs", "files"] {
        out[key] = Value::Array(
            v[key]
                .as_array()
                .into_iter()
                .flatten()
                .map(|r| {
                    let mut row = project(r, "user path");
                    row["revision"] = json!(revision(&string(r, "content")));
                    row["entries"] = project(&r["entries"], "line disabled kind schedule user");
                    row
                })
                .collect(),
        )
    }
    out
}
async fn cron_source(t: &Target, a: Action, args: &Value) -> Result<String, String> {
    let v = c::cron_list(request(t, &json!({}))?).await?;
    let (kind, key) = if a.name == "cron.saveUser" {
        ("crontabs", "user")
    } else {
        ("files", "path")
    };
    let old = v[kind]
        .as_array()
        .into_iter()
        .flatten()
        .find(|r| r[key] == args[key])
        .map(|row| string(row, "content"))
        .unwrap_or_default();
    if revision(&old) != args["expectedRevision"] {
        return Err("定时任务版本已变化".into());
    }
    Ok(old)
}
async fn directory(t: &Target) -> Result<Value, String> {
    value(rd::get_remote_data_dir(request(t, &json!({}))?).await?)
}
pub(super) async fn preview(
    t: &Target,
    a: Action,
    args: &Value,
    p: &mut Value,
) -> Result<(), String> {
    if a.name == "terminal.run" {
        non_interactive(&string(args, "command"))?;
    }
    match a.name {
        "process.signal" => {
            p["current"] = process_identity(t, args).await?;
            p["confirmation"] = json!(args["pid"].to_string())
        }
        "server.migrate" => {
            p["current"] = rd::preview_remote_data_dir(request(t, args)?).await?;
            p["confirmation"] = args["path"].clone();
            p["warning"] = json!("可能迁移证书、网站和应用数据")
        }
        "file.read" | "file.write" | "hosts.save" | "hosts.list" => {
            let path = text_path(a, args);
            let content = current_text(t, &path).await?;
            p["bytes"] = json!(content.len());
            p["revision"] = json!(revision(&content));
            if a.name == "file.write" || a.name == "hosts.save" {
                if p["revision"] != args["expectedRevision"] {
                    return Err("版本变化".into());
                }
                p["newBytes"] = json!(string(args, "content").len())
            } else {
                p["warning"] = json!("允许 AI 获取此路径的文本内容，请先确认其中不含敏感信息。");
                p["confirmation"] = json!(path);
            }
        }
        "file.upload" => p["confirmation"] = args["remotePath"].clone(),
        "file.delete" => {
            crate::sftp_files::managed_delete_path(&string(args, "path"))?;
            if args["isDirectory"] == true {
                p["warning"] = json!("将递归删除整个目录及其内容，无法撤销")
            }
            p["confirmation"] = args["path"].clone()
        }
        "cron.saveUser" | "cron.saveFile" => {
            let old = cron_source(t, a, args).await?;
            p["previousLines"] = json!(old.lines().count());
            p["warning"] = json!("将替换完整定时任务配置")
        }
        "ssh.passwordPolicy" | "ssh.enableKey" | "ssh.revokeKey" => {
            p["confirmation"] = json!(t.connection.username);
            p["warning"] = json!("将验证备用登录能力，请保留当前 SSH 会话");
        }
        "script.run" => p["warning"] = json!("将在目标账号下执行本机脚本，核对完整命令后再继续"),
        "terminal.run" => {
            p["warning"] = json!("执行任意远端命令，可修改系统或读取凭据，请逐行核对")
        }
        _ => {}
    }
    Ok(())
}
async fn files(
    t: &Target,
    a: Action,
    args: &Value,
    app: AppHandle,
    e: &Entry,
) -> Result<Value, String> {
    let mut v = args.clone();
    match a.name {
        "file.list" => {
            let data = value(f::file_list(request(t, args)?).await?)?;
            let rows = &data["items"];
            let entries = rows
                .as_array()
                .into_iter()
                .flatten()
                .skip(args["offset"].as_u64().unwrap_or(0) as usize)
                .take(50)
                .collect::<Vec<_>>();
            Ok(json!({"total":rows.as_array().map(Vec::len),"entries":entries}))
        }
        "file.read" | "file.write" | "hosts.list" | "hosts.save" => {
            let path = text_path(a, args);
            let old = current_text(t, &path).await?;
            if e.preview()["revision"] != revision(&old) {
                return Err("文件版本变化".into());
            }
            if a.name == "file.read" || a.name == "hosts.list" {
                return fragment(&old, args);
            }
            t.verify(a)?;
            v["path"] = json!(path);
            v["expectedContent"] = json!(old);
            f::file_write(request(t, &v)?).await.map_err(String::from)?;
            Ok(json!({"revision":revision(&string(args,"content"))}))
        }
        "file.create" => value(f::file_create(request(t, args)?).await?),
        "file.rename" => value(f::file_rename(request(t, args)?).await?),
        "file.copy" => value(f::file_copy(request(t, args)?).await?),
        "file.permissions" => value(f::file_permissions(request(t, args)?).await?),
        "file.chmod" => value(f::file_chmod(request(t, args)?).await?),
        "file.delete" => value(f::file_delete(request(t, args)?).await?),
        "file.upload" | "file.download" => {
            v["taskId"] = json!(e.task_id());
            v["localPath"] = e.local["localPath"].clone();
            let path = Path::new(v["localPath"].as_str().ok_or("缺少本机路径")?);
            if !path.is_absolute() {
                return Err("请输入本机绝对路径".into());
            }
            if a.name == "file.upload" {
                f::file_upload(app.clone(), app.state(), request(t, &v)?).await?;
            } else {
                if path.try_exists().map_err(|err| err.to_string())? {
                    return Err("本机文件已存在".into());
                }
                f::file_download(app.clone(), app.state(), request(t, &v)?).await?;
            }
            Ok(json!({"transferred":true}))
        }
        _ => Err("未知文件操作".into()),
    }
}
async fn ssh_action(
    t: &Target,
    a: Action,
    args: &Value,
    app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let c = t.connection.clone();
    let ui = || app.clone().ok_or("桌面不可用");
    let key = if let Some(id) = args.get("keyId") {
        Some(parse(
            json!({"id":id,"passphrase":string(&local_fields(job),"passphrase")}),
        )?)
    } else {
        None
    };
    match a.name {
        "ssh.policy" => value(ssh::ssh_management_login_policy(c).await?),
        "ssh.rules" => value(ssh::ssh_management_scan_login_rules(c).await?),
        "ssh.authorized" => {
            let v = value(ssh::ssh_management_authorized_keys(c).await?)?;
            Ok(
                json!({"usingDefaultPaths":v["usingDefaultPaths"],"installPath":v["installPath"],"keys":project(&v["keys"],"path fingerprint algorithm")}),
            )
        }
        "ssh.installKey" => value(
            ssh::ssh_management_install_key(
                ui()?,
                c,
                parse(args["id"].clone())?,
                args["repair"].as_bool(),
            )
            .await?,
        ),
        "ssh.verifyKey" => value(ssh::ssh_management_verify_key(ui()?, c, key).await?),
        "ssh.revokeKey" => value(
            ssh::ssh_management_revoke_key(
                ui()?,
                c,
                string(args, "path"),
                string(args, "fingerprint"),
                key,
            )
            .await?,
        ),
        "ssh.passwordPolicy" => value(
            ssh::ssh_management_set_password_policy(ui()?, c, args["disable"] == true, key, None)
                .await?,
        ),
        "ssh.enableKey" => {
            let scope = project(args, "mode revision addresses");
            value(ssh::ssh_management_enable_public_key(ui()?, c, key, parse(scope)?).await?)
        }
        _ => Err("未知 SSH 操作".into()),
    }
}
pub(super) async fn execute(
    t: &Target,
    a: Action,
    args: &Value,
    s: &SharedSshSession,
    app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let ui = || app.clone().ok_or("桌面不可用");
    let entry = || job.ok_or("缺少审批");
    match a.name {
        "process.list" => processes(t).await,
        "process.signal" => {
            if process_identity(t, args).await? != entry()?.preview()["current"] {
                return Err("进程身份变化".into());
            }
            t.verify(a)?;
            h::kill_star_ssh_process(request(t, args)?).await
        }
        "environment.keys" => Ok(project(
            &value(h::list_remote_environment(request(t, args)?).await?)?,
            "key",
        )),
        "server.directory" => directory(t).await,
        "server.migrate" => {
            t.verify(a)?;
            value(
                rd::apply_remote_data_dir(request(t, args)?, Some(&entry()?.preview()["current"]))
                    .await?,
            )
        }
        "tmux.list" => value(tm::tmux_list(request(t, args)?).await?),
        "tmux.create" => value(tm::tmux_session_create(request(t, args)?).await?),
        "tmux.window.create" => {
            let mut v = args.clone();
            v["command"] = json!(string(args, "command"));
            value(tm::tmux_window_create(request(t, &v)?).await?)
        }
        "tmux.window.rename" => value(tm::tmux_window_rename(request(t, args)?).await?),
        "tmux.window.select" => value(tm::tmux_window_select(request(t, args)?).await?),
        "tmux.window.close" => value(tm::tmux_window_kill(request(t, args)?).await?),
        "cron.status" => c::cron_status(request(t, args)?).await,
        "cron.list" => Ok(cron_summary(&c::cron_list(request(t, args)?).await?)),
        "cron.saveUser" | "cron.saveFile" => {
            let mut v = args.clone();
            v["expectedContent"] = json!(cron_source(t, a, args).await?);
            t.verify(a)?;
            if a.name == "cron.saveUser" {
                c::cron_save_user(request(t, &v)?).await
            } else {
                c::cron_save_file(request(t, &v)?).await
            }
        }
        "terminal.run" | "script.run" => {
            let cmd = if a.name == "script.run" {
                device::script_text(ui()?, args)?
            } else {
                string(args, "command")
            };
            command_summary(s, non_interactive(&cmd)?, 180, std::future::pending()).await
        }
        name if name.starts_with("ssh.") => ssh_action(t, a, args, app, job).await,
        name if name.starts_with("file.") || name.starts_with("hosts.") => {
            files(t, a, args, ui()?, entry()?).await
        }
        _ => Err("未知工作区操作".into()),
    }
}
fn non_interactive(source: &str) -> Result<String, String> {
    let cmd = source.replace("\r\n", "\n").replace('\r', "\n");
    if cmd.trim().is_empty() || cmd.lines().any(|l| matches!(l.trim(), "^C" | "^D" | "^Z")) {
        return Err("交互控制键仅可在桌面终端执行".into());
    }
    Ok(cmd)
}

pub(super) async fn command_summary(
    s: &SharedSshSession,
    cmd: String,
    seconds: u64,
    cancel: impl std::future::Future<Output = ()>,
) -> Result<Value, String> {
    use russh::ChannelMsg;
    use tokio::time::{timeout, Duration};
    let mut channel = timeout(Duration::from_secs(10), s.channel_open_session())
        .await
        .map_err(|_| "timeout")?
        .map_err(|e| e.to_string())?;
    let response = tokio::select! {
        biased;
        _ = cancel => Err("已请求关闭执行通道，请核实远端结果".into()),
        response = timeout(Duration::from_secs(seconds), async {
        channel
            .exec(true, cmd.into_bytes())
            .await
            .map_err(|e| e.to_string())?;
        channel.eof().await.map_err(|e| e.to_string())?;
        let (mut stdout, mut stderr, mut code) = (0u64, 0u64, None);
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => stdout += data.len() as u64,
                ChannelMsg::ExtendedData { data, .. } => stderr += data.len() as u64,
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        code.ok_or("closed")?;
        Ok::<_, String>(json!({"exitStatus":code,"stdoutBytes":stdout,"stderrBytes":stderr}))
    }) => response.map_err(|_| String::from("timeout")).and_then(|v| v),
    };
    let _ = timeout(Duration::from_secs(1), channel.close()).await;
    response
}

#[test]
fn scripts_normalize_line_endings_and_require_interactive_keys_in_terminal() {
    assert_eq!(non_interactive("date\r\npwd\r").unwrap(), "date\npwd\n");
    assert!(non_interactive("date\n ^C\r\n").is_err());
}

#[test]
fn read_summary_does_not_expose_secrets() {
    for bad in [
        "", "/", "//", "/a/..", "/a/../b", " ./x", "relative", "/./", "/dir//x",
    ] {
        assert!(crate::sftp_files::managed_delete_path(bad).is_err());
    }
    assert!(crate::sftp_files::managed_delete_path("/tmp/example.txt").is_ok());
    assert!(fragment("API_TOKEN=private", &json!({})).is_err());
    assert_eq!(
        fragment("测试文本", &json!({"offset":1,"length":2})).unwrap()["content"],
        "试文"
    );
    let data = json!({"crontabs":[{"user":"u","content":"secret","entries":[{"command":"secret","schedule":"@hourly"}]}]});
    assert!(!cron_summary(&data).to_string().contains("secret"));
}
