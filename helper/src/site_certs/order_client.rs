//! ACME v2 order state. Only server-supplied URLs are persisted. The exact CSR
//! and private key reach disk before finalize, so a lost response is recoverable.
use super::*;
use acme::progress;
use openssl::{
    bn::BigNumContext,
    ec::{EcGroup, EcKey},
    ecdsa::EcdsaSig,
    hash::MessageDigest,
    nid::Nid,
    pkey::{PKey, Private},
    sign::Signer,
};
use reqwest::blocking::{Client, Response};

fn transient_order_error(error: &anyhow::Error) -> bool {
    let Some(request) = error.downcast_ref::<reqwest::Error>() else {
        return false;
    };
    if request.is_timeout() || request.is_connect() {
        return true;
    }
    if !request.is_request() {
        return false;
    }
    error.chain().any(|cause| {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return matches!(
                io.kind(),
                std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::UnexpectedEof
            );
        }
        // hyper reports an EOF before response headers without an io::Error.
        cause
            .to_string()
            .contains("connection closed before message completed")
    })
}

pub(super) fn directory(ca: &str, staging: bool, profile: &Value) -> Result<String> {
    Ok(match (ca, staging) {
        ("letsencrypt", false) => "https://acme-v02.api.letsencrypt.org/directory",
        ("letsencrypt", true) => "https://acme-staging-v02.api.letsencrypt.org/directory",
        ("buypass", false) => "https://api.buypass.com/acme/directory",
        ("buypass", true) => "https://api.test4.buypass.no/acme/directory",
        ("zerossl", false) => "https://acme.zerossl.com/v2/DV90",
        ("litessl", false) => "https://acme.litessl.com/acme/v2/directory",
        ("custom", false) => s(profile, "directoryUrl"),
        (_, true) => bail!("{ca} does not provide a staging ACME environment"),
        _ => bail!("请选择证书颁发机构或检查测试环境设置"),
    }
    .into())
}
pub(super) fn journal(n: &str) -> PathBuf {
    root("acme").join(format!("finalizing/{n}.json"))
}
pub(super) fn manual(n: &str) -> PathBuf {
    root("acme").join(format!("manual/{n}.json"))
}
fn digest_or(p: PathBuf, default: &str) -> Result<String> {
    if p.try_exists()? {
        Ok(sha(read(p)?))
    } else {
        Ok(default.into())
    }
}
fn b64(b: impl AsRef<[u8]>) -> String {
    URL_SAFE_NO_PAD.encode(b)
}
fn jwk(key: &EcKey<Private>) -> Result<Value> {
    use openssl::ec::PointConversionForm;
    let mut ctx = BigNumContext::new()?;
    let bytes =
        key.public_key()
            .to_bytes(key.group(), PointConversionForm::UNCOMPRESSED, &mut ctx)?;
    ensure!(bytes.len() == 65, "ACME 账户密钥格式无效");
    Ok(json!({"crv":"P-256","kty":"EC","x":b64(&bytes[1..33]),"y":b64(&bytes[33..])}))
}
pub(super) fn mac(key: &[u8], data: &str) -> Result<Vec<u8>> {
    let key = PKey::hmac(key)?;
    let mut signer = Signer::new(MessageDigest::sha256(), &key)?;
    Ok(signer.sign_oneshot_to_vec(data.as_bytes())?)
}
fn binding(kid: &str, mac_key: &str, url: &str, jwk: &Value) -> Result<Value> {
    let secret = accounts::eab(kid, mac_key)?;
    ensure!(!secret.is_empty(), "缺少 EAB 凭据");
    let protected = b64(json!({"alg":"HS256","kid":kid,"url":url}).to_string());
    let payload = b64(jwk.to_string());
    Ok(
        json!({"protected":protected,"payload":payload,"signature":b64(mac(&secret,&format!("{protected}.{payload}"))?)}),
    )
}
fn signed(key: &EcKey<Private>, header: &Value, payload: &str) -> Result<Value> {
    let protected = b64(header.to_string());
    let payload = b64(payload);
    let digest = Sha256::digest(format!("{protected}.{payload}").as_bytes());
    let sig = EcdsaSig::sign(&digest, key)?;
    let mut raw = sig.r().to_vec_padded(32)?;
    raw.extend(sig.s().to_vec_padded(32)?);
    Ok(json!({"protected":protected,"payload":payload,"signature":b64(raw)}))
}
fn header(r: &Response, k: &str) -> String {
    r.headers()
        .get(k)
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default()
        .to_owned()
}
fn json_response(r: Response) -> Result<Value> {
    Ok(serde_json::from_reader(r.take(1 << 20))?)
}
fn validate_url(url: &str) -> Result<&str> {
    let addr = url::Url::parse(url)?;
    ensure!(
        addr.scheme() == "https"
            && addr.host().is_some()
            && addr.username().is_empty()
            && addr.password().is_none(),
        "无效的 ACME 接入点"
    );
    Ok(url)
}
// Public HTTP-01 endpoints may redirect (typically HTTP to HTTPS). Keep
// this client separate so an ACME POST can never follow a redirect.
fn public_challenge(url: &str) -> Result<Response> {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        let next = attempt.url();
        if attempt.previous().len() > 10
            || !matches!(next.scheme(), "http" | "https")
            || !next.username().is_empty()
            || next.password().is_some()
        {
            return attempt.error("ACME 验证地址重定向无效或次数过多");
        }
        attempt.follow()
    });
    Ok(Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(policy)
        .build()?
        .get(url)
        .send()?)
}
pub(super) struct Account {
    http: Client,
    directory: String,
    endpoints: Value,
    key: EcKey<Private>,
    jwk: Value,
    kid: String,
    nonce: String,
    deadline: dns::Deadline,
}
impl Account {
    pub(super) fn open(
        http: Client,
        r: &Value,
        profile: &Value,
        directory: String,
    ) -> Result<Self> {
        let deadline = dns::Deadline::new(Duration::from_secs(540));
        progress("reach-acme", "连接证书颁发机构", s(r, "acmeCa"));
        let endpoints = json_response(
            http.get(validate_url(&directory)?)
                .send()?
                .error_for_status()?,
        )?;
        let id = s(profile, "id");
        let ca = s(r, "acmeCa");
        let name = if !id.is_empty() {
            format!("profile-{id}.json")
        } else if yes(r, "acmeStaging") {
            format!("{ca}-staging-account.json")
        } else {
            format!("{ca}-account.json")
        };
        let path = root("acme").join("accounts").join(name);
        progress("register-account", "准备 ACME 账户", ca);
        let (key, kid) = if path.try_exists()? {
            ensure!(
                path.symlink_metadata()?.mode() & 0o077 == 0,
                "ACME 账户文件权限错误"
            );
            let v = read_json(&path)?;
            let k =
                PKey::private_key_from_pem_passphrase(s(&v, "keyPem").as_bytes(), b"")?.ec_key()?;
            (k, s(&v, "uri").to_string())
        } else {
            let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1)?;
            (EcKey::generate(&group)?, String::new())
        };
        let mut a = Self {
            http,
            directory,
            endpoints,
            jwk: jwk(&key)?,
            key,
            kid,
            nonce: String::new(),
            deadline,
        };
        if a.kid.is_empty() {
            let url = s(&a.endpoints, "newAccount").to_string();
            let email = s(profile, "email");
            let mut body = json!({"termsOfServiceAgreed":true});
            if !email.is_empty() {
                body["contact"] = json!([format!("mailto:{email}")])
            } else {
                ensure!(!matches!(ca, "litessl" | "buypass"), "请输入 ACME 联系邮箱")
            }
            let kid = s(profile, "eabKid");
            let secret = s(profile, "eabHmac");
            if !kid.is_empty() || !secret.is_empty() {
                body["externalAccountBinding"] = binding(kid, secret, &url, &a.jwk)?
            } else if ca == "zerossl" {
                ensure!(
                    !email.trim().is_empty(),
                    "自动申请 ZeroSSL EAB 需要联系邮箱"
                );
                let data = json_response(
                    a.http
                        .post("https://api.zerossl.com/acme/eab-credentials-email")
                        .timeout(a.deadline.timeout(Duration::from_secs(30))?)
                        .form(&[("email", email)])
                        .send()?
                        .error_for_status()?,
                )?;
                body["externalAccountBinding"] =
                    binding(s(&data, "eab_kid"), s(&data, "eab_hmac_key"), &url, &a.jwk)?
            } else {
                ensure!(ca != "litessl", "LiteSSL 需要 EAB 凭据")
            }
            let reply = a.post(&url, Some(body))?;
            a.kid = header(&reply, "location");
            ensure!(!a.kid.is_empty(), "ACME 未返回账户地址");
            write_json(
                &path,
                &json!({"uri":a.kid,"keyPem":String::from_utf8(a.key.private_key_to_pem()?)?}),
            )?;
        }
        Ok(a)
    }
    fn post(&mut self, url: &str, body: Option<Value>) -> Result<Response> {
        validate_url(url)?;
        let payload = body.as_ref().map_or_else(String::new, Value::to_string);
        for _ in 0..4 {
            if self.nonce.is_empty() {
                let resp = self
                    .http
                    .head(validate_url(s(&self.endpoints, "newNonce"))?)
                    .timeout(self.deadline.timeout(Duration::from_secs(30))?)
                    .send()?
                    .error_for_status()?;
                self.nonce = header(&resp, "replay-nonce");
                ensure!(!self.nonce.is_empty(), "ACME 未返回 nonce");
            }
            let mut hdr = json!({"alg":"ES256","url":url,"nonce":std::mem::take(&mut self.nonce)});
            if self.kid.is_empty() {
                hdr["jwk"] = self.jwk.clone()
            } else {
                hdr["kid"] = self.kid.clone().into()
            }
            let data = signed(&self.key, &hdr, &payload)?;
            let response = self
                .http
                .post(url)
                .timeout(self.deadline.timeout(Duration::from_secs(30))?)
                .header("Content-Type", "application/jose+json")
                .body(data.to_string())
                .send()?;
            self.nonce = header(&response, "replay-nonce");
            let status = response.status();
            if status.is_success() {
                return Ok(response);
            }
            let problem = json_response(response).unwrap_or_default();
            if s(&problem, "type").ends_with(":badNonce") {
                continue;
            }
            if status.as_u16() == 429 || s(&problem, "type").ends_with(":rateLimited") {
                let hint = match self.directory.as_str() {
                    "https://acme-v02.api.letsencrypt.org/directory" => "，或改选 ZeroSSL",
                    "https://acme.zerossl.com/v2/DV90" => "，或改选 Let's Encrypt",
                    _ => "",
                };
                bail!("ACME 申请次数已达到限制，请稍后再试{hint}")
            }
            bail!(
                "ACME {status}: {}",
                s(&problem, "detail").chars().take(500).collect::<String>()
            )
        }
        bail!("ACME nonce 无效")
    }
    fn get(&mut self, url: &str) -> Result<Value> {
        json_response(self.post(url, None)?)
    }
    fn wait(&mut self, url: &str, ready: bool, journal: Option<&Path>) -> Result<Value> {
        loop {
            let reply = self.post(url, None)?;
            let delay = header(&reply, "retry-after")
                .parse::<u64>()
                .unwrap_or(2)
                .clamp(1, 15);
            let v = json_response(reply)?;
            match s(&v, "status") {
                "valid" => return Ok(v),
                "ready" if ready => return Ok(v),
                "processing" | "pending" | "ready" => {
                    self.deadline.pause(Duration::from_secs(delay))?
                }
                "invalid" => {
                    if let Some(path) = journal {
                        remove(path)?
                    }
                    bail!("ACME 验证失败：{}", s(&v["error"], "detail"))
                }
                _ => bail!("ACME 订单状态无效"),
            }
        }
    }
    fn authorize(
        &mut self,
        r: &mut Value,
        order: &Value,
        dns: &Value,
        uri: &str,
        manual_id: &str,
    ) -> Result<bool> {
        let method = s(&r["settings"], "method").to_string();
        let n = s(r, "name").to_string();
        let hosts = strings(&r["hosts"])?;
        let jwk_hash = b64(Sha256::digest(self.jwk.to_string().as_bytes()));
        let mut pending = vec![];
        let mut items = vec![];
        for auth_url in strings(&order["authorizations"])? {
            let auth = self.get(&auth_url)?;
            if auth["status"] == "valid" {
                continue;
            }
            let name = s(&auth["identifier"], "value")
                .trim_start_matches("*.")
                .to_ascii_lowercase();
            ensure!(
                auth["status"] == "pending"
                    && hosts
                        .iter()
                        .any(|h| h == &name || (method != "http" && h == &format!("*.{name}"))),
                "ACME 授权域名与申请不匹配或已失效"
            );
            let kind = if method == "http" {
                "http-01"
            } else {
                "dns-01"
            };
            let ch = auth["challenges"]
                .as_array()
                .and_then(|list| list.iter().find(|c| c["type"] == kind))
                .context("ACME 缺少验证方式")?;
            let token = s(ch, "token");
            ensure!(
                !token.is_empty()
                    && token
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c)),
                "invalid challenge token"
            );
            let key_auth = format!("{token}.{jwk_hash}");
            pending.push((auth_url, s(ch, "url").to_owned()));
            if method == "http" {
                progress("write-challenge", "写入验证文件", &name);
                challenge::set(&n, token, Some(key_auth.as_bytes()))?;
                let auth_result = (|| {
                    let port = port(&r["renewalHttpPort"].to_string())?;
                    let host = if name.parse::<std::net::Ipv6Addr>().is_ok() {
                        format!("[{name}]")
                    } else {
                        name.clone()
                    };
                    let local = format!("127.0.0.1:{port}");
                    for (addr, phase, title, public) in [
                        (local.as_str(), "verify-local", "本机验证预检", false),
                        (host.as_str(), "verify-public", "公网验证预检", true),
                    ] {
                        progress(phase, title, &name);
                        let url = format!("http://{addr}/.well-known/acme-challenge/{token}");
                        let mut text = String::new();
                        let resp = if public {
                            public_challenge(&url)?
                        } else {
                            self.http
                                .get(url)
                                .header("Host", &host)
                                .timeout(Duration::from_secs(8))
                                .send()?
                        };
                        let status = resp.status();
                        resp.take(8192).read_to_string(&mut text)?;
                        ensure!(
                            status.as_u16() == 200 && text.trim() == key_auth,
                            "{title}失败（{status}），请检查 {host} 的端口、域名解析和 Nginx 转发规则"
                        );
                    }
                    self.submit(&pending)
                })();
                let _ = challenge::set(&n, token, None);
                auth_result?;
                pending.clear();
            } else {
                items.push((
                    format!("_acme-challenge.{name}"),
                    b64(Sha256::digest(key_auth.as_bytes())),
                ));
            }
        }
        if pending.is_empty() {
            return Ok(true);
        }
        if method == "manual" && manual_id.is_empty() {
            let id = random_id();
            let limit = Utc::now() + chrono::Duration::hours(24);
            let expiry = s(order, "expires")
                .parse::<DateTime<Utc>>()
                .map_or(limit, |t| t.min(limit));
            let revision = digest_or(cert_record_path(&n), "missing")?;
            write_json(
                manual(&n),
                &json!({"ID":id,"URI":uri,"CA":r["acmeCa"],"AccountID":s(&r["settings"],"acmeAccountId"),"Domains":r["hosts"],"Revision":revision,"Expires":expiry.to_rfc3339()}),
            )?;
            r["manual"] = json!({"orderId":id,"records":items.iter().map(|(name,value)|json!({"name":name,"value":value})).collect::<Vec<_>>()});
            return Ok(false);
        }
        if method == "manual" {
            progress("wait-dns", "检查 TXT 记录", "正在查询域名解析结果");
            dns::authorize_manual(&items, self.deadline.clone(), || self.submit(&pending))?
        } else {
            let http = self.http.clone();
            if let Some(warning) =
                dns::authorize(&http, dns, &items, self.deadline.clone(), || {
                    self.submit(&pending)
                })?
            {
                r["deployError"] = warning.into()
            }
        }
        Ok(true)
    }
    fn submit(&mut self, pending: &[(String, String)]) -> Result<()> {
        progress("submit-challenge", "提交验证请求", "正在通知证书颁发机构");
        for (_, url) in pending {
            self.post(url, Some(json!({})))?;
        }
        progress("wait-auth", "等待验证结果", "正在查询授权状态");
        for (url, _) in pending {
            self.wait(url, false, None)?;
        }
        Ok(())
    }
    pub(super) fn obtain(
        &mut self,
        r: &mut Value,
        dns: &Value,
        id: &str,
        cluster: &str,
    ) -> Result<Option<(String, String)>> {
        let n = s(r, "name").to_string();
        let path = journal(&n);
        let settings = r["settings"].clone();
        let previous = digest_or(cert_dir(&n).join("server.crt"), "")?;
        let expected = json!({"Account":self.kid,"Directory":self.directory,"Method":settings["method"],"KeyType":settings["keyType"],"Hosts":r["hosts"],"Previous":previous,"Issued":"","DNSProfile":s(&settings,"dnsAccountId"),"ACMEProfile":s(&settings,"acmeAccountId"),"ClusterID":cluster});
        let mut log = if path.try_exists()? {
            let saved = read_json(&path)?;
            ensure!(
                path.symlink_metadata()?.mode() & 0o077 == 0
                    && !s(&saved, "PrivateKey").is_empty()
                    && !s(&saved, "CSR").is_empty()
                    && !s(&saved, "Order").is_empty(),
                "上次签发记录不可用，已暂停重复申请"
            );
            if !previous.is_empty()
                && saved["Issued"] == previous
                && read_cert(&n).is_ok_and(|v| {
                    v["issuedDigest"] == previous
                        && v["certType"] == "public"
                        && v["hosts"] == saved["Hosts"]
                })
                && text(cert_dir(&n).join("server.key"))? == s(&saved, "PrivateKey")
            {
                remove(&path)?;
                expected
            } else {
                ensure!(
                    compatible(&saved, &expected),
                    "有待确认的签发结果，请先使用原账户、域名和密钥算法恢复订单"
                );
                saved
            }
        } else {
            expected
        };
        if log["Order"].is_null() {
            progress("create-order", "创建证书订单", &n);
            let (order, uri) = if id.is_empty() {
                let ids:Vec<_>=strings(&r["hosts"])?.iter().map(|h|json!({"type":if h.parse::<IpAddr>().is_ok(){"ip"}else{"dns"},"value":h})).collect();
                let endpoint = s(&self.endpoints, "newOrder").to_owned();
                // Retry temporary transport errors on newOrder only. Finalize
                // is resumed from the journal with the original CSR instead.
                let mut attempt = 1;
                let reply = loop {
                    match self.post(&endpoint, Some(json!({"identifiers":ids}))) {
                        Ok(reply) => break reply,
                        Err(e) if attempt < 3 && transient_order_error(&e) => {
                            attempt += 1;
                            progress(
                                "create-order",
                                "创建证书订单",
                                &format!("连接中断，正在第 {attempt}/3 次尝试"),
                            );
                            self.deadline.pause(Duration::from_secs(2))?
                        }
                        Err(e) => return Err(e),
                    }
                };
                let uri = header(&reply, "location");
                validate_url(&uri)?;
                (json_response(reply)?, uri)
            } else {
                let m = read_json(manual(&n))?;
                ensure!(
                    m["ID"] == id
                        && m["CA"] == r["acmeCa"]
                        && m["AccountID"] == s(&settings, "acmeAccountId")
                        && m["Domains"] == r["hosts"]
                        && m["Revision"] == digest_or(cert_record_path(&n), "missing")?
                        && s(&m, "Expires").parse::<DateTime<Utc>>()? > Utc::now(),
                    "验证信息已过期或申请内容已改变，请重新获取 TXT 记录"
                );
                let uri = s(&m, "URI");
                (self.get(uri)?, uri.to_owned())
            };
            ensure!(
                matches!(s(&order, "status"), "pending" | "ready"),
                "订单已失效，请重新申请"
            );
            if order["status"] == "pending" && !self.authorize(r, &order, dns, &uri, id)? {
                return Ok(None);
            }
            log["Order"] = uri.into();
        }
        progress("wait-order", "核对签发状态", "正在查询原 ACME 订单");
        let uri = s(&log, "Order").to_owned();
        let mut order = self.wait(&uri, true, Some(&path))?;
        progress("finalize", "签发并下载证书", "提交原订单的证书签名请求");
        if order["status"] == "ready" {
            if log["PrivateKey"].is_null() {
                let (key, csr) = cert::csr(&strings(&r["hosts"])?, s(&settings, "keyType"))?;
                log["PrivateKey"] = key.into();
                log["CSR"] = STANDARD.encode(csr.to_der()?).into();
                write_json(&path, &log)?;
            }
            let encoded = b64(STANDARD.decode(s(&log, "CSR"))?);
            self.post(s(&order, "finalize"), Some(json!({"csr":encoded})))?;
            order = self.wait(&uri, false, Some(&path))?;
        }
        let key = s(&log, "PrivateKey").to_owned();
        ensure!(!key.is_empty(), "订单已签发，缺少原私钥");
        let mut cert = String::new();
        self.post(s(&order, "certificate"), None)?
            .take(2 << 20)
            .read_to_string(&mut cert)?;
        validate_pair(&cert, &key, &strings(&r["hosts"])?)?;
        log["Issued"] = sha(&cert).into();
        r["issuedDigest"] = log["Issued"].clone();
        write_json(path, &log)?;
        Ok(Some((cert, key)))
    }
}
fn compatible(saved: &Value, new: &Value) -> bool {
    [
        "Account",
        "Directory",
        "KeyType",
        "Method",
        "ACMEProfile",
        "DNSProfile",
        "Hosts",
    ]
    .iter()
    .all(|k| saved[*k] == new[*k])
        && (new["ClusterID"] == "" || saved["ClusterID"] == new["ClusterID"])
        && (saved["Previous"] == new["Previous"]
            || (saved["Issued"] != "" && saved["Issued"] == new["Previous"]))
}
#[test]
fn only_public_preflight_follows_redirects() -> Result<()> {
    use std::io::{BufRead, BufReader};
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let url = format!(
        "http://{}/.well-known/acme-challenge/test",
        listener.local_addr()?
    );
    let server = std::thread::spawn(move || -> Result<()> {
        for path in [
            "/.well-known/acme-challenge/test",
            "/.well-known/acme-challenge/test",
            "/verified",
        ] {
            let (mut socket, _) = listener.accept()?;
            socket.set_read_timeout(Some(Duration::from_secs(4)))?;
            let mut lines = BufReader::new(&socket).lines();
            assert_eq!(lines.next().unwrap()?, format!("GET {path} HTTP/1.1"));
            for line in lines {
                if line?.is_empty() {
                    break;
                }
            }
            if path == "/verified" {
                socket.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nproof",
                )?;
            } else {
                socket.write_all(b"HTTP/1.1 301 Moved Permanently\r\nLocation: /verified\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")?;
            }
        }
        Ok(())
    });
    assert_eq!(acme::client()?.get(&url).send()?.status(), 301);
    let response = public_challenge(&url)?;
    assert_eq!(response.status(), 200);
    assert_eq!(response.text()?, "proof");
    server.join().unwrap()?;
    Ok(())
}
#[test]
fn signed_order() -> Result<()> {
    let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1)?;
    let key = EcKey::generate(&group)?;
    let jwk = jwk(&key)?;
    let msg = signed(&key, &json!({"jwk":jwk,"nonce":"test"}), "")?;
    assert_eq!(msg["payload"], "");
    assert_eq!(URL_SAFE_NO_PAD.decode(s(&msg, "signature"))?.len(), 64);
    assert!(validate_url("http://example.org").is_err());
    assert!(validate_url("https://test:pwd@localhost").is_err());
    let old = json!({"ClusterID":"one","Previous":"a","Issued":"b"});
    assert!(compatible(&old, &json!({"ClusterID":"","Previous":"b"})));
    assert!(!compatible(
        &old,
        &json!({"ClusterID":"two","Previous":"b"})
    ));
    Ok(())
}
