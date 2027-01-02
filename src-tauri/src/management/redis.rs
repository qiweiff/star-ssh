//! Explicit, loopback-only Redis workflow. Existing apps and rules are reused,
// never replaced. Each side effect has its own grant and an independent retry.
use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{timeout, Duration},
};

fn rule(args: &Value) -> Value {
    json!({"forwardType":"local","listenAddr":format!("127.0.0.1:{}",args["localPort"]),"targetAddr":format!("127.0.0.1:{}",args["remotePort"])})
}
fn request_for(args: &Value) -> Value {
    json!({"id":"compose-redis","revision":args["revision"]})
}
fn matching(list: &Value, rule: &Value) -> Result<Option<Value>, String> {
    for v in list.as_array().ok_or("转发规则格式变化")? {
        if v["forwardType"] == "local" && v["listenAddr"] == rule["listenAddr"] {
            if v["targetAddr"] != rule["targetAddr"]
                || v["enabled"] != true
                || v["inThisSession"] != true
            {
                return Err("转发规则已存在".into());
            }
            return Ok(Some(v.clone()));
        }
    }
    Ok(None)
}
fn needs_install(status: &Value, args: &Value) -> Result<bool, String> {
    if status["engine"]["state"] != "running" || string(&status["engine"], "compose").is_empty() {
        return Err("缺少 Docker 或 Compose".into());
    }
    if status["blocked"] == true || !status["rollback"].is_null() {
        return Err("Redis 状态异常".into());
    }
    if status["installed"] == true {
        if status["binding"]["mode"] != "local" || status["binding"]["port"] != args["remotePort"] {
            return Err("Redis 监听方式".into());
        }
        if status["state"] != "healthy" {
            return Err("Redis 状态异常".into());
        }
        return Ok(false);
    }
    if status["installed"] != false || status["state"] != "missing" || status["retained"] == true {
        return Err("Redis 状态异常".into());
    }
    Ok(true)
}
pub(super) async fn preview(t: &Target, args: &Value, report: &mut Value) -> Result<(), String> {
    let current = lookup(t, "compose.status", &request_for(args)).await?;
    let install = needs_install(&current, args)?;
    let redirect = rule(args);
    let list = lookup(t, "forward.list", &json!({})).await?;
    let found = matching(&list, &redirect)?;
    if install {
        t.verify(catalog::get("compose.install")?)?
    }
    if found.is_none() {
        t.verify(catalog::get("forward.create")?)?;
        // The desktop and IPC service are on the same machine. Recheck when creating.
        let _reservation = std::net::TcpListener::bind(string(&redirect, "listenAddr"))
            .map_err(|_| "本机端口占用")?;
    }
    let listing = lookup(t, "store.catalog", &json!({})).await?;
    if listing["revision"] != args["revision"] {
        return Err("目录版本变化".into());
    }
    let template = listing["apps"]
        .as_array()
        .and_then(|a| a.iter().find(|v| v["id"] == "compose-redis"))
        .ok_or("模板不存在")?;
    report["current"] = current;
    report["template"] = catalog::project(&template["compose"], "image tag digest port");
    report["rule"] = redirect;
    report["existingRule"] = json!(found);
    report["install"] = json!(install);
    report["steps"] = json!([
        if install {
            "安装 Redis，仅监听服务器回环地址"
        } else {
            "复用健康的 Redis"
        },
        if found.is_some() {
            "复用已启用的转发"
        } else {
            "创建本机回环转发"
        },
        "通过隧道发送 Redis PING，不读取密码。若检查失败将保留实例、数据卷和已创建的规则"
    ]);
    Ok(())
}

async fn ping(addr: &str) -> Result<(), String> {
    timeout(Duration::from_secs(5), async {
        let mut stream = TcpStream::connect(addr).await.map_err(|_| "连接失败")?;
        stream
            .write_all(b"*1\r\n$4\r\nPING\r\n")
            .await
            .map_err(|_| "发送失败")?;
        let mut response = [0; 7];
        stream
            .read_exact(&mut response)
            .await
            .map_err(|_| "响应失败")?;
        if &response == b"+PONG\r\n" || &response == b"-NOAUTH" {
            Ok(())
        } else {
            Err("Redis 响应异常".into())
        }
    })
    .await
    .map_err(|_| "timeout")?
}
pub(super) async fn execute(
    t: &Target,
    a: Action,
    args: &Value,
    app: AppHandle,
    job: &Entry,
) -> Result<Value, String> {
    let p = job.preview();
    let redirect = rule(args);
    let list = catalog::get("forward.list")?;
    let current = operations::forward(t, list, &json!({}), Some(&app), None).await?;
    if json!(matching(&current, &redirect)?) != p["existingRule"] {
        return Err("转发规则变化".into());
    }
    let status = catalog::get("compose.status")?;
    let input = request_for(args);
    let read = || applications::execute(t, status, &input, Some(app.clone()), None);
    let mut snapshot = read().await?;
    if needs_install(&snapshot, args)? != (p["install"] == true)
        || snapshot["instance"] != p["current"]["instance"]
    {
        return Err("实例变化".into());
    }
    if p["install"] == true {
        let install = catalog::get("compose.install")?;
        t.verify(install)?;
        job.progress(&t.dir, "安装 Redis，等待容器健康检查");
        let mut data = input.clone();
        data["binding"] = json!({"mode":"local","port":args["remotePort"]});
        snapshot = applications::execute(t, install, &data, Some(app.clone()), Some(job))
            .await
            .map_err(|_| "Redis 安装待核实")?;
        if needs_install(&snapshot, args) != Ok(false) {
            return Err("Redis 安装待核实".into());
        }
    }
    let mut result = json!({"instance":snapshot["instance"],"installedNow":p["install"],"address":redirect["listenAddr"],"healthy":true,"verified":false});
    job.progress(&t.dir, "核对本机端口转发");
    let second = async {
        t.verify(a)?;
        let rows = if p["existingRule"].is_null() {
            operations::forward(
                t,
                catalog::get("forward.create")?,
                &redirect,
                Some(&app),
                None,
            )
            .await?
        } else {
            operations::forward(t, list, &json!({}), Some(&app), None).await?
        };
        let saved = matching(&rows, &redirect)?.ok_or("转发未启用")?;
        if !p["existingRule"].is_null() && saved != p["existingRule"] {
            return Err("转发规则变化".into());
        }
        result["ruleId"] = saved["id"].clone();
        t.verify(a)?;
        job.progress(&t.dir, "检查 Redis 连接");
        ping(&string(&redirect, "listenAddr")).await?;
        let after = operations::forward(t, list, &json!({}), Some(&app), None).await?;
        if matching(&after, &redirect)?.as_ref() != Some(&saved) {
            return Err("转发规则变化".into());
        }
        Ok::<_, String>(())
    }
    .await;
    if second.is_err() {
        result["partial"] = json!(true);
        result["next"]=json!("已保留健康的 Redis 实例。先用 forward.list 核实规则及监听端口，只处理转发或连通性问题。");
    } else {
        result["verified"] = json!(true)
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_reuse_a_matching_healthy_instance() {
        let args = json!({"localPort":16379,"remotePort":6379});
        let mut state = json!({"installed":false,"state":"missing","engine":{"state":"running","compose":"v2"}});
        assert!(needs_install(&state, &args).unwrap());
        state["retained"] = json!(true);
        assert!(needs_install(&state, &args).is_err());
        state["installed"] = json!(true);
        state["state"] = json!("healthy");
        state["binding"] = json!({"mode":"none"});
        assert!(needs_install(&state, &args).is_err());
        state["binding"] = json!({"mode":"local","port":6379});
        assert!(!needs_install(&state, &args).unwrap());
        let mut saved = rule(&args);
        assert!(matching(&json!([saved]), &rule(&args)).is_err());
        saved["enabled"] = json!(true);
        assert!(matching(&json!([saved]), &rule(&args)).is_err());
        saved["inThisSession"] = json!(true);
        assert!(matching(&json!([saved]), &rule(&args)).unwrap().is_some());
        saved["targetAddr"] = json!("127.0.0.1:6380");
        assert!(matching(&json!([saved]), &rule(&args)).is_err());
    }
    #[tokio::test]
    async fn probe_checks_protocol_without_sending_credentials() {
        for (response, ok) in [
            ("+PONG\r\n", true),
            ("-NOAUTH Authentication required.\r\n", true),
            ("unknown", false),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut client, _) = listener.accept().await.unwrap();
                let mut buf = [0; 14];
                client.read_exact(&mut buf).await.unwrap();
                assert_eq!(&buf, b"*1\r\n$4\r\nPING\r\n");
                client.write_all(response.as_bytes()).await.unwrap();
            });
            assert_eq!(ping(&addr.to_string()).await.is_ok(), ok);
            server.await.unwrap();
        }
    }
}
