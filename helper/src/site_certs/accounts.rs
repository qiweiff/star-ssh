use super::*;
pub(super) fn token(value: &str) -> Result<String> {
    let t = value.trim();
    ensure!(
        value.len() <= 1024 && !t.is_empty() && !t.contains(char::is_whitespace),
        "请输入有效的 Cloudflare API Token"
    );
    Ok(t.into())
}
fn profiles() -> PathBuf {
    root("acme").join("profiles")
}
pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
fn fields(source: &Value, keys: &[&str]) -> Value {
    let mut v = json!({});
    for key in keys {
        let x = s(source, key);
        if !x.is_empty() {
            v[*key] = x.into()
        }
    }
    v
}
const PUBLIC: &[&str] = &[
    "id",
    "kind",
    "name",
    "provider",
    "email",
    "directoryUrl",
    "region",
    "zone",
];
pub(super) fn eab(kid: &str, secret: &str) -> Result<Vec<u8>> {
    ensure!(
        kid.is_empty() == secret.is_empty(),
        "请输入完整的 EAB KID 和 HMAC"
    );
    let value = secret.trim_end_matches('=');
    let bytes = URL_SAFE_NO_PAD
        .decode(value)
        .or_else(|_| STANDARD.decode(secret))
        .context("无效的 EAB HMAC")?;
    ensure!(kid.is_empty() || !bytes.is_empty(), "无效的 EAB HMAC");
    Ok(bytes)
}
fn validate(a: &Value) -> Result<Value> {
    let mut v = fields(a, &["id", "kind", "provider"]);
    let name = s(a, "name").trim();
    ensure!(
        !name.is_empty() && name.len() <= 128 && !name.contains(['\r', '\n']),
        "请填写有效的账户名称"
    );
    v["name"] = name.into();
    let provider = s(a, "provider");
    match s(a, "kind") {
        "acme" => {
            ensure!(
                matches!(provider, "custom" | "letsencrypt" | "zerossl"),
                "不支持的证书颁发机构"
            );
            ensure!(
                Regex::new(r"^[^\s@<>]+@[^\s@<>]+$")?.is_match(s(a, "email")),
                "请填写有效的 ACME 联系邮箱"
            );
            v["email"] = a["email"].clone();
            if provider == "custom" {
                let u = url::Url::parse(s(a, "directoryUrl"))?;
                ensure!(
                    u.scheme() == "https"
                        && u.host().is_some()
                        && u.username().is_empty()
                        && u.password().is_none()
                        && u.query().is_none()
                        && u.fragment().is_none(),
                    "请输入不含凭据和查询参数的 HTTPS ACME 目录地址"
                );
                v["directoryUrl"] = a["directoryUrl"].clone()
            }
            eab(s(a, "eabKid"), s(a, "eabHmac"))?;
            if !s(a, "eabKid").is_empty() {
                v["eabKid"] = a["eabKid"].clone();
                v["eabHmac"] = a["eabHmac"].clone()
            }
        }
        "dns" => {
            let region = s(a, "region");
            let zone = s(a, "zone");
            match provider {
                "cloudflare" => v["secret"] = token(s(a, "secret"))?.into(),
                "alidns" | "esa" | "tencentcloud" | "huaweicloud" => {
                    ensure!(
                        !s(a, "accessId").trim().is_empty() && !s(a, "secret").trim().is_empty(),
                        "请填写访问密钥 ID 和 DNS 密钥"
                    );
                    if provider == "esa" {
                        ensure!(
                            matches!(region, "" | "cn-hangzhou" | "ap-southeast-1"),
                            "请选择有效的阿里云 ESA 接入点"
                        )
                    }
                    v["accessId"] = a["accessId"].clone();
                    v["secret"] = a["secret"].clone();
                }
                _ => bail!("不支持的 DNS 服务商"),
            }
            if !zone.is_empty() {
                ensure!(!zone.contains('*'), "请输入托管的 DNS 根域名");
                v["zone"] = normalize_domains(&[zone.into()])?.remove(0).into()
            }
            if !region.is_empty() {
                ensure!(!region.contains('.') && valid_host(region), "区域 ID 无效");
                v["region"] = region.into()
            }
        }
        _ => bail!("账户类型无效"),
    }
    Ok(v)
}
pub fn read_account(id: &str) -> Result<Value> {
    ensure!(valid_id(id), "请选择有效的证书账户");
    let path = profiles().join(format!("{id}.json"));
    let file = regular(&path)?;
    ensure!(file.metadata()?.mode() & 0o077 == 0, "证书账户权限错误");
    let v: Value = serde_json::from_reader(file.take(65537)).context("无法读取证书账户")?;
    ensure!(v["id"] == id, "证书账户不匹配");
    validate(&v)
}
pub fn list_accounts() -> Result<Vec<Value>> {
    let mut out = vec![];
    for path in files(profiles())? {
        if path.extension().is_some_and(|x| x == "json") {
            let id = path
                .file_stem()
                .and_then(|n| n.to_str())
                .context("账户文件名无效")?;
            out.push(fields(&read_account(id)?, PUBLIC))
        }
    }
    out.sort_by(|a, b| s(a, "name").cmp(s(b, "name")));
    Ok(out)
}
fn check_refs(id: &str) -> Result<()> {
    for r in list_certs()? {
        ensure!(
            r["settings"]["acmeAccountId"] != id && r["settings"]["dnsAccountId"] != id,
            "证书「{}」仍在使用此账户",
            s(&r, "name")
        )
    }
    for dir in [root("acme").join("finalizing"), root("clusters")] {
        for p in files(dir)? {
            if p.extension().is_some_and(|e| e == "json") {
                let v = read_json(p)?;
                ensure!(
                    ["ACMEProfile", "DNSProfile", "acmeProfile", "dnsProfile"]
                        .iter()
                        .all(|k| s(&v, k) != id),
                    "待确认的签发订单或集群域名授权仍在使用此账户"
                )
            }
        }
    }
    Ok(())
}
pub(super) fn handle(action: &str) -> Result<Value> {
    if action == "list" {
        return Ok(list_accounts()?.into());
    }
    let mut v = input()?;
    ensure!(v.is_object(), "账户类型无效");
    let _lock = lock_certificate_files()?;
    let id = s(&v, "id").to_string();
    if !id.is_empty() {
        let old = read_account(&id)?;
        if action == "delete" {
            check_refs(&id)?;
            if old["kind"] == "acme" {
                remove(root("acme").join(format!("accounts/profile-{id}.json")))?
            }
            remove(profiles().join(format!("{id}.json")))?;
            return Ok(list_accounts()?.into());
        }
        for k in ["kind", "provider", "directoryUrl", "email"] {
            ensure!(
                s(&old, k) == s(&v, k),
                "如需更换服务商、邮箱或目录地址，请新建账户"
            )
        }
        let keep = s(&v, "eabKid").is_empty() && s(&v, "eabHmac").is_empty();
        for k in ["accessId", "secret", "eabKid", "eabHmac"] {
            if (!k.starts_with("eab") || keep) && s(&v, k).is_empty() {
                v[k] = old[k].clone()
            }
        }
    } else {
        v["id"] = random_id().into()
    }
    ensure!(action == "save", "账户操作无效");
    let v = validate(&v)?;
    for p in list_accounts()? {
        ensure!(
            p["id"] == v["id"]
                || p["kind"] != v["kind"]
                || s(&p, "name").to_lowercase() != s(&v, "name").to_lowercase(),
            "同名账户已存在"
        )
    }
    write_json(profiles().join(format!("{}.json", s(&v, "id"))), &v)?;
    Ok(list_accounts()?.into())
}
#[test]
fn credentials() {
    let raw = json!({"kind":"dns","name":"abc","provider":"esa","accessId":"sample","secret":"fake","region":"cn-hangzhou"});
    let mut v = validate(&raw).unwrap();
    assert!(fields(&v, PUBLIC)["secret"].is_null());
    v["region"] = "bad".into();
    assert!(validate(&v).is_err());
    assert!(validate(&json!({"kind":"acme","name":"abc","email":"a@example.org","provider":"custom","directoryUrl":"https://user@example.org/a"})).is_err());
    assert!(token("a b").is_err());
    assert!(eab("kid", "").is_err());
}
