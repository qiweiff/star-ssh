use super::*;
use crate::app_store as store;
use catalog::project;
use tauri::AppHandle;

pub(super) async fn catalog_read(app: Option<&AppHandle>) -> Result<Value, String> {
    let v = value(store::app_store_catalog(app.ok_or("桌面不可用")?.clone(), false).await?)?;
    Ok(json!({"revision":v["revision"],"apps":v["apps"]}))
}
fn service_status(v: &Value) -> Value {
    let mut row = project(v, "arch dir version state external");
    if let Some(services) = v["services"].as_object() {
        row["services"] = Value::Object(
            services
                .iter()
                .map(|(k, s)| (k.clone(), project(s, "state configured boot")))
                .collect(),
        )
    }
    row
}
fn compose_status(v: &Value) -> Value {
    let mut row = project(
        v,
        "dir volume installed retained instance containerPort network tag state",
    );
    row["blocked"] = json!(!string(v, "blocked").is_empty());
    row["engine"] = project(&v["engine"], "state version compose platform arch action");
    row["binding"] = project(&v["binding"], "mode ip port");
    if !v["rollback"].is_null() {
        row["rollback"] = json!({"binding":project(&v["rollback"]["binding"],"mode ip port"),"attempt":project(&v["rollback"]["attempt"],"mode ip port"),"running":v["rollback"]["running"].as_bool()});
    }
    if let Some(db) = v.get("database") {
        let mut d = project(db, "username connections");
        d["databases"] = project(&db["databases"], "name login enabled");
        d["backups"] = project(&db["backups"], "file size modified automatic name");
        d["schedule"] = project(&db["schedule"], "hour keep");
        d["configRevision"] = json!(digest(&json!(string(db, "config"))));
        row["database"] = d;
    }
    row
}
pub(super) async fn preview(
    t: &Target,
    a: Action,
    args: &Value,
    p: &mut Value,
) -> Result<(), String> {
    let id = &args["id"];
    if module(a.name) == "store" {
        let status = lookup(t, "store.status", &json!({"id":id})).await?;
        p["current"] = status;
        if a.name == "store.uninstall" {
            p["confirmation"] = id.clone()
        }
        if a.name == "store.install" {
            let catalog = lookup(t, "store.catalog", &json!({})).await?;
            if catalog["revision"] != args["revision"] {
                return Err("目录版本已变化".into());
            }
        }
    } else {
        let current = lookup(
            t,
            "compose.status",
            &json!({"id":id,"revision":args["revision"]}),
        )
        .await?;
        if a.name == "compose.install" {
            if current["installed"] == true {
                return Err("已存在应用，请勿覆盖安装".into());
            }
            if current["engine"]["state"] != "running" && current["engine"]["state"] != "ready" {
                return Err("请先安装 Docker 和 Compose".into());
            }
        } else if current["instance"] != args["instance"] {
            return Err("应用实例变化".into());
        }
        if matches!(a.name, "compose.deleteVolume" | "compose.clearVolumeRecord") {
            if current["retained"] != true
                || current["installed"] == true
                || string(&current, "volume").is_empty()
            {
                return Err("数据卷仍在使用".into());
            }
            p["confirmation"] = current["volume"].clone()
        }
        if let Some(binding) = args.get("binding") {
            p["binding"] = binding.clone();
            if matches!(binding["mode"].as_str(), Some("all" | "ip")) {
                p["warning"] = json!("请确认端口对外暴露范围")
            }
        }
        if matches!(
            a.name,
            "database.drop" | "database.restore" | "database.removeBackup"
        ) {
            p["confirmation"] = if string(args, "name").is_empty() {
                args["file"].clone()
            } else {
                args["name"].clone()
            }
        }
        p["current"] = current;
    }
    Ok(())
}
fn merge(dest: &mut Value, patch: &Value) {
    if let Some(map) = patch.as_object() {
        if !dest.is_object() {
            *dest = json!({})
        }
        for (key, v) in map {
            if v.is_null() {
                dest.as_object_mut().unwrap().remove(key);
            } else {
                merge(&mut dest[key], v)
            }
        }
    } else {
        *dest = patch.clone()
    }
}
fn describe_config(v: &Value) -> Value {
    let mut info = project(v, "revision state");
    if let Ok(doc) = serde_json::from_str::<Value>(&string(v, "text")) {
        info["settings"] = project(&doc, "bindPort serverAddr serverPort");
        for k in ["inbounds", "outbounds", "proxies"] {
            info[k] = project(
                &doc[k],
                "name tag type protocol port listen localIP localPort remotePort",
            );
        }
    }
    info
}
async fn native(
    t: &Target,
    a: Action,
    args: &Value,
    app: AppHandle,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let id = string(args, "id");
    let c = t.connection.clone();
    let service = args["service"].as_str().map(str::to_owned);
    let op = verb(a.name);
    if op == "install" {
        let mut r = args.clone();
        r["app"] = json!("catalog");
        store::install::app_store_install(app.clone(), c.clone(), parse(r)?, progress(t, job))
            .await?;
    } else {
        let call = |action| {
            store::app_store_action(app.clone(), id.clone(), c.clone(), action, service.clone())
        };
        let mut r = json!({"type":op});
        if op == "config" {
            return Ok(describe_config(&call(store::Action::Read).await?));
        }
        if op == "patch" {
            let previous = call(store::Action::Read).await?;
            if args["expected"] != previous["revision"] {
                return Err("配置版本变化".into());
            }
            let mut doc = serde_json::from_str::<Value>(&string(&previous, "text"))
                .map_err(|_| "配置参数格式错误")?;
            merge(&mut doc, &args["patch"]);
            let text = serde_json::to_string_pretty(&doc).map_err(|_| "无效参数")?;
            call(store::Action::Validate {
                text: text.clone(),
                expected: string(args, "expected"),
            })
            .await?;
            t.verify(a)?;
            r = json!({"type":"apply","text":text,"expected":args["expected"]});
        } else if matches!(op, "apply" | "validate") {
            r["text"] = args["text"].clone();
            r["expected"] = args["expected"].clone()
        }
        let v = call(parse(r)?).await?;
        if op == "logs" {
            return Ok(log_summary(v));
        }
        if op == "status" {
            return Ok(service_status(&v));
        }
        if op == "validate" {
            return Ok(json!({"valid":true}));
        }
    }
    let v = store::app_store_action(app, id, c, store::Action::Status, None)
        .await
        .map_err(|_| "回读 timeout")?;
    Ok(service_status(&v))
}
fn compose_request(
    a: Action,
    args: &Value,
    confirm: Option<&str>,
) -> Result<store::compose::Request, String> {
    let mut r = args.clone();
    let object = r.as_object_mut().ok_or("无效参数")?;
    object.remove("id");
    object.remove("revision");
    let op = verb(a.name);
    if module(a.name) == "database" {
        let instance = object.remove("instance").ok_or("缺少实例参数")?;
        r["kind"] = json!(op);
        r = json!({"type":"database","instance":instance,"operation":r})
    } else {
        r["type"] = json!(op);
        if matches!(op, "deleteVolume" | "clearVolumeRecord") {
            r["confirm"] = json!(confirm.ok_or("缺少确认")?)
        }
    }
    parse(r)
}
pub(super) async fn execute(
    t: &Target,
    a: Action,
    args: &Value,
    app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let app = app.ok_or("桌面不可用")?;
    if module(a.name) == "store" {
        return native(t, a, args, app, job).await;
    }
    let id = string(args, "id");
    let revision = args["revision"].as_u64().ok_or("目录版本错误")?;
    let call = |req| {
        store::compose::app_store_compose(
            app.clone(),
            t.connection.clone(),
            id.clone(),
            revision,
            req,
            progress(t, job),
        )
    };
    if let Some(entry) = job {
        let now = compose_status(&call(store::compose::Request::Status).await?);
        let old = &entry.preview()["current"];
        for k in [
            "instance",
            "volume",
            "installed",
            "retained",
            "binding",
            "rollback",
            "tag",
        ] {
            if now[k] != old[k] {
                return Err("实例已变化".into());
            }
        }
        t.verify(a)?;
    }
    let mut input = args.clone();
    if a.name == "database.configure" {
        let previous = call(store::compose::Request::Database {
            instance: string(args, "instance"),
            operation: store::compose::DatabaseOperation::Overview {},
        })
        .await?;
        let old = string(&previous["database"], "config");
        if digest(&json!(old)) != args["expected"] {
            return Err("配置版本发生变化".into());
        }
        input["expected"] = json!(old);
        t.verify(a)?;
    }
    let v = call(compose_request(
        a,
        &input,
        job.and_then(Entry::confirmation),
    )?)
    .await?;
    if a.name == "compose.logs" {
        return Ok(log_summary(v));
    }
    Ok(compose_status(&v))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn secrets_never_in_store_snapshot() {
        let raw = json!({"database":{"username":"alice","password":"secret","config":{"text":"secret"}},"logs":"secret"});
        assert!(!compose_status(&raw).to_string().contains("secret"));
        let mut config = json!({"auth":{"token":"secret"},"bindPort":7000});
        merge(&mut config, &json!({"bindPort":7001}));
        assert_eq!(config["auth"]["token"], "secret");
        assert!(!describe_config(&json!({"text":config.to_string()}))
            .to_string()
            .contains("secret"));
    }
    #[test]
    fn delete_needs_a_desktop_confirmation() {
        let a = catalog::get("compose.deleteVolume").unwrap();
        let args = json!({"id":"compose-redis","revision":6,"instance":"r"});
        assert!(compose_request(a, &args, None).is_err());
        assert!(compose_request(a, &args, Some("starssh-compose-redis_data")).is_ok());
        assert!(a
            .validate(
                &json!({"id":"compose-redis","revision":6,"instance":"r","confirm":"override"})
            )
            .is_err());
    }
}
