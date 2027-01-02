use super::*;
use catalog::project;
use serde::de::DeserializeOwned;

// Authenticated desktop bridge for reads that depend on the signed catalog,
// local cluster identity or shared port forwarding state. Never route writes here.
#[derive(Serialize, Deserialize)]
pub(crate) struct Lookup {
    selector: String,
    binding: String,
    action: String,
    args: Value,
}
pub(super) fn via_desktop(name: &str) -> bool {
    name == "nginx.versions"
        || matches!(
            module(name),
            "store" | "compose" | "database" | "forward" | "cluster"
        )
}
pub(super) async fn lookup(t: &Target, name: &str, args: &Value) -> Result<Value, String> {
    let request = Lookup {
        selector: t.selector.clone(),
        binding: t.binding.clone(),
        action: name.into(),
        args: args.clone(),
    };
    crate::keyboard_interactive::management_lookup(&t.root, request).await
}
pub(crate) async fn desktop_lookup(app: AppHandle, request: Lookup) -> Result<Value, String> {
    let action = catalog::get(&request.action)?;
    if !action.read() || !via_desktop(action.name) {
        return Err("禁止使用桌面查询执行此操作".into());
    }
    action.validate(&request.args)?;
    let t = resolve(&ensure_data_dir(&app)?, &request.selector, action)?;
    if t.binding != request.binding {
        return Err("授权变化".into());
    }
    run(&t, action, &request.args, None, Some(app), None)
        .await
        .map_err(|e| execute::safe_error(&e))
}
pub(super) fn local_fields(job: Option<&Entry>) -> Value {
    job.map(|e| e.local.clone()).unwrap_or(Value::Null)
}
pub(super) fn private_fields(name: &str) -> &'static str {
    match name {
        "cert.origin" | "cert.token.verify" => "cloudflareToken",
        "cert.issue" | "cert.autoRenew" => "cloudflareToken?",
        "ssh.verifyKey" | "ssh.revokeKey" | "ssh.passwordPolicy" | "ssh.enableKey"
        | "key.generate" => "passphrase?",
        "connection.create" => "password? privateKeyPath? passphrase?",
        "connection.import" | "connection.export" | "key.export" | "file.upload"
        | "file.download" => "localPath",
        "cert.account.save" => {
            "email? directoryUrl? zone? region? accessId? secret? eabKid? eabHmac?"
        }
        "ca.import" => "certPath keyPath",
        "ca.export" => "targetPath",
        _ => "",
    }
}
pub(super) fn module(name: &str) -> &str {
    name.split('.').next().unwrap_or_default()
}
pub(super) fn verb(name: &str) -> &str {
    name.rsplit('.').next().unwrap_or_default()
}
pub(super) fn string(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or_default().to_string()
}
pub(super) fn parse<T: DeserializeOwned>(v: Value) -> Result<T, String> {
    serde_json::from_value(v).map_err(|_| "参数格式错误，请检查操作定义".into())
}
pub(super) fn request<T: DeserializeOwned>(t: &Target, args: &Value) -> Result<T, String> {
    let mut v = args.clone();
    v["connection"] = value(&t.connection)?;
    parse(v)
}
pub(super) fn value<T: Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|_| "结果格式错误".into())
}
pub(super) fn approved(job: Option<&Entry>, name: &str) -> Result<(), String> {
    if name.trim().is_empty() || job.and_then(Entry::confirmation) != Some(name) {
        return Err("确认目标变化".into());
    }
    Ok(())
}
pub(super) fn progress<T: Serialize + Send + 'static>(
    t: &Target,
    job: Option<&Entry>,
) -> tauri::ipc::Channel<T> {
    let dir = t.dir.clone();
    let job = job.cloned();
    let last = std::sync::Mutex::new(None);
    tauri::ipc::Channel::new(move |event| {
        if let (Some(job), tauri::ipc::InvokeResponseBody::Json(data)) = (&job, event) {
            if let Ok(v) = serde_json::from_str::<Value>(&data) {
                let percent = v["percent"].as_u64().filter(|n| *n <= 100);
                let stage = match v["stage"].as_str() {
                    Some("downloading") => "下载中",
                    Some("uploading") => "上传中",
                    Some("verifying") => "校验中",
                    Some("installing") => "安装中",
                    _ => "处理中",
                };
                let current = format!(
                    "{} {}",
                    stage,
                    percent.map(|p| format!("{p}%")).unwrap_or_default()
                );
                if let Ok(mut previous) = last.lock() {
                    if previous.as_ref() != Some(&current) {
                        job.progress(&dir, &current);
                        *previous = Some(current);
                    }
                }
            }
        }
        Ok(())
    })
}
pub(super) fn log_summary(v: Value) -> Value {
    let s = v
        .as_str()
        .or_else(|| {
            ["logs", "text", "stdout", "output", "log"]
                .iter()
                .find_map(|k| v[*k].as_str())
        })
        .unwrap_or_default();
    let mut levels = [0u32; 3];
    for line in s.lines().rev().take(500) {
        let l = line.to_ascii_lowercase();
        if l.contains("error") || l.contains("fatal") || l.contains("panic") {
            levels[0] += 1
        } else if l.contains("warn") {
            levels[1] += 1
        } else {
            levels[2] += 1
        }
    }
    json!({"errors":levels[0],"warnings":levels[1],"other":levels[2],"limit":500,"raw":"原文仅在桌面查看"})
}
pub(super) fn guarded(v: &Value, scope: &str) -> Value {
    if let Some(rows) = v.as_array() {
        return Value::Array(rows.iter().map(|r| guarded(r, scope)).collect());
    }
    let mut safe = project(v, scope);
    for (key, fields) in [
        ("ports", "host container"),
        ("networks", "name ip gateway"),
        ("containers", "name ipv4Address"),
        ("mounts", "type destination mode"),
        ("services", "name container image status ports"),
    ] {
        if key == "ports"
            && v[key]
                .as_array()
                .is_some_and(|a| a.iter().all(Value::is_string))
        {
            safe[key] = v[key].clone();
        } else if v[key].is_array() {
            safe[key] = project(&v[key], fields)
        }
    }
    safe
}
