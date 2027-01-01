use super::*;
use crate::{
    app_store,
    site_certs::{
        ca::*, certificates::*, nginx::*, nginx_sources::site_certs_nginx_versions,
        progress::CertIssueState, websites::*,
    },
};
use catalog::project;
use tauri::Manager;

fn web(v: &Value) -> Value {
    if let Some(rows) = v.as_array() {
        return Value::Array(rows.iter().map(web).collect());
    }
    let mut safe=project(v,"revision name domains type target backendMode backendProtocol dockerNetwork staticRoot httpEnabled httpPort httpsEnabled httpsPort certDir certPath keyPath certExpiresAt configPath configHash enabled createdAt updatedAt");
    safe["nginxOptions"]=project(&v["nginxOptions"],"http2 hsts hstsSubdomains maxBodyMiB proxyReadTimeoutSeconds websocket disableProxyBuffering trustForwardedProto trustedProxies");
    safe
}
fn site_update(current: &Value, args: &Value) -> Value {
    let mut site = current.as_object().cloned().unwrap_or_default();
    let mut options = current["nginxOptions"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(part) = args["nginxOptions"].as_object() {
        options.extend(part.clone())
    }
    if let Some(values) = args.as_object() {
        site.extend(values.clone())
    }
    site.insert("nginxOptions".into(), Value::Object(options));
    site.insert(
        "allowUpdate".into(),
        json!(args.get("expectedRevision").is_some()),
    );
    Value::Object(site)
}
#[test]
fn editing_upstream_keeps_existing_site_options() {
    let old = web(
        &json!({"nginxOptions":{"http2":true,"websocket":true,"hsts":true},"certPath":"/cert"}),
    );
    let next = site_update(
        &old,
        &json!({"nginxOptions":{"http2":false},"expectedRevision":"1"}),
    );
    assert_eq!(
        next["nginxOptions"],
        json!({"http2":false,"websocket":true,"hsts":true})
    );
    assert_eq!(next["certPath"], "/cert");
}
fn cert(v: &Value) -> Value {
    project(v,"id name hosts certDir certPath keyPath certType expiresAt issuedAt updatedAt autoRenewEnabled renewBeforeDays renewalHttpPort acmeCa clusterSource")
}
fn nginx(v: &Value) -> Value {
    let mut info=project(v,"source bundledVersion installed version running pid uptime bootEnabled bootMethod rootPath configPath");
    info["ports"] = json!(v["ports"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_u64)
        .collect::<Vec<_>>());
    info["target"] = project(&v["target"], "platform repository");
    info
}
async fn status(t: &super::Target) -> Result<NginxStatus, String> {
    site_certs_nginx_status(request(t, &json!({}))?).await
}
async fn certificate(t: &super::Target, args: &Value) -> Result<IssuedCertRecord, String> {
    site_certs_cert_list(request(t, &json!({}))?)
        .await?
        .into_iter()
        .find(|row| row.id == args["id"])
        .ok_or_else(|| "证书不存在".into())
}
async fn website(t: &super::Target, args: &Value) -> Result<Value, String> {
    let list = site_certs_website_list(request(t, &json!({}))?).await?;
    Ok(list
        .into_iter()
        .find(|row| row.name == args["name"])
        .map(|w| web(&json!(w)))
        .unwrap_or(Value::Null))
}
pub(super) async fn preview(
    t: &super::Target,
    a: Action,
    args: &Value,
    p: &mut Value,
) -> Result<(), String> {
    match a.name {
        "nginx.control" | "nginx.install" => {
            p["current"] = nginx(&value(status(t).await?)?);
            if args["action"] == "uninstall" {
                p["confirmation"] = json!("nginx")
            }
        }
        "website.save" | "website.delete" | "website.reset" => {
            let old = website(t, args).await?;
            if old["revision"] != args["expectedRevision"] {
                return Err("网站版本已变化".into());
            }
            if a.name != "website.save" || args["forceConfig"] == true {
                p["confirmation"] = args["name"].clone()
            }
            p["current"] = old;
        }
        "cert.deleteRemote" | "cert.deleteRecord" | "cert.autoRenew" => {
            let record = value(certificate(t, args).await?)?;
            p["current"] = cert(&record);
            p["recordRevision"] = json!(digest(&record));
            if a.name != "cert.autoRenew" {
                p["confirmation"] = record["name"].clone()
            }
        }
        "cert.issue" | "cert.origin" => {
            if args.get("orderId").is_some() && args["method"] != "manual" {
                return Err("参数 orderId 仅用于手动 DNS".into());
            }
            p["domains"] = args["domains"].clone();
            p["warning"] = json!("将向签发机构提交域名。请核对验证方式、自动续期和部署脚本。");
        }
        "cert.account.delete" | "nginx.upstream.delete" => {
            p["confirmation"] = args.get("id").unwrap_or(&args["name"]).clone()
        }
        _ => {}
    }
    Ok(())
}
pub(super) fn local(
    a: Action,
    args: &Value,
    app: Option<&AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let app = app.ok_or("桌面不可用")?.clone();
    let input = local_fields(job);
    match a.name {
        "ca.list" => value(site_certs_ca_list(app)?),
        "ca.create" => value(site_certs_ca_generate(app, parse(args.clone())?)?),
        "ca.export" => {
            device::export_new(Path::new(&string(&input, "targetPath")), |path| {
                site_certs_ca_export_cert(
                    app,
                    parse(json!({"targetPath":path,"caId":args["caId"]}))?,
                )
            })?;
            Ok(json!({"exported":true}))
        }
        "ca.import" => value(site_certs_ca_import(app, parse(input)?)?),
        _ => Err("未知 CA 操作".into()),
    }
}
async fn issue(
    t: &super::Target,
    args: &Value,
    app: AppHandle,
    e: &Entry,
    origin: bool,
) -> Result<Value, String> {
    let method = if origin {
        "origin"
    } else {
        args["method"].as_str().ok_or("缺少验证方式")?
    };
    let options = json!({"name":args["name"],"domains":args["domains"],
        "ca":if origin{"cloudflare-origin"}else{args["ca"].as_str().ok_or("缺少 CA")?},
        "httpPort":if method=="http"{args["httpPort"].as_u64().unwrap_or(80)}else{0},
        "autoRenewEnabled":method!="manual"&&args["autoRenewEnabled"].as_bool().unwrap_or(true),
        "renewBeforeDays":args["renewBeforeDays"].as_u64().unwrap_or(30),
        "settings":{"method":method,"keyType":args["keyType"].as_str().unwrap_or("EC256"),
            "acmeAccountId":args["acmeAccountId"],"dnsAccountId":args["dnsAccountId"],
            "directories":args["directories"].as_array().cloned().unwrap_or_default(),"script":string(args,"script")},
        "cloudflareToken":e.local["cloudflareToken"],"orderId":args["orderId"]});
    e.progress(&t.dir, "正在申请证书");
    let v = site_certs_cert_issue_public_direct(
        app.clone(),
        app.state::<CertIssueState>(),
        request(t, &json!({"options":options,"taskId":e.task_id()}))?,
    )
    .await?;
    Ok(issue_result(&v))
}
fn issue_result(v: &Value) -> Value {
    if let Some(order) = v["manual"].get("orderId") {
        return json!({"orderId":order,"records":project(&v["manual"]["records"],"name value"),"next":"完成 TXT 验证准备后，用相同参数和 orderId 再次提交 cert.issue"});
    }
    let mut result = cert(v);
    result["hasWarning"] = json!(!string(v, "warning").is_empty());
    result
}
pub(super) async fn execute(
    t: &super::Target,
    a: Action,
    args: &Value,
    app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    let c = t.connection.clone();
    let ui = || app.clone().ok_or_else(|| "桌面不可用".to_string());
    let entry = || job.ok_or("缺少审批");
    let input = local_fields(job);
    match a.name {
        "nginx.status" => Ok(nginx(&value(status(t).await?)?)),
        "nginx.versions" => value(
            site_certs_nginx_versions(ui()?, status(t).await?.target, string(args, "kind")).await?,
        ),
        "nginx.install" | "nginx.control" => {
            let state = status(t).await?;
            let current = nginx(&value(&state)?);
            let old = &entry()?.preview()["current"];
            if ["source", "version", "installed", "target", "running"]
                .iter()
                .any(|k| current[*k] != old[*k])
            {
                return Err("Nginx 状态变化".into());
            }
            t.verify(a)?;
            if a.name == "nginx.install" {
                let input = json!({"app":"nginx","target":state.target,"choice":args["choice"]});
                app_store::install::app_store_install(ui()?, c, parse(input)?, progress(t, job))
                    .await?;
                return Ok(nginx(&value(status(t).await.map_err(|_| "回读 timeout")?)?));
            }
            Ok(nginx(&value(
                site_certs_nginx_control(request(t, args)?).await?,
            )?))
        }
        "nginx.upstream.list" => site_certs_nginx_upstream_list(request(t, args)?).await,
        "nginx.upstream.save" => site_certs_nginx_upstream_save(request(t, args)?).await,
        "nginx.upstream.delete" => site_certs_nginx_upstream_delete(request(t, args)?).await,
        "website.list" => Ok(web(&value(
            site_certs_website_list(request(t, args)?).await?,
        )?)),
        "website.save" => {
            let data = site_update(&entry()?.preview()["current"], args);
            let row = site_certs_website_save(request(t, &data)?)
                .await
                .map_err(|_| "网站保存失败或配置冲突")?;
            Ok(web(&value(row)?))
        }
        "website.delete" => value(site_certs_website_delete(request(t, args)?).await?),
        "website.reset" => Ok(project(
            &value(site_certs_website_config_reset(request(t, args)?).await?)?,
            "name revision",
        )),
        "website.repair" => site_certs_website_repair_certificate(request(t, args)?)
            .await
            .map(|_| json!({"repaired":true})),
        "website.dockerPorts" => site_certs_website_docker_ports(request(t, args)?).await,
        "website.probe" => site_certs_website_backend_probe(request(t, args)?)
            .await
            .map(|v| project(&v, "ok reachable status latencyMs")),
        "ca.trust.check" => value(site_certs_trust_check(ui()?, request(t, args)?).await?),
        "ca.trust.install" => value(site_certs_trust_install(ui()?, request(t, args)?).await?),
        "cert.list" => Ok(cert(&value(
            site_certs_cert_list(request(t, args)?).await?,
        )?)),
        "cert.self" => Ok(cert(&value(
            site_certs_cert_issue(ui()?, request(t, args)?).await?,
        )?)),
        "cert.external" => Ok(cert(&value(
            site_certs_cert_external_save(request(t, args)?).await?,
        )?)),
        "cert.issue" | "cert.origin" => {
            issue(t, args, ui()?, entry()?, a.name == "cert.origin").await
        }
        "cert.account.list" => Ok(project(
            &value(site_certs_accounts(c, "list".into(), None).await?)?,
            "id kind provider name zone region",
        )),
        "cert.account.save" | "cert.account.delete" => {
            let mut account = args.clone();
            if let Some(map) = input.as_object() {
                for (k, v) in map {
                    account[k] = v.clone()
                }
            }
            site_certs_accounts(c, verb(a.name).into(), Some(account)).await?;
            Ok(json!({"completed":true}))
        }
        "cert.token.verify" => value(
            site_certs_cloudflare_token_verify(
                c,
                string(args, "name"),
                string(args, "method"),
                Some(parse(args["domains"].clone())?),
                Some(string(&input, "cloudflareToken")),
            )
            .await?,
        ),
        "cert.deleteRecord" | "cert.deleteRemote" | "cert.status" | "cert.autoRenew" => {
            let record = value(certificate(t, args).await?)?;
            if let Some(e) = job {
                if e.preview()["recordRevision"] != digest(&record) {
                    return Err("证书记录变化".into());
                }
                t.verify(a)?;
            }
            let mut v = args.clone();
            v["record"] = record;
            v["cloudflareToken"] = input["cloudflareToken"].clone();
            match a.name {
                "cert.status" => Ok(project(
                    &value(site_certs_cert_remote_status(request(t, &v)?).await?)?,
                    "ok certDir",
                )),
                "cert.deleteRemote" => Ok(project(
                    &value(site_certs_cert_delete_remote(request(t, &v)?).await?)?,
                    "ok certDir",
                )),
                "cert.deleteRecord" => value(site_certs_cert_delete_record(request(t, &v)?).await?),
                _ => Ok(cert(&value(
                    site_certs_cert_auto_renew_save(request(t, &v)?).await?,
                )?)),
            }
        }
        _ => Err("未知证书或网站操作".into()),
    }
}

#[test]
fn manual_dns_only_returns_the_current_challenge() {
    let result = issue_result(
        &json!({"manual":{"orderId":"one","records":[{"name":"_acme-challenge","value":"txt","token":"private"}]},"key":"private"}),
    );
    assert_eq!(result["orderId"], "one");
    assert_eq!(result["records"][0]["value"], "txt");
    assert!(!result.to_string().contains("private"))
}
