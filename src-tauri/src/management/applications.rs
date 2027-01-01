use super::*;
use crate::app_store as store;
use catalog::project;
use tauri::AppHandle;

pub(super) async fn catalog_read(app: Option<&AppHandle>, refresh: bool) -> Result<Value, String> {
    let v = value(store::app_store_catalog(app.ok_or("桌面不可用")?.clone(), refresh).await?)?;
    Ok(json!({"revision":v["revision"],"apps":v["apps"],"warning":v["warning"]}))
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
fn rows(v: &Value, fields: &str) -> Value {
    if v.is_array() {
        project(v, fields)
    } else {
        json!([])
    }
}
fn compose_status(v: &Value) -> Value {
    let mut row = project(
        v,
        "dir volume installed retained instance containerPort network tag updateTag state",
    );
    row["blocked"] = json!(!string(v, "blocked").is_empty());
    row["engine"] = project(&v["engine"], "state version compose platform arch action");
    row["binding"] = project(&v["binding"], "mode ip port");
    if !v["pendingUpgrade"].is_null() {
        row["pendingUpgrade"] = project(&v["pendingUpgrade"], "from to running");
    }
    if !v["rollback"].is_null() {
        row["rollback"] = json!({"binding":project(&v["rollback"]["binding"],"mode ip port"),"attempt":project(&v["rollback"]["attempt"],"mode ip port"),"running":v["rollback"]["running"].as_bool()});
    }
    if let Some(db) = v.get("database") {
        let mut d = project(db, "username connections");
        d["databases"] = rows(&db["databases"], "name login enabled");
        d["backups"] = rows(&db["backups"], "file size modified automatic name");
        d["schedule"] = project(&db["schedule"], "hour keep");
        d["hasWarning"] = json!(!string(db, "warning").is_empty());
        if let Some(config) = db["config"].as_str() {
            d["configRevision"] = json!(digest(&json!(config)));
        }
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
        if matches!(a.name, "compose.upgrade" | "compose.recoverUpgrade") {
            preview_upgrade(a, args, &current, p)?;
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
fn has_outbound_firewall(outbound: &Value) -> bool {
    if !matches!(outbound["protocol"].as_str(), Some("freedom" | "direct")) {
        return false;
    }
    let settings = &outbound["settings"];
    // The snapshot has no binary version. Report presence, not effective policy.
    ["firewall", "finalRules"].iter().any(|&field| {
        settings[field]
            .as_array()
            .is_some_and(|rules| !rules.is_empty())
    })
}
fn describe_config(v: &Value) -> Value {
    let mut info = project(v, "revision state");
    if let Ok(doc) = serde_json::from_str::<Value>(&string(v, "text")) {
        info["settings"] = project(&doc, "bindPort serverAddr serverPort");
        for k in ["inbounds", "outbounds", "proxies"] {
            info[k] = rows(
                &doc[k],
                "name tag type protocol port listen localIP localPort remotePort",
            );
        }
        if let Some(outbounds) = doc["outbounds"].as_array() {
            for (index, outbound) in outbounds.iter().enumerate() {
                if has_outbound_firewall(outbound) {
                    info["outbounds"][index]["hasFirewall"] = json!(true);
                    info["warning"] = json!("直连出站含手写或手动放行规则。若 HTTPS 正常但 SSH 不通，请核对目标 IP（含节点自身）、SSH 端口、Xray 版本及 firewall 或 finalRules 的规则顺序。");
                }
            }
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
fn preview_upgrade(a: Action, args: &Value, current: &Value, p: &mut Value) -> Result<(), String> {
    compose_request(a, args, None)?;
    if a.name == "compose.upgrade" {
        if current["tag"] != args["fromTag"]
            || current["binding"] != args["previous"]
            || args["running"] != (current["state"] == "healthy")
            || string(current, "updateTag").is_empty()
            || !matches!(current["state"].as_str(), Some("healthy" | "stopped"))
        {
            return Err("暂无可用更新或应用状态已变化，请重新查询 compose.status".into());
        }
        p["targetVersion"] = current["updateTag"].clone();
    } else {
        if current["pendingUpgrade"] != args["pendingUpgrade"] {
            return Err("待恢复的版本已变化，请重新查询 compose.status".into());
        }
        p["targetVersion"] = current["pendingUpgrade"]["from"].clone();
    }
    p["warning"] = json!(
        "将重建容器，运行中的服务会短暂中断。保留原数据卷，回滚镜像不会撤销数据变更，请先备份。"
    );
    Ok(())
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
            "pendingUpgrade",
            "tag",
            "updateTag",
        ] {
            if now[k] != old[k] {
                return Err("实例已变化".into());
            }
        }
        if matches!(a.name, "compose.upgrade" | "compose.recoverUpgrade")
            && now["state"] != old["state"]
        {
            return Err("应用状态已变化，请重新确认".into());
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
    if a.name == "compose.status" || a.name == "database.overview" {
        return Ok(compose_status(&v));
    }
    // Mutations return the helper's pre-operation snapshot. Never report that
    // as the new state or publish a revision for an absent configuration.
    if module(a.name) == "database" {
        return Ok(json!({"completed":true,"instance":args["instance"],
            "database":project(&v["database"], "username")}));
    }
    let current = call(store::compose::Request::Status)
        .await
        .map_err(|_| "Compose 操作已提交，状态待核实")?;
    confirmed_status(&current)
}

fn confirmed_status(current: &Value) -> Result<Value, String> {
    let state = compose_status(current);
    // The helper cannot inspect deployments without a local Docker engine.
    // Its fallback "missing" value is not evidence that the app was removed.
    if state["blocked"] == true
        || state["engine"]["state"] != "running"
        || string(&state["engine"], "compose").is_empty()
    {
        return Err("Compose 操作已提交，状态待核实".into());
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_missing_snapshot_without_engine_access_cannot_confirm_a_change() {
        let mut state = json!({"state":"missing","engine":{"state":"stopped","compose":"2"}});
        assert!(confirmed_status(&state).unwrap_err().contains("待核实"));
        state["engine"]["state"] = json!("running");
        assert!(confirmed_status(&state).is_ok());
        state["blocked"] = json!("permission denied");
        assert!(confirmed_status(&state).is_err());
        state["blocked"] = json!("");
        state["engine"]["compose"] = json!("");
        assert!(confirmed_status(&state).is_err());
    }

    #[test]
    fn empty_database_lists_are_arrays_and_only_real_configs_have_revisions() {
        let snapshot = compose_status(&json!({"database":{"warning":"private"}}));
        let db = &snapshot["database"];
        assert_eq!(db["backups"], json!([]));
        assert_eq!(db["databases"], json!([]));
        assert_eq!(db["hasWarning"], true);
        assert!(db.get("configRevision").is_none());
        assert!(!db.to_string().contains("private"));
        let info = describe_config(&json!({"text":"{}"}));
        assert_eq!(info["proxies"], json!([]));
    }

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
    fn store_config_flags_only_explicit_direct_firewalls_without_revealing_rules() {
        let doc = json!({"outbounds":[
            {"protocol":"freedom","tag":"a","settings":{"firewall":[{"ip":"192.0.2.1"}],"password":"secret"}},
            {"protocol":"direct","settings":{"finalRules":[{"action":"reject"}]}},
            {"protocol":"freedom","settings":{"firewall":null,"finalRules":[{"action":"reject"}]}},
            {"protocol":"direct","settings":{"firewall":[],"finalRules":[{"action":"reject"}]}},
            {"protocol":"freedom","settings":{"firewall":false,"finalRules":[{"action":"reject"}]}},
            {"protocol":"vless","settings":{"firewall":[{"action":"reject"}],"id":"secret"}},
            {"protocol":"freedom"}
        ]});
        let info = describe_config(&json!({"text":doc.to_string()}));
        assert_eq!(
            info["outbounds"],
            json!([
                {"protocol":"freedom","tag":"a","hasFirewall":true},
                {"protocol":"direct","hasFirewall":true},
                {"protocol":"freedom","hasFirewall":true},
                {"protocol":"direct","hasFirewall":true},
                {"protocol":"freedom","hasFirewall":true},
                {"protocol":"vless"},
                {"protocol":"freedom"}
            ])
        );
        let warning = info["warning"].as_str().unwrap();
        for key in ["目标 IP", "SSH 端口", "规则顺序"] {
            assert!(warning.contains(key));
        }
        for value in ["192.0.2.1", "secret", "reject"] {
            assert!(!info.to_string().contains(value));
        }
    }

    #[test]
    fn store_patch_preserves_outbounds_unless_explicitly_replaced() {
        let mut doc = json!({"outbounds":[{"protocol":"freedom","settings":{"firewall":[{"action":"reject"}]}}]});
        let original = doc["outbounds"].clone();
        merge(&mut doc, &json!({"log":{"loglevel":"warning"}}));
        assert_eq!(doc["outbounds"], original);
        let replacement = json!({"outbounds":[{"protocol":"freedom"}]});
        merge(&mut doc, &replacement);
        assert_eq!(doc["outbounds"], replacement["outbounds"]);
        let info = describe_config(&json!({"text":doc.to_string()}));
        assert_eq!(info["outbounds"], replacement["outbounds"]);
        assert!(info.get("warning").is_none());
    }
    #[test]
    fn upgrade_preview_binds_current_state_and_only_accepts_catalog_targets() {
        let current = compose_status(&json!({"tag":"v0.2.22","updateTag":"v0.2.33",
            "binding":{"mode":"none"},"state":"healthy","instance":"i"}));
        let mut p = json!({});
        let a = catalog::get("compose.upgrade").unwrap();
        let args = json!({"instance":"i","revision":7,"id":"compose-star-ssh-sync",
            "previous":{"mode":"none"},"running":true,"fromTag":"v0.2.22"});
        a.validate(&args).unwrap();
        preview_upgrade(a, &args, &current, &mut p).unwrap();
        assert_eq!(p["targetVersion"], "v0.2.33");
        for (k, v) in [
            ("previous", json!({"mode":"all","port":14403})),
            ("running", json!(false)),
            ("fromTag", json!("v0.2.21")),
            ("digest", json!("untrusted")),
            ("image", json!("untrusted")),
        ] {
            let mut stale = args.clone();
            stale[k] = v;
            assert!(preview_upgrade(a, &stale, &current, &mut p).is_err());
        }
        let a = catalog::get("compose.recoverUpgrade").unwrap();
        let status = compose_status(
            &json!({"pendingUpgrade":{"from":"v0.2.22","to":"v0.2.33","running":true,"secret":"redact"}}),
        );
        assert!(status["pendingUpgrade"].get("secret").is_none());
        let mut args = json!({"instance":"i","revision":7,"id":"compose-star-ssh-sync","pendingUpgrade":status["pendingUpgrade"]});
        a.validate(&args).unwrap();
        preview_upgrade(a, &args, &status, &mut p).unwrap();
        assert_eq!(p["targetVersion"], "v0.2.22");
        args["pendingUpgrade"]["running"] = json!(false);
        assert!(preview_upgrade(a, &args, &status, &mut p).is_err());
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
