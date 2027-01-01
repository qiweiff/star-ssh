use super::*;
use crate::cluster;
use reqwest::blocking::Client;
use std::os::fd::AsRawFd;
pub(super) fn client() -> Result<Client> {
    Ok(Client::builder()
        .timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(10))
        .user_agent("star-ssh-helper")
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}
pub(super) fn progress(step: &str, title: &str, detail: &str) {
    eprintln!(
        "starssh-progress:{}",
        json!({"step":step,"title":title,"detail":detail})
    )
}
pub fn install_auto_renew() -> Result<()> {
    mkdir(root("acme"))?;
    ensure!(
        unsafe { libc::geteuid() } == 0,
        "安装自动续期任务需要 root 权限"
    );
    let line = format!(
        "SHELL=/bin/sh\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n17 3 * * * root {} site-certs cert renew-due --scheduled\n",
        crate::HELPER_PATH
    );
    atomic_write("/etc/cron.d/star-ssh-cert-renew", line.as_bytes(), 0o644)
}
fn due(r: &Value) -> bool {
    let days = r["renewBeforeDays"]
        .as_i64()
        .filter(|v| *v > 0)
        .unwrap_or(30);
    r["expiresAt"]
        .as_i64()
        .is_none_or(|t| t.saturating_sub(days.saturating_mul(86400)) <= now())
}
fn scheduled_log() -> Result<()> {
    let dir = crate::managed_data_directory(remote_data_dir(), layout("acme"), true)?;
    let f = File::options()
        .append(true)
        .create(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .mode(0o600)
        .open(dir.join("renew.log"))?;
    ensure!(f.metadata()?.is_file(), "invalid log");
    for fd in [1, 2] {
        if unsafe { libc::dup2(f.as_raw_fd(), fd) } < 0 {
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(())
}
fn summary(mut v: Value) -> Value {
    if let Some(obj) = v.as_object_mut() {
        obj.remove("settings");
    }
    v
}
fn renew_due(f: Flags) -> Result<Value> {
    if f.has("--scheduled") {
        scheduled_log()?
    }
    let mut checked = vec![];
    let mut renewed = vec![];
    let mut failed = vec![];
    for v in list_certs()? {
        if !matches!(s(&v, "certType"), "public" | "cloudflareOrigin")
            || !yes(&v, "autoRenewEnabled")
        {
            continue;
        }
        checked.push(summary(v.clone()));
        if !due(&v) {
            continue;
        }
        let name = s(&v, "name");
        match renew_checked(name, false, Some(&v)) {
            Ok(result) => renewed.push(summary(result)),
            Err(e) => {
                let mut r = v.clone();
                r["lastRenewError"] = e.to_string().into();
                failed.push(summary(r))
            }
        }
    }
    cluster::reconcile_all()?;
    Ok(json!({"checked":checked,"renewed":renewed,"failed":failed}))
}
fn save_auto(f: Flags) -> Result<Value> {
    let name = f.req("--name")?;
    let _lock = lock_certificate_files()?;
    let mut v = read_cert(name)?;
    ensure!(
        matches!(s(&v, "certType"), "public" | "cloudflareOrigin"),
        "only public certificates support auto renew"
    );
    let enabled = if f.has("--disabled") {
        false
    } else {
        f.has("--enabled") || yes(&v, "autoRenewEnabled")
    };
    ensure!(
        !enabled || v["settings"]["method"] != "manual",
        "手动 DNS 验证不能自动续期"
    );
    let mut token = cert::stdin_token(f)?;
    if cert::credential(&v).is_some() {
        if enabled && token.is_empty() {
            token = cert::read_token(&v)?
        }
    } else {
        ensure!(token.is_empty(), "证书类型已更改，请刷新证书列表")
    }
    if !f.get("--renew-before-days").is_empty() {
        let days = f.get("--renew-before-days").parse::<u16>()?;
        ensure!(
            days < if v["certType"] == "cloudflareOrigin" {
                365
            } else {
                90
            },
            "提前续期天数过大"
        );
        if days > 0 {
            v["renewBeforeDays"] = days.into()
        }
    }
    if f.has("--http-port")
        && !matches!(f.get("--http-port"), "" | "0")
        && (v["settings"].is_null() || v["settings"]["method"] == "http")
        && cert::credential(&v).is_none()
    {
        v["renewalHttpPort"] = f.port("--http-port")?.into()
    }
    if enabled {
        install_auto_renew()?
    }
    v["autoRenewEnabled"] = enabled.into();
    v["updatedAt"] = now().into();
    v.as_object_mut().unwrap().remove("lastRenewError");
    transaction(|t| cert::publish(t, &v, &token))?;
    Ok(v)
}
pub(super) fn handle(cmd: &str, f: Flags) -> Result<Value> {
    match cmd {
        "auto-renew-install" => {
            install_auto_renew()?;
            return Ok(json!({"ok":true}));
        }
        "renew-due" => return renew_due(f),
        "cloudflare-token-verify" => return dns::verify(f),
        _ => {}
    }
    let v = match cmd {
        "renew" => renew_checked(f.req("--name")?, f.has("--force"), None)?,
        "auto-renew-save" => save_auto(f)?,
        _ => {
            let managed = cmd == "issue-managed";
            let req = if managed {
                input()?
            } else {
                let method = match cmd {
                    "issue-origin" => "origin",
                    "issue-dns" => "dns",
                    _ => "http",
                };
                let ca = if method == "origin" {
                    "cloudflare-origin"
                } else {
                    match f.get("--ca") {
                        "" | "le" | "lets-encrypt" => "letsencrypt",
                        "lite" | "lite-ssl" => "litessl",
                        "bp" => "buypass",
                        "zero" | "zero-ssl" => "zerossl",
                        other => other,
                    }
                };
                json!({"name":sanitize_name(f.req("--name")?),"domains":f.list("--domains"),"ca":ca,"httpPort":if method=="http"{f.port("--http-port")?}else{0},"autoRenewEnabled":f.has("--auto-renew"),
                    "renewBeforeDays":if f.has("--renew-before-days"){f.req("--renew-before-days")?.parse::<u16>()?}else{30},
                    "settings":{"method":method,"keyType":"EC256"},"cloudflareToken":cert::stdin_token(f)?,"staging":f.has("--staging"),"email":f.get("--email"),"eabKid":f.get("--eab-kid"),"eabHmac":f.get("--eab-hmac")})
            };
            progress("lock", "准备申请证书", "等待其他证书操作完成");
            let _lock = lock_certificate_files()?;
            let r = issue_locked(req, "")?;
            if !r["manual"].is_null() {
                return Ok(r);
            }
            if managed {
                let warning = [s(&r, "lastRenewError"), s(&r, "deployError")]
                    .into_iter()
                    .filter(|x| !x.is_empty())
                    .collect::<Vec<_>>()
                    .join("；");
                json!({"id":r["name"],"warning":warning})
            } else {
                r
            }
        }
    };
    cluster::notify_cert(s(&v, "id"));
    Ok(v)
}
pub fn issue_locked(req: Value, cluster_id: &str) -> Result<Value> {
    let n = s(&req, "name");
    check_name(n)?;
    let prev = if cert_record_path(n).try_exists()? {
        read_cert(n)?
    } else {
        Value::Null
    };
    ensure!(prev["certType"] != "cluster", "不能覆盖集群分发的证书");
    perform(req, &prev, cluster_id, true)
}
pub fn renew_checked(n: &str, force: bool, expected: Option<&Value>) -> Result<Value> {
    let _lock = lock_certificate_files()?;
    let mut v = read_cert(n)?;
    ensure!(
        expected.is_none_or(|e| e == &v),
        "证书或续期设置已发生变化，请重新检查"
    );
    ensure!(
        matches!(s(&v, "certType"), "public" | "cloudflareOrigin"),
        "only managed certificates can be renewed"
    );
    if !force && (!yes(&v, "autoRenewEnabled") || !due(&v)) {
        return Ok(v);
    }
    let origin = v["certType"] == "cloudflareOrigin";
    let settings = if v["settings"].is_null() {
        json!({"method":if origin{"origin"}else if yes(&v,"cloudflareDns"){"dns"}else{"http"},"keyType":"EC256"})
    } else {
        v["settings"].clone()
    };
    ensure!(
        settings["method"] != "manual",
        "手动 DNS 验证请在证书管理中重新申请并添加 TXT 记录"
    );
    let ca = if origin {
        "cloudflare-origin"
    } else if s(&v, "acmeCa").is_empty() {
        "letsencrypt"
    } else {
        s(&v, "acmeCa")
    };
    let req = json!({"name":n,"domains":v["hosts"],"ca":ca,"settings":settings,"autoRenewEnabled":yes(&v,"autoRenewEnabled"),"renewBeforeDays":v["renewBeforeDays"],"httpPort":v["renewalHttpPort"],"email":v["acmeEmail"],"staging":yes(&v,"acmeStaging")});
    let at = now();
    match perform(req, &v, "", false) {
        Ok(mut result) => {
            result["lastRenewAttemptAt"] = at.into();
            write_json(cert_record_path(n), &result)?;
            Ok(result)
        }
        Err(e) => {
            v["lastRenewAttemptAt"] = at.into();
            v["lastRenewError"] = e.to_string().into();
            write_json(cert_record_path(n), &v)?;
            Err(e)
        }
    }
}
fn checked_dir(dir: &Path) -> Result<()> {
    ensure!(
        dir.canonicalize()? == dir && dir.is_dir(),
        "请使用已存在且不含符号链接的远端目录：{}",
        dir.display()
    );
    for n in ["fullchain.pem", "privkey.pem"] {
        match dir.join(n).symlink_metadata() {
            Ok(m) => ensure!(m.is_file(), "目标不是普通文件"),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
fn deploy_copies(v: &Value, cert: &str, key: &str) -> Result<()> {
    let settings = &v["settings"];
    for dir in settings["directories"].as_array().into_iter().flatten() {
        let p = Path::new(dir.as_str().context("invalid path")?);
        checked_dir(p)?;
        transaction(|t| {
            t.put(p.join("fullchain.pem"), cert)?;
            t.put(p.join("privkey.pem"), key)
        })?;
    }
    let script = s(settings, "script");
    if !script.trim().is_empty() {
        let mut stdin = tempfile::tempfile()?;
        stdin.write_all(script.as_bytes())?;
        std::io::Seek::rewind(&mut stdin)?;
        use std::os::unix::process::CommandExt;
        let mut child = Command::new("/bin/sh")
            .arg("-eu")
            .process_group(0)
            .current_dir(s(v, "certDir"))
            .stdin(stdin)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .env("STARSSH_CERT_PATH", s(v, "certPath"))
            .env("STARSSH_KEY_PATH", s(v, "keyPath"))
            .env("STARSSH_CERT_NAME", s(v, "name"))
            .spawn()?;
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            if let Some(status) = child.try_wait()? {
                ensure!(status.success(), "签发后脚本执行失败：{status}");
                break;
            }
            if Instant::now() >= deadline {
                // The group is dedicated to this hook. Reap after killing it so
                // that its PGID cannot be reused while we are still signalling.
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
                let _ = child.wait();
                bail!("签发后脚本运行超过 60 秒，已停止");
            }
            sleep(Duration::from_millis(50));
        }
    }
    Ok(())
}
fn sanitize_settings(v: &Value, check: bool) -> Result<Value> {
    let mut settings = json!({"method":s(v,"method"),"keyType":s(v,"keyType")});
    ensure!(
        matches!(
            s(v, "keyType"),
            "EC256" | "EC384" | "RSA2048" | "RSA3072" | "RSA4096"
        ),
        "请选择证书密钥算法"
    );
    for k in ["acmeAccountId", "dnsAccountId", "script"] {
        if !s(v, k).is_empty() {
            settings[k] = v[k].clone()
        }
    }
    let script = s(v, "script");
    ensure!(
        script.len() <= 16384 && !script.contains('\0'),
        "脚本不能超过 16 KB"
    );
    if !v["directories"].is_null() {
        let mut paths = vec![];
        for raw in strings(&v["directories"])? {
            let p = PathBuf::from(raw.trim());
            ensure!(
                paths.len() < 16
                    && p.is_absolute()
                    && p.parent().is_some()
                    && !paths.contains(&p)
                    && !p.components().any(|c| c == std::path::Component::ParentDir),
                "请填写不同的远端绝对目录，不能使用根目录"
            );
            if check {
                checked_dir(&p)?
            }
            paths.push(p)
        }
        settings["directories"] = json!(paths)
    }
    Ok(settings)
}
fn domains(v: &Value, method: &str) -> Result<Vec<String>> {
    let raw = strings(v)?;
    ensure!(
        !raw.is_empty() && raw.len() <= if method == "origin" { 200 } else { 100 },
        "域名数量无效"
    );
    let mut out = vec![];
    for d in raw {
        let d = if method == "http" && d.parse::<IpAddr>().is_ok() {
            d.parse::<IpAddr>()?.to_canonical().to_string()
        } else {
            ensure!(
                method != "http" || !d.contains('*'),
                "通配符域名需要使用 DNS 验证"
            );
            normalize_domains(&[d])?.remove(0)
        };
        if !out.contains(&d) {
            out.push(d)
        }
    }
    Ok(out)
}
fn perform(req: Value, prev: &Value, cluster_id: &str, install: bool) -> Result<Value> {
    let n = s(&req, "name");
    let order = s(&req, "orderId");
    let settings = sanitize_settings(&req["settings"], install && order.is_empty())?;
    let method = s(&settings, "method");
    let key_type = s(&settings, "keyType");
    let ca = s(&req, "ca");
    let names = domains(&req["domains"], method)?;
    ensure!(
        ca != "litessl" || names.iter().all(|n| n.parse::<IpAddr>().is_err()),
        "LiteSSL does not issue certificates for IP addresses"
    );
    let dns_profile = s(&settings, "dnsAccountId");
    let profile = s(&settings, "acmeAccountId");
    let auto = yes(&req, "autoRenewEnabled");
    let days = req["renewBeforeDays"]
        .as_u64()
        .filter(|d| *d > 0)
        .unwrap_or(30);
    let limit = if method == "origin" && !install {
        364
    } else {
        89
    };
    ensure!(days <= limit, "提前续期天数不能超过 {limit} 天");
    ensure!(
        method == "dns" || dns_profile.is_empty(),
        "该验证方式不使用 DNS 账户"
    );
    ensure!(
        method == "manual" || order.is_empty(),
        "订单与验证方式不匹配"
    );
    let mut v = cert::base(
        n,
        if method == "origin" {
            "cloudflareOrigin"
        } else {
            "public"
        },
        &names,
    );
    if !prev["issuedAt"].is_null() {
        v["issuedAt"] = prev["issuedAt"].clone()
    }
    v["settings"] = settings.clone();
    if method == "origin" {
        v["caCertPath"] = "".into();
    }
    v["acmeCa"] = ca.into();
    v["autoRenewEnabled"] = auto.into();
    v["renewBeforeDays"] = days.into();
    if yes(&req, "staging") {
        v["acmeStaging"] = true.into()
    }
    match method {
        "origin" => ensure!(
            ca == "cloudflare-origin" && key_type == "EC256" && profile.is_empty(),
            "源站证书的签发设置无效"
        ),
        "manual" => ensure!(!auto, "手动 DNS 验证不能自动续期"),
        "dns" => v["cloudflareDns"] = dns_profile.is_empty().into(),
        "http" => v["renewalHttpPort"] = port(&req["httpPort"].to_string())?.into(),
        _ => bail!("请指定验证方式"),
    }
    let mut token = s(&req, "cloudflareToken").trim().to_owned();
    if let Some(which) = cert::credential(&v) {
        if token.is_empty()
            && yes(prev, "autoRenewEnabled")
            && cert::credential(prev) == Some(which)
        {
            token = cert::read_token(prev)?
        }
        token = accounts::token(&token)?;
    } else {
        ensure!(token.is_empty(), "当前验证方式不使用 Cloudflare Token")
    }
    let dns = if !dns_profile.is_empty() {
        let a = read_account(dns_profile)?;
        ensure!(a["kind"] == "dns", "请选择 DNS 账户");
        a
    } else {
        json!({"provider":"cloudflare","secret":token})
    };
    let http = client()?;
    let (pem, key) = if method == "origin" {
        let (key, request) = cert::csr(&names, key_type)?;
        progress("create-order", "签发源站证书", "Cloudflare");
        let body = json!({"csr":String::from_utf8(request.to_pem()?)?,"hostnames":names,"request_type":"origin-ecc","requested_validity":365});
        let data = dns::cf(&http, &token, "POST", "certificates", Some(&body))?;
        (s(&data, "certificate").to_string(), key)
    } else {
        let mut profile_record = if !profile.is_empty() {
            let a = read_account(profile)?;
            ensure!(
                a["kind"] == "acme" && a["provider"] == ca,
                "ACME 账户与颁发机构不匹配"
            );
            a
        } else {
            ensure!(ca != "custom", "自定义颁发机构需要选择 ACME 账户");
            json!({"email":req["email"],"eabKid":req["eabKid"],"eabHmac":req["eabHmac"]})
        };
        if s(&profile_record, "email").is_empty()
            && let Some(d) = names
                .iter()
                .find(|d| !d.starts_with("*.") && d.parse::<IpAddr>().is_err())
        {
            profile_record["email"] = format!("acme@{d}").into()
        }
        if let Some(email) = profile_record["email"].as_str() {
            v["acmeEmail"] = email.into()
        }
        let url = order_client::directory(ca, yes(&req, "staging"), &profile_record)?;
        if method == "http" {
            progress("prepare-nginx", "准备 HTTP 验证", "检查远端 Nginx 验证路径");
            challenge::configure(n, &names, port(&req["httpPort"].to_string())?, true, false)?;
        }
        let mut client = order_client::Account::open(http, &v, &profile_record, url)?;
        let Some(pair) = client.obtain(&mut v, &dns, order, cluster_id)? else {
            return Ok(json!({"id":n,"manual":v["manual"]}));
        };
        pair
    };
    v["expiresAt"] = validate_pair(&pem, &key, &names)?.into();
    v["updatedAt"] = now().into();
    if auto && install {
        progress("auto-renew", "安装自动续期", "注册远端 cron 任务");
        if let Err(e) = install_auto_renew() {
            v["autoRenewEnabled"] = false.into();
            v["lastRenewError"] = format!("未开启自动续期，安装定时任务失败：{e}").into()
        }
    }
    progress("save", "保存并部署证书", "更新远端证书文件");
    deploy(&v, &pem, &key, &token)?;
    if method != "origin" && remove(order_client::journal(n)).is_err() {
        v["deployError"] = "证书已签发，未能清理本次签发记录".into()
    }
    if method == "manual" {
        let _ = remove(order_client::manual(n));
    }
    if let Err(e) = deploy_copies(&v, &pem, &key) {
        v["deployError"] = format!("{}；{e}", s(&v, "deployError"))
            .trim_start_matches('；')
            .into();
        let _ = write_json(cert_record_path(n), &v);
    }
    progress("done", "签发完成", "证书已保存到远端");
    Ok(v)
}
#[test]
fn boundaries() {
    assert!(due(&json!({"expiresAt":now()+86400})));
    assert!(!due(&json!({"expiresAt":now()+86400*32})));
    assert!(domains(&json!(["*.example.org"]), "http").is_err());
    assert_eq!(
        domains(&json!(["EXAMPLE.ORG", "example.org.", "127.0.0.1"]), "http")
            .unwrap()
            .len(),
        2
    );
    assert!(
        sanitize_settings(
            &json!({"keyType":"EC256","directories":["/tmp/a/.."]}),
            false
        )
        .is_err()
    )
}
