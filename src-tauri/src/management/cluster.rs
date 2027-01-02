use super::*;
use crate::clusters::cluster_action;
use catalog::project;

// Only project published membership. Never serialize envelopes, account files,
// deployment payloads, signing material, event text or remote errors.
fn published(list: &Value) -> Value {
    let mut items = Vec::new();
    for v in list["items"].as_array().into_iter().flatten() {
        let mut row = project(v, "local pending");
        let c = &v["config"];
        let mut config = project(c, "id name revision primary issueDomains");
        config["nodes"] = project(&c["nodes"], "id name host port publicKey hostKey");
        config["users"] = project(&c["users"], "name publicKey role");
        config["certificates"] = project(
            &c["certificates"],
            "id name targets hosts digest expires autoRenew renewDays renewable",
        );
        row["config"] = config;
        row["receipts"] = json!({});
        if let Some(receipts) = v["receipts"].as_object() {
            for (id, r) in receipts {
                let mut receipt = project(r, "revision at");
                receipt["failed"] = json!(!string(r, "error").is_empty());
                if let Some(entries) = r["applied"].as_object() {
                    receipt["applied"] = Value::Object(
                        entries
                            .iter()
                            .filter(|(_, v)| v.is_string())
                            .map(|(k, v)| (k.clone(), v.clone()))
                            .collect(),
                    )
                }
                row["receipts"][id] = receipt;
            }
        }
        items.push(row);
    }
    json!({"actor":list["actor"].as_str(),"items":items,"unreadable":list["unreadable"].as_u64()})
}
fn peer(t: &Target, a: Action, args: &Value) -> Result<Target, String> {
    let id = ai_ssh::ssh_target_id(string(args, "memberId"), args["memberServerId"].as_str())?;
    let m = resolve(&t.root, &id, a)?;
    if m.dir != t.dir
        || m.connection.username != "root"
        || m.connection.host == t.connection.host && m.connection.port == t.connection.port
    {
        return Err("成员必须是另一台已授权服务器的 root 连接".into());
    }
    Ok(m)
}
fn config<'a>(list: &'a Value, args: &Value) -> Result<&'a Value, String> {
    let c = list["items"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|v| &v["config"])
        .find(|c| c["id"] == args["id"])
        .ok_or("集群不存在")?;
    if c["revision"] != args["revision"] {
        return Err("集群版本变化".into());
    }
    Ok(c)
}
fn check_primary(list: &Value, c: &Value) -> Result<(), String> {
    if !list["items"].as_array().into_iter().flatten().any(|v| {
        v["config"]["id"] == c["id"]
            && v["pending"] == false
            && v["local"] == c["primary"]
            && c["primary"].is_string()
    }) {
        return Err("配对必须由已就绪的主节点发起".into());
    }
    Ok(())
}
fn created_cluster<'a>(after: &'a Value, node: &Value) -> Result<&'a Value, String> {
    after["items"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|v| v["local"] == *node && node.is_string())
        .map(|v| &v["config"]["id"])
        .ok_or_else(|| "回读 timeout".into())
}
pub(super) async fn preview(
    t: &Target,
    a: Action,
    args: &Value,
    p: &mut Value,
) -> Result<(), String> {
    let list = lookup(t, "cluster.list", &json!({})).await?;
    p["actor"] = list["actor"].clone();
    if a.name != "cluster.create" {
        let c = config(&list, args)?;
        if a.name == "cluster.add" {
            check_primary(&list, c)?
        }
        p["cluster"] = project(c, "id name revision primary");
        p["nodes"] = project(&c["nodes"], "id name host port");
        if a.name == "cluster.disconnect" {
            p["confirmation"] = c["name"].clone()
        }
        if matches!(
            a.name,
            "cluster.share" | "cluster.issue" | "cluster.renew" | "cluster.sync"
        ) {
            p["existingShares"] = project(&c["certificates"], "name targets");
            p["targets"] = args["targets"].clone();
            p["warning"] = json!("证书分发包含对应私钥，请核实主节点、成员和分发范围。");
        }
    }
    if a.name == "cluster.add" {
        let m = peer(t, a, args)?;
        let member = lookup(&m, "cluster.list", &json!({})).await?;
        if member["actor"] != list["actor"] {
            return Err("成员身份变化".into());
        }
        let m = peer(t, a, args)?;
        p["member"] = json!(m.display);
        p["memberStamp"] = json!(m.stamp);
        p["memberAutoApprove"] = json!(m.auto_approve);
    }
    Ok(())
}
fn change(op: &str, args: &Value) -> Value {
    let mut r = args.clone();
    r["action"] = json!(op);
    match op {
        "create" => {
            r = json!({"action":"create","name":args["name"],"user":{"name":args["username"]},"node":{"name":args["nodeName"],"host":args["host"],"port":args["port"]}})
        }
        "user" | "revoke" => {
            r = json!({"action":op,"id":args["id"],"revision":args["revision"],"user":project(args,"name publicKey role")})
        }
        _ => {}
    }
    r
}
pub(super) async fn execute(
    t: &Target,
    a: Action,
    args: &Value,
    app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let app = app.ok_or("桌面不可用")?;
    let list = || {
        cluster_action(
            app.clone(),
            t.connection.clone(),
            json!({"action":"list"}),
            None,
        )
    };
    let before = published(&list().await?);
    if a.name == "cluster.list" {
        return Ok(before);
    }
    let actor = string(&before, "actor");
    if a.name != "cluster.create" {
        config(&before, args)?;
    }
    if let Some(e) = job {
        if e.preview()["actor"] != actor {
            return Err("配置身份已变化".into());
        }
    }
    let mut r = change(verb(a.name), args);
    if a.name == "cluster.add" {
        let entry = job.ok_or("需要本机审批")?;
        let m = peer(t, a, args)?;
        if entry.preview()["memberStamp"] != m.stamp {
            return Err("成员授权变化".into());
        }
        let c = config(&before, args)?;
        check_primary(&before, c)?;
        let leader = c["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|n| n["id"] == c["primary"])
            .ok_or("主节点不存在")?;
        let user = c["users"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|u| u["publicKey"] == actor && u["role"] == "admin")
            .ok_or("需要管理员权限")?;
        let key = SshConnectionParams::from(&m.connection).cache_key();
        let managed = crate::ssh_service::managed_link(
            &m.root,
            m.selector.clone(),
            key.clone(),
            a.label.into(),
        )
        .await?;
        let session = managed.0.clone();
        execute::check_helper(&session).await?;
        let prepare = json!({"action":"prepare","id":c["id"],"revision":c["revision"],"name":c["name"],"user":{"name":user["name"]},
            "node":{"name":args["nodeName"],"host":args["host"],"port":args["port"]},"leader":leader});
        t.verify(a)?;
        m.verify(a)?;
        entry.progress(&t.dir, "正在成员服务器准备配对");
        let member = SESSION
            .scope(
                Scoped {
                    key,
                    session,
                    action: a,
                },
                cluster_action(
                    app.clone(),
                    m.connection.clone(),
                    prepare,
                    Some(actor.clone()),
                ),
            )
            .await?;
        entry.progress(&t.dir, "成员已准备，正在主节点确认");
        m.verify(a).map_err(|_| "配对待核实")?;
        r = json!({"action":"add","id":c["id"],"revision":c["revision"],"node":project(&member,"name host port id publicKey hostKey")});
    }
    t.verify(a)?;
    let result = cluster_action(app.clone(), t.connection.clone(), r, Some(actor))
        .await
        .map_err(|err| {
            if a.name == "cluster.add" {
                "配对待核实".into()
            } else {
                err
            }
        })?;
    if a.name == "cluster.catalog" {
        return Ok(
            json!({"dns":project(&result["dns"],"id name"),"certificates":project(&result["certificates"],"id name")}),
        );
    }
    let after = published(&list().await.map_err(|_| "回读 timeout")?);
    let id = if a.name == "cluster.create" {
        created_cluster(&after, &result["id"])?
    } else {
        &args["id"]
    };
    let view = after["items"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|v| v["config"]["id"] == *id);
    Ok(
        json!({"id":id,"revision":view.map(|v|&v["config"]["revision"]),"receipts":view.map(|v|&v["receipts"])}),
    )
}
#[test]
fn cluster_view_excludes_event_text_and_secret_fields() {
    let v = published(
        &json!({"actor":"alice","items":[{"local":"a","events":[{"message":"secret"}],"config":{"id":"cluster","revision":2,"privateKey":"secret","nodes":[{"id":"a","publicKey":"public","privateKey":"secret"}]},"receipts":{"b":{"error":"secret"}}}]}),
    );
    assert_eq!(created_cluster(&v, &json!("a")).unwrap(), "cluster");
    assert!(check_primary(&v, &v["items"][0]["config"]).is_err());
    assert!(!v.to_string().contains("secret"));
    assert_eq!(v["items"][0]["receipts"]["b"]["failed"], true);
    assert!(config(&v, &json!({"id":"cluster","revision":1})).is_err());
}
