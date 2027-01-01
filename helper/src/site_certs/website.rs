use super::*;
use nginx::*;
pub(super) fn path(n: &str) -> PathBuf {
    root("websites").join(format!("{n}.json"))
}
fn config(n: &str) -> PathBuf {
    configs().join(format!("{n}.conf"))
}
fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
fn probe(address: &str) -> Value {
    let start = Instant::now();
    let mut reason = "dns";
    if let Ok(addrs) = address.to_socket_addrs() {
        for a in addrs {
            let remain = Duration::from_secs(3).saturating_sub(start.elapsed());
            if remain.is_zero() {
                reason = "timeout";
                break;
            }
            reason = match TcpStream::connect_timeout(&a, remain) {
                Ok(_) => {
                    reason = "";
                    break;
                }
                Err(e) => match e.kind() {
                    io::ErrorKind::TimedOut => "timeout",
                    io::ErrorKind::ConnectionRefused => "refused",
                    io::ErrorKind::NetworkUnreachable | io::ErrorKind::HostUnreachable => {
                        "unreachable"
                    }
                    _ => "network",
                },
            }
        }
    }
    let mut v = json!({"address":address,"durationMs":start.elapsed().as_millis(),"reachable":reason.is_empty()});
    if !reason.is_empty() {
        v["reason"] = reason.into()
    }
    v
}
fn direct<'a>(target: &'a str, protocol: &str) -> Result<(&'a str, String)> {
    let target = target.trim();
    let t = target
        .strip_prefix(&format!("{protocol}://"))
        .unwrap_or(target);
    ensure!(
        matches!(protocol, "http" | "https" | "grpc")
            && !t.contains(['#', '\\', '\0'])
            && !t.contains(char::is_whitespace),
        "无效的后端代理协议或地址"
    );
    if protocol != "grpc" && t.starts_with("unix:/") {
        return Ok((t, String::new()));
    }
    let h = t.split(['/', '?']).next().unwrap_or_default();
    ensure!(
        !h.contains(['%', '@', ',']) && !h.ends_with(':'),
        "无效的后端地址"
    );
    let explicit = h
        .rsplit_once(':')
        .is_some_and(|(_, port)| !port.contains(']'));
    ensure!(
        protocol != "grpc" || (t == h && explicit),
        "gRPC 后端地址只需填写主机和端口，例如 127.0.0.1:50051"
    );
    let endpoint = if explicit {
        h.into()
    } else {
        format!("{h}:{}", if protocol == "https" { 443 } else { 80 })
    };
    Ok((t, upstream::node(&endpoint)?))
}
fn peers(raw: &str) -> Result<Vec<String>> {
    let mut out = vec![];
    for item in raw.split(',').map(str::trim).filter(|x| !x.is_empty()) {
        let value = if let Some((ip, bits)) = item.split_once('/') {
            let bits = bits.parse::<u32>()?;
            let ip = match ip.parse::<IpAddr>()? {
                IpAddr::V4(ip) => {
                    ensure!(bits <= 32, "无效的 CIDR");
                    IpAddr::V4(
                        (u32::from(ip) & u32::MAX.checked_shl(32 - bits).unwrap_or(0)).into(),
                    )
                }
                IpAddr::V6(ip) => {
                    ensure!(bits <= 128, "无效的 CIDR");
                    IpAddr::V6(
                        (u128::from(ip) & u128::MAX.checked_shl(128 - bits).unwrap_or(0)).into(),
                    )
                }
            };
            format!("{ip}/{bits}")
        } else {
            item.parse::<IpAddr>()?.to_canonical().to_string()
        };
        if !out.contains(&value) {
            out.push(value)
        }
    }
    ensure!(!out.is_empty(), "请填写至少一个可信代理的 IP 地址或 CIDR");
    Ok(out)
}
fn options(v: &mut Value) -> Result<()> {
    let old = &v["nginxOptions"];
    let mut out = json!({});
    let proxy = v["type"] == "proxy";
    for k in [
        "http2",
        "hsts",
        "hstsSubdomains",
        "websocket",
        "disableProxyBuffering",
        "trustForwardedProto",
    ] {
        let apply = match k {
            "http2" | "hsts" => yes(v, "httpsEnabled"),
            "hstsSubdomains" => yes(&out, "hsts"),
            _ => proxy,
        };
        if apply && yes(old, k) {
            out[k] = true.into()
        }
    }
    for (k, limit) in [
        ("maxBodyMiB", 1_048_576),
        ("proxyReadTimeoutSeconds", 86400),
    ] {
        if !old[k].is_null() && (proxy || k == "maxBodyMiB") {
            let n = old[k].as_u64().context("无效的 Nginx 选项")?;
            ensure!(n <= limit, "{k} 超出上限");
            if n > 0 {
                out[k] = n.into()
            }
        }
    }
    if yes(&out, "trustForwardedProto") {
        out["trustedProxies"] = peers(s(old, "trustedProxies"))?.join(",").into()
    }
    if out == json!({}) {
        v.as_object_mut()
            .context("invalid website")?
            .remove("nginxOptions");
    } else {
        v["nginxOptions"] = out
    }
    Ok(())
}
pub(super) fn validate(v: &Value) -> Result<()> {
    check_name(s(v, "name"))?;
    let names = strings(&v["domains"])?;
    ensure!(
        !names.is_empty()
            && names.iter().all(|n| !n.is_empty()
                && n.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"*-._:[]".contains(&c))),
        "网站记录缺少有效域名"
    );
    ensure!(
        yes(v, "httpEnabled") || yes(v, "httpsEnabled"),
        "enable at least one entry: http or https"
    );
    if yes(v, "httpEnabled") {
        port(&v["httpPort"].to_string())?;
    }
    if yes(v, "httpsEnabled") {
        port(&v["httpsPort"].to_string())?;
        ensure!(
            !s(v, "certPath").is_empty()
                && !s(v, "keyPath").is_empty()
                && v["httpsPort"] != v["httpPort"],
            "无效的 HTTPS 入口"
        )
    }
    match s(v, "type") {
        "proxy" => {
            ensure!(
                matches!(s(v, "backendProtocol"), "http" | "https" | "grpc"),
                "无效的后端代理协议"
            );
            let target = s(v, "target");
            match s(v, "backendMode") {
                "direct" => {
                    direct(target, s(v, "backendProtocol"))?;
                }
                "upstream" => ensure!(upstream::valid_name(target), "无效的负载均衡组"),
                "docker" => {
                    docker::parse(target)?;
                }
                _ => bail!("无效的后端类型"),
            }
        }
        "static" => ensure!(
            Path::new(s(v, "staticRoot")).is_absolute(),
            "static root must be an absolute path"
        ),
        _ => bail!("invalid website type"),
    }
    Ok(())
}
pub(super) fn record(n: &str) -> Result<Value> {
    check_name(n)?;
    let bytes = read(path(n))?;
    let mut v: Value = serde_json::from_slice(&bytes)?;
    validate(&v)?;
    ensure!(v["name"] == n, "网站名称不符");
    v["configPath"] = json!(config(n));
    v["revision"] = sha(bytes).into();
    options(&mut v)?;
    Ok(v)
}
pub(super) fn records() -> Result<Vec<Value>> {
    files(root("websites"))?
        .iter()
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .map(|p| {
            record(
                p.file_stem()
                    .and_then(|x| x.to_str())
                    .context("invalid name")?,
            )
        })
        .collect()
}
fn checked(n: &str, revision: &str) -> Result<Value> {
    let v = record(n)?;
    ensure!(
        v["revision"] == revision,
        "网站配置已更新，请重新打开最新配置后保存"
    );
    Ok(v)
}
pub(super) fn save(t: &mut Changes, v: &mut Value) -> Result<()> {
    let n = s(v, "name").to_owned();
    validate(v)?;
    let map = v.as_object_mut().context("invalid record")?;
    map.remove("revision");
    map.remove("certExpiresAt");
    // "target" is required on the wire even for static sites.
    map.retain(|k, v| !v.is_null() && (k == "target" || v != ""));
    map.entry("target")
        .or_insert_with(|| Value::String(String::new()));
    let data = serde_json::to_vec_pretty(v)?;
    t.put(path(&n), &data)?;
    v["revision"] = sha(data).into();
    Ok(())
}
fn render(v: &Value) -> Result<String> {
    let n = s(v, "name");
    let o = &v["nginxOptions"];
    let protocol = s(v, "backendProtocol");
    let grpc = protocol == "grpc";
    let ws = !grpc && yes(o, "websocket");
    let vars = format!("$starssh_{}", &sha(n)[..24]);
    let mut content = String::new();
    if ws {
        content += &format!(
            "map $http_upgrade {vars}_connection {{\n    default upgrade;\n    '' '';\n}}\n\n"
        )
    }
    let mut proto = "$scheme".to_owned();
    if yes(o, "trustForwardedProto") {
        content += &format!("geo $realip_remote_addr {vars}_trusted {{\n    default 0;\n");
        for peer in peers(s(o, "trustedProxies"))? {
            content += &format!("    {peer} 1;\n")
        }
        proto = format!("{vars}_proto");
        content += &format!(
            "}}\n\nmap \"{vars}_trusted:$http_x_forwarded_proto\" {proto} {{\n    default $scheme;\n    \"1:http\" http;\n    \"1:https\" https;\n}}\n\n"
        )
    }
    let kind = if grpc { "grpc" } else { "proxy" };
    let mut body = if v["type"] == "static" {
        format!(
            "        root {};\n        index index.html index.htm;\n        try_files $uri $uri/ /index.html;",
            quote(s(v, "staticRoot"))
        )
    } else {
        let target = if v["backendMode"] == "docker" {
            content += &docker::config(n);
            docker::upstream(n)
        } else {
            s(v, "target").to_owned()
        };
        let mut dest = format!("{protocol}://{target}");
        if dest.contains([' ', ';', '{', '}', '"', '\'', '\\', '#']) {
            dest = quote(&dest)
        }
        format!(
            "        {kind}_pass {dest};\n        {kind}_set_header Host $host;\n        {kind}_set_header X-Real-IP $remote_addr;\n        {kind}_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        {kind}_set_header X-Forwarded-Proto {proto};"
        )
    };
    if let Some(secs) = o["proxyReadTimeoutSeconds"].as_u64() {
        body += &format!("\n        {kind}_read_timeout {secs}s;")
    }
    if ws {
        body += &format!(
            "\n        proxy_http_version 1.1;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection {vars}_connection;"
        )
    }
    if !grpc && yes(o, "disableProxyBuffering") {
        body += "\n        proxy_buffering off;"
    }
    if protocol == "https" {
        body += "\n        proxy_ssl_server_name on;";
        if v["backendMode"] == "docker" {
            body += &format!(
                "\n        proxy_ssl_name {};",
                docker::parse(s(v, "target"))?.0
            )
        }
    }
    let names = strings(&v["domains"])?.join(" ");
    for scheme in ["http", "https"] {
        if !yes(v, &format!("{scheme}Enabled")) {
            continue;
        }
        let tls = scheme == "https";
        let listen = if tls {
            " ssl"
        } else if grpc {
            " http2"
        } else {
            ""
        };
        content += &format!(
            "# star-ssh managed - do not edit manually\n# site: {n} {scheme} entry\n\nserver {{\n    listen {}{listen};\n    server_name {names};",
            v[format!("{scheme}Port")]
        );
        if tls {
            content += &format!(
                "\n\n    ssl_certificate     {};\n    ssl_certificate_key {};\n    ssl_protocols TLSv1.2 TLSv1.3;\n    ssl_ciphers HIGH:!aNULL:!MD5;",
                quote(s(v, "certPath")),
                quote(s(v, "keyPath"))
            )
        }
        if let Some(sz) = o["maxBodyMiB"].as_u64() {
            content += &format!("\n    client_max_body_size {sz}m;")
        }
        if tls {
            if grpc || yes(o, "http2") {
                content += "\n    http2 on;"
            }
            if yes(o, "hsts") {
                let sub = if yes(o, "hstsSubdomains") {
                    "; includeSubDomains"
                } else {
                    ""
                };
                content += &format!(
                    "\n    add_header Strict-Transport-Security \"max-age=15552000{sub}\" always;"
                );
                if v["type"] == "proxy" {
                    content += &format!("\n    {kind}_hide_header Strict-Transport-Security;")
                }
            }
        } else {
            content += "\n\n";
            content += &challenge::include()
        }
        content += &format!("\n\n    location / {{\n{body}\n    }}\n}}\n");
        if !tls {
            content.push('\n')
        }
    }
    Ok(content)
}
fn create(f: Flags) -> Result<Value> {
    let n = sanitize_name(f.req("--name")?);
    let proxy = f.req("--type")? == "proxy";
    let (http, tls) = (f.has("--http-enabled"), f.has("--https-enabled"));
    let mut v = json!({"name":n,"configPath":config(&n),"domains":f.list("--domains"),"type":f.get("--type"),"target":f.get("--target").trim(),"staticRoot":f.get("--static-root"),
        "httpEnabled":http,"httpsEnabled":tls,"httpsPort":0,"enabled":true,"createdAt":timestamp(),"updatedAt":timestamp(),"nginxOptions":serde_json::from_str::<Value>(f.req("--nginx-options")?)?});
    if http {
        v["httpPort"] = f.port("--http-port")?.into()
    }
    if tls {
        v["httpsPort"] = f.port("--https-port")?.into();
        for (k, arg) in [
            ("certDir", "--cert-dir"),
            ("certPath", "--cert-path"),
            ("keyPath", "--key-path"),
        ] {
            if k != "certDir" {
                let p = Path::new(f.req(arg)?);
                ensure!(
                    p.is_absolute() && p.is_file(),
                    "无效的证书路径 {}",
                    p.display()
                )
            }
            v[k] = f.get(arg).into()
        }
    }
    let mut address = String::new();
    if proxy {
        let mode = f.req("--backend-mode")?;
        let target = f.req("--target")?.trim();
        let protocol = f.req("--backend-protocol")?;
        v["backendMode"] = mode.into();
        v["backendProtocol"] = protocol.into();
        match mode {
            "docker" => {
                let (host, network, addr) = docker::resolve(target, f.get("--docker-network"))?;
                ensure!(docker::reachable(&addr), "服务器无法连接容器后端 {target}");
                address = addr;
                v["dockerNetwork"] = network.into();
                v["target"] = host.into()
            }
            "direct" => v["target"] = direct(target, protocol)?.0.into(),
            _ => {}
        }
    }
    options(&mut v)?;
    validate(&v)?;
    let _lock = nginx_lock()?;
    if proxy && v["backendMode"] != "docker" {
        let target = s(&v, "target");
        let group = upstream::valid_name(target)
            && upstream::path(target)
                .symlink_metadata()
                .is_ok_and(|m| m.is_file());
        ensure!(
            group == (v["backendMode"] == "upstream"),
            "请确认负载均衡组 {target} 及后端类型"
        )
    }
    ensure!(bin().is_file(), "nginx is not installed");
    let update = f.has("--allow-update");
    let exists = path(&n).try_exists()?;
    ensure!(
        !exists || update,
        "WEBSITE_ALREADY_EXISTS: website {n} already exists"
    );
    ensure!(
        exists || !update,
        "WEBSITE_NOT_FOUND: website {n} no longer exists"
    );
    let mut was = false;
    if update {
        let old = checked(&n, f.get("--expected-revision"))?;
        v["createdAt"] = old["createdAt"].clone();
        was = old["backendMode"] == "docker";
        if !f.has("--force-config") && config(&n).try_exists()? {
            ensure!(
                old["configHash"] == sha(read(config(&n))?),
                "CONFIG_MODIFIED: nginx config was edited manually; confirm overwrite before saving form changes"
            )
        }
    }
    let content = render(&v)?;
    v["configHash"] = sha(&content).into();
    let uses = !address.is_empty();
    let result = transaction(|t| {
        if uses {
            t.put(docker::path(&n), docker::server(&address))?
        } else if was {
            t.delete(docker::path(&n))?
        }
        if http {
            challenge::snippet(t)?;
            t.delete(challenge::dedicated(&n))?
        }
        t.put(config(&n), content)?;
        test()?;
        save(t, &mut v)?;
        if uses {
            docker::service().start()?
        }
        activate(true)
    });
    if (was && !uses && result.is_ok()) || (uses && result.is_err()) {
        docker::stop_unused()
    }
    result?;
    Ok(v)
}
fn repair(f: Flags) -> Result<Value> {
    let expected: Value = serde_json::from_str(f.req("--expected-revisions")?)?;
    let missing = Path::new(f.req("--missing-path")?);
    let names = f.list("--websites");
    ensure!(
        !names.is_empty() && missing.is_absolute() && !missing.try_exists()?,
        "请选择引用缺失证书文件的网站"
    );
    let c = f.req("--cert-path")?;
    let k = f.req("--key-path")?;
    ensure!(
        Path::new(c).is_absolute() && Path::new(k).is_absolute(),
        "证书路径必须为绝对路径"
    );
    let pem = fs::read_to_string(c)?;
    let key = fs::read_to_string(k)?;
    let mut rev = json!({});
    transaction(|t| {
        for n in names {
            ensure!(rev[&n].is_null(), "重复的网站标识");
            let mut v = checked(&n, s(&expected, &n))?;
            ensure!(
                yes(&v, "httpsEnabled")
                    && ["certPath", "keyPath"]
                        .iter()
                        .any(|k| Path::new(s(&v, k)) == missing),
                "站点记录已变化，请刷新网站列表后重试"
            );
            let mut body = text(config(&n))?;
            let tls: Vec<_> = directives(&body)
                .into_iter()
                .filter(|(k, _, _)| matches!(k.as_str(), "ssl_certificate" | "ssl_certificate_key"))
                .collect();
            ensure!(
                tls.len() == 2 && tls[0].0 != tls[1].0,
                "站点配置需要手动修改，无法确定要换绑的证书和私钥"
            );
            let hosts = challenge::blocks(&body)?
                .into_iter()
                .find(|(r, _, _)| r.contains(&tls[0].2.start) && r.contains(&tls[1].2.start))
                .context("无法确认该 HTTPS 入口的域名")?
                .1;
            ensure!(!hosts.is_empty(), "无法确认该 HTTPS 入口的域名");
            cert::check_website_hosts(&pem, &key, &hosts)?;
            let managed = v["configHash"] == sha(&body);
            for (directive, old, range) in tls.into_iter().rev() {
                let (field, value) = if directive == "ssl_certificate" {
                    ("certPath", c)
                } else {
                    ("keyPath", k)
                };
                ensure!(
                    base().join("conf").join(old) == Path::new(s(&v, field)),
                    "Nginx 配置中的证书路径与站点记录不一致"
                );
                body.replace_range(range, &quote(value));
                v[field] = value.into()
            }
            if managed {
                v["configHash"] = sha(&body).into()
            }
            v["updatedAt"] = timestamp().into();
            v["certDir"] = f.get("--cert-dir").into();
            t.put(config(&n), body)?;
            save(t, &mut v)?;
            rev[n] = v["revision"].clone()
        }
        activate(false)
    })?;
    Ok(json!({"ok":true,"revisions":rev}))
}
pub(super) fn handle(cmd: &str, f: Flags) -> Result<Value> {
    match cmd {
        "create" => return create(f),
        "list" => {
            let mut list = records()?;
            for v in &mut list {
                v.as_object_mut().unwrap().remove("certExpiresAt");
                if yes(v, "httpsEnabled")
                    && let Ok(t) = cert::expiry(s(v, "certPath"))
                {
                    v["certExpiresAt"] = t.into()
                }
            }
            return Ok(json!({"websites":list}));
        }
        "probe" => {
            let t = f.req("--target")?;
            let mut p = f.get("--backend-protocol");
            if p.is_empty() && f.has("--http-target") {
                p = "http"
            }
            let addr = if f.has("--docker") {
                docker::resolve(t, f.get("--docker-network"))?.2
            } else if p.is_empty() {
                ensure!(!t.contains(','), "invalid address");
                upstream::node(t)?
            } else {
                direct(t, p)?.1
            };
            ensure!(!addr.is_empty(), "Unix 套接字没有可探测的 TCP 端口");
            return Ok(probe(&addr));
        }
        "docker-ports" => return docker::ports(f),
        "watch-docker" => return docker::watch(),
        "rewrite-paths" if f.has("--previous-root") || f.has("--expected-root") => {
            return migration::rewrite(f);
        }
        _ => {}
    }
    let _lock = nginx_lock()?;
    match cmd {
        "repair-certificate" => repair(f),
        "rewrite-paths" => transaction(|t| {
            let mut count = 0;
            for mut v in records()? {
                if read_json(path(s(&v, "name")))?["configPath"] != v["configPath"] {
                    save(t, &mut v)?;
                    count += 1
                }
            }
            Ok(json!({"ok":true,"updated":count}))
        }),
        "delete" => {
            let n = f.req("--name")?;
            check_name(n)?;
            let is_docker = path(n).try_exists()? && record(n)?["backendMode"] == "docker";
            transaction(|t| {
                for p in [config(n), path(n)] {
                    if p.try_exists()? {
                        t.delete(p)?
                    }
                }
                if pid()?.is_some() {
                    activate(false)?
                }
                Ok(())
            })?;
            if is_docker {
                remove(docker::path(n))?;
                docker::stop_unused()
            }
            Ok(json!({"ok":true}))
        }
        "config-reset" => transaction(|t| {
            let n = f.req("--name")?;
            let mut v = checked(n, f.get("--expected-revision"))?;
            let body = render(&v)?;
            challenge::snippet(t)?;
            if yes(&v, "httpEnabled") {
                t.delete(challenge::dedicated(n))?
            }
            t.put(config(n), &body)?;
            v["updatedAt"] = timestamp().into();
            v["configHash"] = sha(&body).into();
            save(t, &mut v)?;
            activate(false)?;
            Ok(
                json!({"revision":v["revision"],"name":n,"content":body,"configPath":config(n),"updatedAt":v["updatedAt"]}),
            )
        }),
        _ => bail!("unknown site-certs website command: {cmd}"),
    }
}
#[test]
fn options_boundaries() {
    assert_eq!(peers("10.0.0.4/8,10.0.0.0/8").unwrap(), ["10.0.0.0/8"]);
    assert!(peers("10.0.0.1/33").is_err());
    assert!(direct("localhost:80/path", "grpc").is_err());
    assert!(direct("a@localhost", "https").is_err());
    assert_eq!(
        direct("https://example.org/a", "https").unwrap().1,
        "example.org:443"
    );
    let mut v = json!({"name":"demo","type":"proxy","backendMode":"direct","backendProtocol":"grpc","target":"a:5000","httpEnabled":true,"httpPort":80,"domains":["a.example.org"],"nginxOptions":{"websocket":true,"hsts":true}});
    options(&mut v).unwrap();
    let b = render(&v).unwrap();
    assert!(
        b.contains("listen 80 http2;")
            && b.contains("grpc_pass")
            && !b.contains("Upgrade")
            && !b.contains("HSTS")
    )
}
