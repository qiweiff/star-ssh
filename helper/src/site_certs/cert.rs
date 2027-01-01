use super::*;
use crate::{cluster, store};
use openssl::{
    asn1::Asn1TimeRef,
    ec::{EcGroup, EcKey},
    hash::MessageDigest,
    nid::Nid,
    pkey::PKey,
    rsa::Rsa,
    stack::Stack,
    x509::{X509, X509NameBuilder, X509Req, X509ReqBuilder, extension::SubjectAlternativeName},
};
fn time(t: &Asn1TimeRef) -> Result<i64> {
    let epoch = openssl::asn1::Asn1Time::from_unix(0)?;
    let delta = epoch.diff(t)?;
    Ok(delta.days as i64 * 86400 + delta.secs as i64)
}
fn parse(p: &Path) -> Result<X509> {
    ensure!(
        p.metadata()?.is_file() && p.metadata()?.len() <= 16 << 20,
        "invalid certificate file"
    );
    Ok(X509::from_pem(&fs::read(p)?)?)
}
pub(super) fn expiry(p: &str) -> Result<i64> {
    time(parse(Path::new(p))?.not_after())
}
fn hosts(cert: &X509) -> Vec<String> {
    let mut names = vec![];
    if let Some(sans) = cert.subject_alt_names() {
        for n in sans {
            if let Some(d) = n.dnsname() {
                names.push(d.into())
            }
            if let Some(bytes) = n.ipaddress() {
                match bytes.len() {
                    4 => names.push(IpAddr::from(<[u8; 4]>::try_from(bytes).unwrap()).to_string()),
                    16 => names.push(
                        IpAddr::from(<[u8; 16]>::try_from(bytes).unwrap())
                            .to_canonical()
                            .to_string(),
                    ),
                    _ => {}
                }
            }
        }
    }
    names
}
pub fn matching_leaf(cert: &str, key: &str) -> Result<X509> {
    let leaf = X509::from_pem(cert.as_bytes())?;
    let private = PKey::private_key_from_pem_passphrase(key.as_bytes(), b"")?;
    ensure!(
        leaf.public_key()?.public_eq(&private),
        "签发的证书无效或与源站私钥不匹配"
    );
    Ok(leaf)
}
pub fn validate_pair(cert: &str, key: &str, domains: &[String]) -> Result<u64> {
    let leaf = matching_leaf(cert, key)?;
    let end = time(leaf.not_after())?;
    ensure!(
        time(leaf.not_before())? <= now() && now() < end,
        "签发的证书不在有效期内"
    );
    let names = hosts(&leaf);
    for name in domains {
        ensure!(
            names.iter().any(|n| n.eq_ignore_ascii_case(name)),
            "签发的证书缺少域名 {name}"
        )
    }
    Ok(end as u64)
}
pub(super) fn check_website_hosts(cert: &str, key: &str, domains: &[String]) -> Result<()> {
    validate_pair(cert, key, &[])?;
    let leaf = X509::from_pem(cert.as_bytes())?;
    let names = hosts(&leaf);
    for h in domains {
        let alias = h
            .split_once('.')
            .map(|(_, suffix)| format!("*.{suffix}"))
            .unwrap_or_default();
        ensure!(
            names
                .iter()
                .any(|n| n.eq_ignore_ascii_case(h) || n.eq_ignore_ascii_case(&alias)),
            "当前所选证书不覆盖域名 {h}"
        )
    }
    Ok(())
}
pub(super) fn csr(names: &[String], kind: &str) -> Result<(String, X509Req)> {
    let cn = names.first().context("missing --hosts")?;
    let key = match kind {
        "EC256" | "EC384" => {
            let group = EcGroup::from_curve_name(if kind == "EC256" {
                Nid::X9_62_PRIME256V1
            } else {
                Nid::SECP384R1
            })?;
            PKey::from_ec_key(EcKey::generate(&group)?)?
        }
        "RSA2048" | "RSA3072" | "RSA4096" => PKey::from_rsa(Rsa::generate(kind[3..].parse()?)?)?,
        _ => bail!("请选择证书密钥算法"),
    };
    let mut request = X509ReqBuilder::new()?;
    request.set_version(0)?;
    let mut dn = X509NameBuilder::new()?;
    if cn.len() <= 64 {
        dn.append_entry_by_nid(Nid::COMMONNAME, cn)?
    }
    request.set_subject_name(&dn.build())?;
    request.set_pubkey(&key)?;
    let mut sans = SubjectAlternativeName::new();
    for name in names {
        ensure!(!name.is_empty() && !name.contains('\0'), "invalid host");
        if name.parse::<IpAddr>().is_ok() {
            sans.ip(name);
        } else {
            sans.dns(name);
        }
    }
    let mut exts = Stack::new()?;
    exts.push(sans.build(&request.x509v3_context(None))?)?;
    request.add_extensions(&exts)?;
    request.sign(
        &key,
        if kind == "EC384" {
            MessageDigest::sha384()
        } else {
            MessageDigest::sha256()
        },
    )?;
    let pem = if kind.starts_with("EC") {
        key.ec_key()?.private_key_to_pem()?
    } else {
        key.rsa()?.private_key_to_pem()?
    };
    Ok((String::from_utf8(pem)?, request.build()))
}
fn file_status(path: &Path) -> Value {
    let mut v = json!({"path":path,"exists":false});
    let inspect = || -> Result<Value> {
        let info = path.metadata()?;
        ensure!(
            info.is_file() && info.len() <= 16 << 20,
            "not a regular certificate file"
        );
        let data = fs::read(path)?;
        let date = |t: i64| {
            DateTime::<Utc>::from_timestamp(t, 0)
                .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        };
        let mut result = json!({"path":path,"exists":true,"size":info.len(),"modifiedAt":date(info.mtime()),"sha256":sha(&data)});
        if let Ok(c) = X509::from_pem(&data) {
            result["notBefore"] = json!(date(time(c.not_before())?));
            result["notAfter"] = json!(date(time(c.not_after())?))
        }
        Ok(result)
    };
    match inspect() {
        Ok(v) => v,
        Err(e) => {
            if !crate::missing(&e) {
                v["errorMessage"] = e.to_string().into()
            }
            v
        }
    }
}
fn status(dir: &Path, external: Option<(&Path, &Path)>) -> Value {
    let mut v = if let Some((c, k)) = external {
        json!({"serverCert":file_status(c),"serverKey":file_status(k)})
    } else {
        json!({"serverCert":file_status(&dir.join("server.crt")),"serverKey":file_status(&dir.join("server.key")),"serverCsr":file_status(&dir.join("server.csr")),"caCert":file_status(&dir.join("ca.crt"))})
    };
    let ok = yes(&v["serverKey"], "exists")
        && yes(&v["serverCert"], "exists")
        && (external.is_some() || yes(&v["caCert"], "exists"));
    json!({"certDir":dir,"ok":ok,"files":v.take()})
}
fn check_parents(dir: &Path) -> Result<()> {
    for p in [dir.parent().context("invalid cert-dir")?, dir] {
        match p.symlink_metadata() {
            Ok(m) => ensure!(m.is_dir(), "invalid cert-dir: {}", p.display()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
// Read records through the wire schema. Older helpers omit empty fields,
// and a single malformed entry must not invalidate the entire desktop list.
#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CertRecord {
    id: String,
    name: String,
    hosts: Vec<String>,
    cert_dir: String,
    key_path: String,
    cert_path: String,
    ca_cert_path: String,
    cert_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    cluster_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    issued_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<u64>,
    issued_at: u64,
    updated_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_renew_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    renew_before_days: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    renewal_http_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    acme_staging: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    acme_ca: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    acme_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cloudflare_dns: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    settings: Option<CertSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    deploy_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_renew_attempt_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_renew_error: Option<String>,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CertSettings {
    method: String,
    key_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    acme_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dns_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    directories: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    script: Option<String>,
}

pub(super) fn parse_record(n: &str, value: Value) -> Result<Value> {
    let record: CertRecord = serde_json::from_value(value)?;
    ensure!(
        record.name == n
            && matches!(
                record.cert_type.as_str(),
                "public" | "cloudflareOrigin" | "selfSigned" | "external" | "cluster"
            ),
        "invalid certificate record"
    );
    Ok(serde_json::to_value(record)?)
}

pub fn read_cert(n: &str) -> Result<Value> {
    check_name(n)?;
    check_parents(&cert_dir(n))?;
    parse_record(n, read_json(cert_record_path(n))?)
}

#[test]
fn legacy_records_recover_missing_fields() -> Result<()> {
    let mut v = json!({"name":"t","certType":"public","settings":{"method":"dns","secret":"no"}});
    let out = parse_record("t", v.clone())?;
    assert_eq!(out["issuedAt"], 0);
    assert_eq!(out["updatedAt"], 0);
    assert_eq!(out["caCertPath"], "");
    assert_eq!(out["hosts"], json!([]));
    assert_eq!(out["settings"], json!({"method":"dns","keyType":""}));
    v["hosts"] = json!("a.test");
    assert!(parse_record("t", v.clone()).is_err());
    v["hosts"] = json!(["a.test"]);
    v["renewalHttpPort"] = json!(65536);
    assert!(parse_record("t", v).is_err());
    Ok(())
}
pub fn list_certs() -> Result<Vec<Value>> {
    let mut out = vec![];
    for p in files(root("certs"))? {
        if !p.symlink_metadata()?.is_dir() {
            continue;
        }
        if let Some(v) = p
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| read_cert(n).ok())
        {
            out.push(v)
        }
    }
    out.sort_by_key(|v| std::cmp::Reverse(v["updatedAt"].as_u64()));
    Ok(out)
}
const ORIGIN: &str = ".cloudflare-origin-token";
const DNS: &str = ".cloudflare-dns-token";
pub(super) fn credential(v: &Value) -> Option<&'static str> {
    if v["certType"] == "cloudflareOrigin" {
        Some(ORIGIN)
    } else if v["certType"] == "public" && yes(v, "cloudflareDns") {
        Some(DNS)
    } else {
        None
    }
}
pub(super) fn read_token(v: &Value) -> Result<String> {
    let path = cert_dir(s(v, "name"))
        .join(credential(v).context("未保存此签发方式的 Cloudflare API Token")?);
    let f = regular(&path).context("请先输入 Cloudflare API Token")?;
    ensure!(
        f.metadata()?.mode() & 0o777 == 0o600,
        "Cloudflare Token 文件权限错误"
    );
    let mut raw = String::new();
    f.take(1025).read_to_string(&mut raw)?;
    accounts::token(&raw)
}
pub(super) fn stdin_token(f: Flags) -> Result<String> {
    if !f.has("--cloudflare-token-stdin") {
        return Ok(String::new());
    }
    let mut buf = String::new();
    io::stdin().take(1025).read_to_string(&mut buf)?;
    accounts::token(&buf)
}
pub(super) fn publish(t: &mut Changes, v: &Value, token: &str) -> Result<()> {
    let name = s(v, "name");
    check_name(name)?;
    let dir = cert_dir(name);
    check_parents(&dir)?;
    for filename in [ORIGIN, DNS] {
        let path = dir.join(filename);
        if yes(v, "autoRenewEnabled") && credential(v) == Some(filename) {
            t.put(path, accounts::token(token)?)?
        } else if path.try_exists()? {
            t.delete(path)?
        }
    }
    t.put(cert_record_path(name), serde_json::to_vec_pretty(v)?)
}
pub fn deploy(v: &Value, cert: &str, key: &str, token: &str) -> Result<()> {
    let _lock = nginx_lock()?;
    let dir = cert_dir(s(v, "name"));
    check_parents(&dir)?;
    ensure!(v["certDir"] == json!(dir), "invalid certificate directory");
    transaction(|t| {
        t.stage_certificate(&dir)?;
        t.put(dir.join("server.crt"), cert)?;
        t.put(dir.join("server.key"), key)?;
        if v["certType"] == "public" {
            t.put(dir.join("ca.crt"), cert)?
        }
        publish(t, v, token)?;
        if nginx::pid()?.is_some() {
            nginx::activate(false)?
        }
        Ok(())
    })
}
pub(super) fn base(n: &str, kind: &str, hosts: &[String]) -> Value {
    let dir = cert_dir(n);
    json!({"name":n,"id":n,"hosts":hosts,"certDir":dir,"certPath":dir.join("server.crt"),"keyPath":dir.join("server.key"),"caCertPath":dir.join("ca.crt"),"certType":kind,"issuedAt":now(),"updatedAt":now()})
}
fn save(n: &str, f: Flags, external: bool) -> Result<Value> {
    let _lock = lock_certificate_files()?;
    let v = if external {
        let c = Path::new(f.req("--cert-path")?);
        let k = Path::new(f.req("--key-path")?);
        ensure!(
            c.is_absolute() && k.is_absolute(),
            "certificate and private key paths must be absolute"
        );
        let mut errors = vec![];
        for (name, path) in [("certificate", c), ("private key", k)] {
            match path.metadata() {
                Ok(m) if m.is_file() => {}
                Ok(_) => errors.push(format!(
                    "{name} {}: path is a directory or special file",
                    path.display()
                )),
                Err(e) => errors.push(format!("{name} {}: {e}", path.display())),
            }
        }
        ensure!(errors.is_empty(), "{}", errors.join("; "));
        let cert = parse(c)?;
        let mut names = hosts(&cert);
        if names.is_empty()
            && let Some(entry) = cert.subject_name().entries_by_nid(Nid::COMMONNAME).next()
        {
            names.push(entry.data().to_string()?)
        }
        cluster::check_source_references(n)?;
        store::check_xray_certificate_references(&cert_dir(n))?;
        json!({"name":n,"id":n,"hosts":names,"certType":"external","certPath":c,"keyPath":k,"certDir":c.parent(),"caCertPath":"","issuedAt":now(),"updatedAt":now(),"expiresAt":time(cert.not_after())?})
    } else {
        let kind = f.req("--cert-type")?;
        let names = f.list("--hosts");
        ensure!(
            !names.is_empty() && matches!(kind, "public" | "selfSigned" | "cloudflareOrigin"),
            "invalid certificate type or hosts"
        );
        let mut v = base(n, kind, &names);
        let old = read_cert(n).unwrap_or_default();
        for (k, flag) in [
            ("issuedAt", "--issued-at"),
            ("updatedAt", "--updated-at"),
            ("expiresAt", "--expires-at"),
            ("renewBeforeDays", "--renew-before-days"),
            ("renewalHttpPort", "--renewal-http-port"),
        ] {
            let value = match f.get(flag) {
                "" | "0" => 0,
                x => x.parse::<u64>()?,
            };
            if k.starts_with("renew") {
                ensure!(value <= 65535, "invalid {flag}")
            }
            if value > 0 {
                v[k] = value.into()
            } else if !old[k].is_null() && (k == "issuedAt" || k.starts_with("renew")) {
                v[k] = old[k].clone()
            }
        }
        if f.has("--auto-renew") {
            v["autoRenewEnabled"] = true.into()
        }
        if f.has("--staging") {
            v["acmeStaging"] = true.into()
        }
        v
    };
    transaction(|t| publish(t, &v, ""))?;
    Ok(v)
}
fn delete_record(n: &str) -> Result<()> {
    check_parents(&cert_dir(n))?;
    for file in [ORIGIN, DNS, "record.json"] {
        remove(cert_dir(n).join(file))?
    }
    Ok(())
}
fn delete(cmd: &str, f: Flags) -> Result<Value> {
    let _lock = lock_certificate_files()?;
    let n = if cmd == "delete" {
        let p = Path::new(f.req("--cert-dir")?);
        let n = p
            .file_name()
            .and_then(|n| n.to_str())
            .context("invalid cert-dir")?;
        ensure!(p == cert_dir(n), "cert-dir is outside managed cert root");
        n
    } else {
        f.req("--name")?
    };
    check_name(n)?;
    let dir = cert_dir(n);
    check_parents(&dir)?;
    cluster::check_source_references(n)?;
    let _nginx = nginx_lock()?;
    store::check_xray_certificate_references(&dir)?;
    match cmd {
        "record-delete" => {
            ensure!(
                !read_cert(n).is_ok_and(|v| v["certType"] == "cluster"),
                "请先停止分发，再同时删除集群副本的文件和记录"
            );
            delete_record(n)?;
            Ok(json!({"ok":true}))
        }
        "external-delete" => {
            let v = read_cert(n)?;
            let c = f.req("--cert-path")?;
            let k = f.req("--key-path")?;
            ensure!(
                v["certType"] == "external" && v["certPath"] == c && v["keyPath"] == k,
                "证书文件路径已变化，请刷新证书列表后重试"
            );
            let (c, k) = (Path::new(c), Path::new(k));
            nginx::check_references(None, &[c, k])?;
            store::check_xray_external_certificate_files(&[c, k])?;
            for path in [c, k] {
                ensure!(path.is_absolute(), "invalid certificate file");
                match path.symlink_metadata() {
                    Ok(m) => ensure!(m.is_file() || m.is_symlink(), "无法作为证书文件删除"),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
            }
            remove(c)?;
            remove(k)?;
            delete_record(n)?;
            Ok(status(c.parent().context("invalid path")?, Some((c, k))))
        }
        _ => {
            nginx::check_references(Some(&dir), &[])?;
            if dir.try_exists()? {
                ensure!(
                    dir.symlink_metadata()?.is_dir() && root("certs").symlink_metadata()?.is_dir(),
                    "invalid cert-dir"
                );
                fs::remove_dir_all(&dir)?
            }
            Ok(status(&dir, None))
        }
    }
}
pub(super) fn handle(cmd: &str, f: Flags) -> Result<Value> {
    match cmd {
        "list" => {
            let records = list_certs()?;
            for r in &records {
                if r["certType"] == "public"
                    && !yes(r, "cloudflareDns")
                    && let (Some(p), Ok(domains)) = (
                        r["renewalHttpPort"]
                            .as_u64()
                            .filter(|p| (1..=65535).contains(p)),
                        strings(&r["hosts"]),
                    )
                {
                    let _ = challenge::configure(s(r, "name"), &domains, p as u16, false, true);
                }
            }
            Ok(json!({"records":records}))
        }
        "accounts" => accounts::handle(f.req("--action")?),
        "csr-gen" => {
            let n = sanitize_name(f.req("--name")?);
            let hosts = f.list("--hosts");
            let dir = cert_dir(&n);
            check_parents(&dir)?;
            let (key, req) = csr(&hosts, "EC256")?;
            let pem = String::from_utf8(req.to_pem()?)?;
            let _lock = lock_certificate_files()?;
            transaction(|t| {
                t.put(dir.join("server.key"), key)?;
                t.put(dir.join("server.csr"), &pem)
            })?;
            Ok(
                json!({"certDir":dir,"keyPath":dir.join("server.key"),"csrPath":dir.join("server.csr"),"hosts":hosts,"csrPem":pem}),
            )
        }
        "status" => {
            if f.has("--cert-path") || f.has("--key-path") {
                let c = Path::new(f.req("--cert-path")?);
                Ok(status(
                    c.parent().unwrap_or(Path::new(".")),
                    Some((c, Path::new(f.req("--key-path")?))),
                ))
            } else {
                Ok(status(Path::new(f.req("--cert-dir")?), None))
            }
        }
        "record-save" | "external-save" => {
            let n = sanitize_name(f.req("--name")?);
            let v = save(&n, f, cmd == "external-save")?;
            if cmd == "record-save" {
                cluster::notify_cert(&n)
            }
            Ok(v)
        }
        "record-delete" | "external-delete" | "delete" => delete(cmd, f),
        "challenge-config" | "challenge-set" | "challenge-clear" => challenge::handle(cmd, f),
        "issue-managed"
        | "issue-public"
        | "issue-origin"
        | "issue-dns"
        | "renew"
        | "renew-due"
        | "auto-renew-save"
        | "auto-renew-install"
        | "cloudflare-token-verify" => acme::handle(cmd, f),
        _ => bail!("unknown site-certs cert command: {cmd}"),
    }
}
#[test]
fn certificate_requests() -> Result<()> {
    for kind in ["EC256", "EC384", "RSA2048"] {
        let (pem, req) = csr(&["a.test".into(), "::1".into(), "127.0.0.1".into()], kind)?;
        let key = PKey::private_key_from_pem(pem.as_bytes())?;
        assert!(req.verify(&key)?);
        assert_eq!(req.extensions()?.len(), 1)
    }
    assert!(csr(&["test".into()], "EC128").is_err());
    assert!(csr(&[], "EC256").is_err());
    Ok(())
}

#[test]
fn certificate_parents_must_be_real_directories() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let p = temp.path();
    check_parents(&p.join("certs/missing"))?;
    std::os::unix::fs::symlink(p, p.join("certs"))?;
    assert!(check_parents(&p.join("certs/missing")).is_err());
    remove(p.join("certs"))?;
    mkdir(p.join("certs"))?;
    std::os::unix::fs::symlink(p, p.join("certs/alias"))?;
    assert!(check_parents(&p.join("certs/alias")).is_err());
    Ok(())
}
