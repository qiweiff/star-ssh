//! DNS-01 providers. Scope temporary records by the provider's record ID.
//! Never pass provider messages, request URLs or signed headers through to logs.
use super::*;
use order_client::mac;
use reqwest::blocking::{Client, RequestBuilder};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

// An ACME order shares one budget across all its provider requests. Rollback
// needs its own shorter budget so that it still runs after cancellation.
#[derive(Clone)]
pub(super) struct Deadline {
    end: Instant,
    cancelled: Arc<AtomicBool>,
}
impl Deadline {
    pub(super) fn new(duration: Duration) -> Self {
        Self {
            end: Instant::now() + duration,
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }
    pub(super) fn timeout(&self, limit: Duration) -> Result<Duration> {
        ensure!(!self.cancelled.load(Ordering::Relaxed), "已取消 DNS 验证");
        let left = self.end.saturating_duration_since(Instant::now());
        ensure!(!left.is_zero(), "ACME 请求超时");
        Ok(left.min(limit))
    }
    pub(super) fn pause(&self, duration: Duration) -> Result<()> {
        let until = Instant::now() + duration;
        loop {
            let step = self.timeout(Duration::from_millis(100))?;
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(());
            }
            sleep(step.min(left));
        }
    }
}

fn response(req: RequestBuilder, action: &str, allow_missing: bool) -> Result<Value> {
    let mut resp = req
        .send()
        .map_err(|_| anyhow!("无法连接 DNS 服务商（{action}），请检查服务器网络和接入点"))?;
    let code = resp.status().as_u16();
    if code == 404 && allow_missing {
        return Ok(json!({"success":true}));
    }
    let mut bytes = Vec::new();
    resp.by_ref()
        .take(1 << 20)
        .read_to_end(&mut bytes)
        .map_err(|_| anyhow!("无法读取 {action} 响应"))?;
    let body: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    ensure!(
        !matches!(code, 401 | 403) && body["Code"] != "NoPermission",
        "DNS 服务商拒绝访问，请检查密钥、服务器时间和 {action} 权限"
    );
    ensure!(
        (200..300).contains(&code) && body.is_object(),
        "DNS API {action} 请求失败（HTTP {code}）"
    );
    Ok(body)
}
pub(super) fn cf(
    http: &Client,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value> {
    cf_request(
        http,
        token,
        method,
        path,
        body,
        |req, action, allow_missing| {
            response(req.timeout(Duration::from_secs(15)), action, allow_missing)
        },
    )
}
type Dispatch = fn(RequestBuilder, &str, bool) -> Result<Value>;
fn cf_request(
    http: &Client,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    send: impl FnOnce(RequestBuilder, &str, bool) -> Result<Value>,
) -> Result<Value> {
    let mut req = http
        .request(
            method.parse()?,
            format!("https://api.cloudflare.com/client/v4/{path}"),
        )
        .bearer_auth(token)
        .header("Content-Type", "application/json");
    if let Some(b) = body {
        req = req.json(b)
    }
    let a = if path == "certificates" {
        "Cloudflare Origin CA"
    } else if path == "user/tokens/verify" {
        "Cloudflare Token"
    } else {
        "Cloudflare Zone → DNS → Edit、Zone → Zone → Read"
    };
    let v = send(req, a, method == "DELETE")?;
    ensure!(yes(&v, "success"), "{a} 请求失败，请核对 Token 状态和权限");
    Ok(v["result"].clone())
}
fn id(v: &Value) -> Result<String> {
    let x = v
        .as_u64()
        .filter(|x| *x > 0)
        .map(|n| n.to_string())
        .or_else(|| v.as_str().map(str::to_string))
        .context("DNS 服务商未返回 ID")?;
    ensure!(
        !x.is_empty()
            && x != "0"
            && x.len() <= 128
            && x.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c)),
        "DNS 服务商返回无效的 ID"
    );
    Ok(x)
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|n| format!("{n:02x}")).collect()
}
fn encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
        .replace('*', "%2A")
        .replace("%7E", "~")
}
fn query_string(q: &[(&str, &str)]) -> String {
    let mut pairs = q
        .iter()
        .map(|(k, v)| format!("{}={}", encode(k), encode(v)))
        .collect::<Vec<_>>();
    pairs.sort();
    pairs.join("&")
}
fn acs_signature(
    method: &str,
    host: &str,
    query: &str,
    headers: &[(&str, &str)],
    key: &Value,
) -> Result<String> {
    let mut names = String::from("host");
    let mut lines = format!("host:{host}\n");
    for (k, v) in headers {
        names.push(';');
        names.push_str(k);
        lines.push_str(&format!("{k}:{v}\n"))
    }
    let canonical = format!("{method}\n/\n{query}\n{lines}\n{names}\n{}", sha(""));
    let signature = hex(&mac(
        s(key, "secret").as_bytes(),
        &format!("ACS3-HMAC-SHA256\n{}", sha(canonical)),
    )?);
    Ok(format!(
        "ACS3-HMAC-SHA256 Credential={},SignedHeaders={names},Signature={signature}",
        s(key, "accessId")
    ))
}
struct Provider<'a> {
    http: &'a Client,
    key: &'a Value,
    send: Dispatch,
    lookup: fn(&Client, &str, u16) -> Result<Vec<String>>,
    deadline: Deadline,
}
impl<'a> Provider<'a> {
    fn new(http: &'a Client, key: &'a Value) -> Self {
        Self {
            http,
            key,
            send: response,
            lookup,
            deadline: Deadline::new(Duration::from_secs(40)),
        }
    }
    fn dispatch(&self, req: RequestBuilder, action: &str, allow_missing: bool) -> Result<Value> {
        let timeout = self.deadline.timeout(Duration::from_secs(15))?;
        (self.send)(req.timeout(timeout), action, allow_missing)
    }
    fn acs(&self, method: &str, action: &str, q: &[(&str, &str)]) -> Result<Value> {
        let p = s(self.key, "provider");
        let (host, version) = if p == "esa" {
            let h = match s(self.key, "region") {
                "" | "cn-hangzhou" => "esa.cn-hangzhou.aliyuncs.com",
                "ap-southeast-1" => "esa.ap-southeast-1.aliyuncs.com",
                _ => bail!("ESA 接入点无效"),
            };
            (h, "2024-09-10")
        } else {
            ("alidns.aliyuncs.com", "2015-01-09")
        };
        let query = query_string(q);
        let date = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let nonce = random_id();
        let hash = sha("");
        let hdr = [
            ("x-acs-action", action),
            ("x-acs-content-sha256", hash.as_str()),
            ("x-acs-date", &date),
            ("x-acs-signature-nonce", &nonce),
            ("x-acs-version", version),
        ];
        let auth = acs_signature(method, host, &query, &hdr, self.key)?;
        let mut req = self
            .http
            .request(method.parse()?, format!("https://{host}/?{query}"))
            .header("Authorization", auth);
        for (k, v) in hdr {
            req = req.header(k, v)
        }
        let body = self.dispatch(req, &format!("{p}:{action}"), false)?;
        ensure!(
            s(&body, "Code").is_empty() && !s(&body, "RequestId").is_empty(),
            "阿里云 {action} 请求失败"
        );
        Ok(body)
    }
    fn dnspod(&self, action: &str, data: Value) -> Result<Value> {
        let host = "dnspod.tencentcloudapi.com";
        let signed = "content-type;host;x-tc-action";
        let body = data.to_string();
        let canonical = format!(
            "POST\n/\n\ncontent-type:application/json\nhost:{host}\nx-tc-action:{}\n\n{signed}\n{}",
            action.to_lowercase(),
            sha(&body)
        );
        let ts = Utc::now();
        let date = ts.format("%Y-%m-%d").to_string();
        let scope = format!("{date}/dnspod/tc3_request");
        let k = mac(
            &mac(
                &mac(format!("TC3{}", s(self.key, "secret")).as_bytes(), &date)?,
                "dnspod",
            )?,
            "tc3_request",
        )?;
        let signature = hex(&mac(
            &k,
            &format!(
                "TC3-HMAC-SHA256\n{}\n{scope}\n{}",
                ts.timestamp(),
                sha(canonical)
            ),
        )?);
        let auth = format!(
            "TC3-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed}, Signature={signature}",
            s(self.key, "accessId")
        );
        let req = self
            .http
            .post(format!("https://{host}/"))
            .header("X-TC-Action", action)
            .header("X-TC-Timestamp", ts.timestamp().to_string())
            .header("X-TC-Version", "2021-03-23")
            .header("Content-Type", "application/json")
            .header("Authorization", auth)
            .body(body);
        let v = self.dispatch(req, &format!("dnspod:{action}"), false)?;
        let body = &v["Response"];
        ensure!(
            body["Error"].is_null() && !s(body, "RequestId").is_empty(),
            "DNSPod {action} 请求失败"
        );
        Ok(body.clone())
    }
    fn huawei(&self, method: &str, path: &str, query: &str, data: Option<Value>) -> Result<Value> {
        let region = match s(self.key, "region") {
            "" => "cn-south-1",
            r => r,
        };
        ensure!(!region.contains('.') && valid_host(region), "区域 ID 无效");
        let host = format!("dns.{region}.myhuaweicloud.com");
        let signed = "content-type;host;x-sdk-date";
        let body = data.map_or_else(String::new, |v| v.to_string());
        let date = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let canonical = format!(
            "{method}\n{path}/\n{query}\ncontent-type:application/json\nhost:{host}\nx-sdk-date:{date}\n\n{signed}\n{}",
            sha(&body)
        );
        let sig = hex(&mac(
            s(self.key, "secret").as_bytes(),
            &format!("SDK-HMAC-SHA256\n{date}\n{}", sha(canonical)),
        )?);
        let auth = format!(
            "SDK-HMAC-SHA256 Access={}, SignedHeaders={signed}, Signature={sig}",
            s(self.key, "accessId")
        );
        let suffix = if query.is_empty() {
            String::new()
        } else {
            format!("?{query}")
        };
        let req = self
            .http
            .request(method.parse()?, format!("https://{host}{path}{suffix}"))
            .header("Authorization", auth)
            .header("X-Sdk-Date", date)
            .header("Content-Type", "application/json")
            .body(body);
        self.dispatch(req, "Huawei Cloud DNS", false)
    }
    fn cf(&self, method: &str, path: &str, data: Option<&Value>) -> Result<Value> {
        cf_request(
            self.http,
            s(self.key, "secret"),
            method,
            path,
            data,
            |req, action, missing| self.dispatch(req, action, missing),
        )
    }
    fn cloudflare_zone(&self, owner: &str) -> Result<(String, Value)> {
        let mut name = owner.to_string();
        let mut visited = BTreeSet::new();
        loop {
            ensure!(
                visited.len() < 8 && visited.insert(name.clone()),
                "CNAME 指向循环"
            );
            self.deadline.timeout(Duration::from_secs(3))?;
            let Some(alias) = (self.lookup)(self.http, &name, 5)?.into_iter().next() else {
                break;
            };
            let alias = alias.trim_end_matches('.').to_ascii_lowercase();
            ensure!(
                valid_host(&alias.replace('_', "a")) && alias.contains('.'),
                "CNAME 记录无效"
            );
            name = alias;
        }
        let mut suffix = name.trim_start_matches("_acme-challenge.");
        let configured = s(self.key, "zone");
        if !configured.is_empty() {
            check_zone(suffix, configured)?;
            suffix = configured;
        }
        while let Some((_, next)) = suffix.split_once('.') {
            let zones = self.cf("GET", &format!("zones?name={suffix}&status=active"), None)?;
            if let Some(zone) = zones
                .as_array()
                .and_then(|v| v.iter().find(|v| s(v, "name").eq_ignore_ascii_case(suffix)))
            {
                id(&zone["id"])?;
                return Ok((name, zone.clone()));
            }
            if !configured.is_empty() {
                break;
            }
            suffix = next
        }
        bail!("找不到 {name} 所属的 Cloudflare DNS 区域，请检查区域是否已启用及 Token 的权限范围")
    }
}
pub(super) fn verify(f: Flags) -> Result<Value> {
    let method = f.req("--method")?;
    ensure!(
        matches!(method, "origin" | "dns"),
        "请选择 Cloudflare 签发方式"
    );
    let mut token = cert::stdin_token(f)?;
    if token.is_empty() {
        let r = read_cert(f.req("--name")?)?;
        ensure!(
            (method == "origin" && r["certType"] == "cloudflareOrigin")
                || (method == "dns" && yes(&r, "cloudflareDns")),
            "请重新输入 Cloudflare Token"
        );
        token = cert::read_token(&r)?
    }
    let http = acme::client()?;
    if method == "origin" {
        ensure!(
            cf(&http, &token, "GET", "user/tokens/verify", None)?["status"] == "active",
            "Cloudflare Token 未激活"
        )
    } else {
        let key = json!({"provider":"cloudflare","secret":token});
        let provider = Provider::new(&http, &key);
        let mut hosts = f.list("--domains");
        if hosts.is_empty() {
            hosts = strings(&read_cert(f.req("--name")?)?["hosts"])?
        }
        let mut seen = BTreeSet::new();
        for h in normalize_domains(&hosts)? {
            let (_, zone) = provider
                .cloudflare_zone(&format!("_acme-challenge.{}", h.trim_start_matches("*.")))?;
            let zid = id(&zone["id"])?;
            if seen.insert(zid.clone()) {
                provider.cf("GET", &format!("zones/{zid}/dns_records?per_page=1"), None)?;
            }
        }
    }
    Ok(json!({"ok":true}))
}

fn check_zone(owner: &str, zone: &str) -> Result<()> {
    ensure!(
        valid_host(zone) && (owner == zone || owner.ends_with(&format!(".{zone}"))),
        "{owner} 不在 DNS 账户指定的区域 {zone} 中"
    );
    Ok(())
}
fn zone_for(http: &Client, owner: &str, configured: &str, deadline: &Deadline) -> Result<String> {
    let mut suffix = owner
        .strip_prefix("_acme-challenge.")
        .context("无效的验证记录")?;
    if !configured.is_empty() {
        check_zone(suffix, configured)?;
        return Ok(configured.into());
    }
    while let Some((_, next)) = suffix.split_once('.') {
        deadline.timeout(Duration::from_secs(3))?;
        if lookup(http, suffix, 2).is_ok_and(|v| !v.is_empty()) {
            return Ok(suffix.into());
        }
        suffix = next;
    }
    bail!("未找到 {owner} 的 DNS 托管区域，请在账户中指定根域名")
}

enum Undo {
    Ali(String),
    Esa {
        site: String,
        record: String,
        name: String,
        value: String,
    },
    Cf(String),
    Huawei {
        path: String,
        record: String,
        name: String,
        values: Vec<String>,
    },
    Tencent {
        target: Value,
        relative: String,
        value: String,
    },
}
struct Published {
    records: Vec<(String, Vec<String>, Vec<String>)>,
    undo: Vec<Undo>,
}
impl Provider<'_> {
    fn publish(&self, name: &str, values: &[String], published: &mut Published) -> Result<()> {
        let p = s(self.key, "provider");
        if p == "cloudflare" {
            let (owner, zone) = self.cloudflare_zone(name)?;
            let path = format!("zones/{}/dns_records", id(&zone["id"])?);
            for value in values {
                let created=self.cf("POST",&path,Some(&json!({"type":"TXT","name":owner,"content":serde_json::to_string(value)?,"ttl":60})))?;
                published
                    .undo
                    .push(Undo::Cf(format!("{path}/{}", id(&created["id"])?)));
            }
            published.records.push((
                owner,
                values.to_owned(),
                strings(&zone["name_servers"]).unwrap_or_default(),
            ));
            return Ok(());
        }
        let zone = zone_for(self.http, name, s(self.key, "zone"), &self.deadline)?;
        let rr = name
            .strip_suffix(&format!(".{zone}"))
            .context("无效的 DNS 验证区域")?;
        if p == "huaweicloud" {
            // Only create a new RRset. Never replace an existing one to append our tokens.
            let zones = self.huawei(
                "GET",
                "/v2/zones",
                &format!("name={zone}&search_mode=equal"),
                None,
            )?;
            ensure!(
                zones["zones"].as_array().is_some_and(|v| v.len() == 1),
                "未找到托管区域"
            );
            let path = format!("/v2/zones/{}/recordsets", id(&zones["zones"][0]["id"])?);
            let quoted = values
                .iter()
                .map(serde_json::to_string)
                .collect::<Result<Vec<_>, _>>()?;
            let set = self.huawei(
                "POST",
                &path,
                "",
                Some(json!({"name":format!("{name}."),"type":"TXT","ttl":300,"records":quoted})),
            )?;
            let rid = id(&set["id"])?;
            published.undo.push(Undo::Huawei {
                path: format!("{path}/{rid}"),
                record: rid,
                name: name.into(),
                values: quoted,
            });
        } else {
            let site = if p == "esa" {
                let res = self.acs(
                    "GET",
                    "ListSites",
                    &[("SiteName", &zone), ("SiteSearchType", "exact")],
                )?;
                let site = &res["Sites"][0];
                ensure!(
                    res["Sites"].as_array().is_some_and(|v| v.len() == 1)
                        && s(site, "SiteName").eq_ignore_ascii_case(&zone),
                    "未能在阿里云 ESA 中确定站点 {zone}，请核对账户和托管根域名"
                );
                ensure!(
                    site["AccessType"] == "NS",
                    "{zone} 未使用 ESA 的 NS 托管，请选择实际管理该域名解析的 DNS 服务商"
                );
                ensure!(
                    site["Status"] == "active",
                    "阿里云 ESA 站点 {zone} 尚未激活或已下线"
                );
                id(&site["SiteId"])?
            } else {
                String::new()
            };
            for value in values {
                let action = match p {
                    "esa" => {
                        let data = json!({"Value":value}).to_string();
                        let created = self.acs(
                            "POST",
                            "CreateRecord",
                            &[
                                ("SiteId", &site),
                                ("RecordName", name),
                                ("Type", "TXT"),
                                ("Ttl", "1"),
                                ("Data", &data),
                            ],
                        )?;
                        Undo::Esa {
                            site: site.clone(),
                            record: id(&created["RecordId"])?,
                            name: name.into(),
                            value: value.clone(),
                        }
                    }
                    "alidns" => {
                        let created = self.acs(
                            "POST",
                            "AddDomainRecord",
                            &[
                                ("DomainName", &zone),
                                ("RR", rr),
                                ("Type", "TXT"),
                                ("Value", value),
                                ("TTL", "600"),
                            ],
                        )?;
                        Undo::Ali(id(&created["RecordId"])?)
                    }
                    "tencentcloud" => {
                        let created=self.dnspod("CreateRecord",json!({"Domain":zone,"SubDomain":rr,"RecordType":"TXT","RecordLine":"默认","Value":value,"TTL":600}))?;
                        let rid = id(&created["RecordId"])?.parse::<u64>()?;
                        Undo::Tencent {
                            target: json!({"Domain":zone,"RecordId":rid}),
                            relative: rr.into(),
                            value: value.clone(),
                        }
                    }
                    _ => bail!("不支持的 DNS 账户"),
                };
                published.undo.push(action)
            }
        }
        published
            .records
            .push((name.into(), values.to_vec(), vec![]));
        Ok(())
    }
    fn cleanup(&mut self, undo: Vec<Undo>, budget: Duration) -> Option<String> {
        self.deadline = Deadline::new(budget);
        let mut warning = None;
        for action in undo.into_iter().rev() {
            if let Err(err) = self.undo(action) {
                warning = Some(format!(
                    "部分 TXT 记录未能清理，请登录 DNS 控制台核对。{err}"
                ));
                if Instant::now() >= self.deadline.end {
                    break;
                }
            }
        }
        warning
    }
    fn undo(&self, action: Undo) -> Result<()> {
        match action {
            Undo::Ali(rid) => {
                self.acs("POST", "DeleteDomainRecord", &[("RecordId", &rid)])?;
            }
            Undo::Cf(path) => {
                self.cf("DELETE", &path, None)
                    .or_else(|_| self.cf("DELETE", &path, None))?;
            }
            Undo::Huawei {
                path,
                record,
                name,
                mut values,
            } => {
                let set = self.huawei("GET", &path, "", None)?;
                let mut read = strings(&set["records"])?;
                read.sort();
                values.sort();
                ensure!(
                    s(&set, "id") == record
                        && set["type"] == "TXT"
                        && s(&set, "name").trim_end_matches('.') == name
                        && read == values,
                    "TXT 记录集已变化"
                );
                self.huawei("DELETE", &path, "", None)?;
            }
            Undo::Tencent {
                target,
                relative,
                value,
            } => {
                let v = self.dnspod("DescribeRecord", target.clone())?;
                let info = &v["RecordInfo"];
                ensure!(
                    info["Id"] == target["RecordId"]
                        && info["RecordType"] == "TXT"
                        && info["SubDomain"] == relative
                        && info["Value"] == value,
                    "TXT 记录已变化"
                );
                self.dnspod("DeleteRecord", target)?;
            }
            Undo::Esa {
                site,
                record,
                name,
                value,
            } => {
                for page in 1..=100 {
                    let v = self.acs(
                        "GET",
                        "ListRecords",
                        &[
                            ("SiteId", &site),
                            ("RecordName", &name),
                            ("RecordMatchType", "exact"),
                            ("Type", "TXT"),
                            ("PageNumber", &page.to_string()),
                            ("PageSize", "500"),
                        ],
                    )?;
                    let list = v["Records"].as_array().context("ESA 缺少记录列表")?;
                    if let Some(r) = list
                        .iter()
                        .find(|v| id(&v["RecordId"]).is_ok_and(|n| n == record))
                    {
                        check_esa(r, &site, &name, &value)?;
                        self.acs("POST", "DeleteRecord", &[("RecordId", &record)])?;
                        return Ok(());
                    }
                    if list.is_empty() || page * 500 >= v["TotalCount"].as_u64().unwrap_or(0) {
                        break;
                    }
                }
                bail!("未找到本次创建的 ESA 验证记录")
            }
        }
        Ok(())
    }
}
fn check_esa(r: &Value, site: &str, name: &str, value: &str) -> Result<()> {
    ensure!(
        id(&r["SiteId"])? == site
            && r["RecordType"] == "TXT"
            && s(r, "RecordName").eq_ignore_ascii_case(name)
            && r["Data"]["Value"] == value,
        "ESA 验证记录已变化"
    );
    Ok(())
}

const PUBLIC: [&str; 2] = ["https://1.1.1.1/dns-query", "https://dns.google/resolve"];
fn local_lookup(name: &str, kind: u16, server: &str, timeout: Duration) -> Result<Vec<String>> {
    use hickory_proto::{
        op::{Message, MessageType, Query, ResponseCode},
        rr::{Name, RData, RecordType},
    };
    let mut q = Message::new();
    let ty = RecordType::from(kind);
    let qname = Name::from_ascii(format!("{name}."))?;
    q.set_id(rand::random())
        .set_recursion_desired(true)
        .add_query(Query::query(qname.clone(), ty));
    let addr = (server, 53)
        .to_socket_addrs()?
        .next()
        .context("无法解析 DNS 地址")?;
    let sock = std::net::UdpSocket::bind(if addr.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    })?;
    sock.connect(addr)?;
    sock.set_read_timeout(Some(timeout))?;
    sock.send(&q.to_vec()?)?;
    let mut buf = [0; 4096];
    let n = sock.recv(&mut buf)?;
    let r = Message::from_vec(&buf[..n])?;
    ensure!(
        r.message_type() == MessageType::Response
            && r.id() == q.id()
            && r.queries() == q.queries()
            && !r.truncated()
            && matches!(
                r.response_code(),
                ResponseCode::NoError | ResponseCode::NXDomain
            ),
        "DNS 查询失败"
    );
    Ok(r.answers()
        .iter()
        .filter(|x| x.name() == &qname && x.record_type() == ty)
        .filter_map(|x| match x.data()? {
            RData::TXT(t) => Some(
                t.txt_data()
                    .iter()
                    .map(|s| String::from_utf8_lossy(s))
                    .collect(),
            ),
            RData::NS(n) => Some(n.to_string()),
            RData::CNAME(n) => Some(n.to_string()),
            _ => None,
        })
        .collect())
}
fn public_lookup(http: &Client, endpoint: &str, name: &str, kind: u16) -> Result<Vec<String>> {
    let kind_name = match kind {
        16 => "TXT",
        2 => "NS",
        5 => "CNAME",
        _ => bail!("unsupported DNS type"),
    };
    let response = http
        .get(endpoint)
        .timeout(Duration::from_secs(3))
        .header("Accept", "application/dns-json")
        .query(&[("name", name), ("type", kind_name)])
        .send()?
        .error_for_status()?;
    let body: Value = serde_json::from_reader(response.take(65536))?;
    ensure!(body["Status"] == 0 || body["Status"] == 3, "DNS 查询失败");
    Ok(answers(&body, name, kind))
}
fn answers(body: &Value, name: &str, kind: u16) -> Vec<String> {
    body["Answer"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| {
            v["type"] == kind
                && s(v, "name")
                    .trim_end_matches('.')
                    .eq_ignore_ascii_case(name)
        })
        .map(|v| s(v, "data").trim_matches('"').into())
        .collect()
}
fn system_lookup(name: &str, kind: u16) -> Result<Vec<String>> {
    resolve_with_budget(name, kind, &Deadline::new(Duration::from_secs(9)))
}
fn resolve_with_budget(name: &str, kind: u16, deadline: &Deadline) -> Result<Vec<String>> {
    for line in fs::read_to_string("/etc/resolv.conf")?.lines() {
        let mut words = line.split_whitespace();
        if words.next() == Some("nameserver")
            && let Some(server) = words.next()
            && let Ok(v) = local_lookup(
                name,
                kind,
                server,
                deadline.timeout(Duration::from_secs(3))?,
            )
        {
            return Ok(v);
        }
    }
    bail!("无法查询 DNS 记录")
}
pub(super) fn authorize_manual(
    items: &[(String, String)],
    deadline: Deadline,
    submit: impl FnOnce() -> Result<()>,
) -> Result<()> {
    confirm_manual(
        items,
        |name, kind| resolve_with_budget(name, kind, &deadline),
        submit,
    )
}

#[test]
fn expired_manual_order_cannot_submit() {
    let items = [(
        "_acme-challenge.example.org".to_string(),
        "test".to_string(),
    )];
    assert!(authorize_manual(&items, Deadline::new(Duration::ZERO), || panic!("expired")).is_err());
}

// A premature challenge submission can invalidate the entire order. Check
// every value against a single TXT response per owner before accepting any.
fn confirm_manual(
    items: &[(String, String)],
    mut lookup: impl FnMut(&str, u16) -> Result<Vec<String>>,
    submit: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let mut grouped = BTreeMap::<&str, Vec<&String>>::new();
    for (name, value) in items {
        grouped.entry(name).or_default().push(value);
    }
    for (name, expected) in grouped {
        let mut owner = name.to_owned();
        let mut seen = BTreeSet::new();
        loop {
            let retry = || anyhow!("{name} 暂未查到所需 TXT 值，请核对解析并稍后重试");
            if seen.len() >= 8 || !seen.insert(owner.clone()) {
                return Err(retry());
            }
            let values = lookup(&owner, 16).map_err(|_| retry())?;
            if expected.iter().all(|v| values.contains(v)) {
                break;
            }
            if !values.is_empty() {
                return Err(retry());
            }
            // system_lookup intentionally only returns answers for the queried
            // owner. Follow a delegated challenge one CNAME at a time.
            let aliases = lookup(&owner, 5).map_err(|_| retry())?;
            let [alias] = aliases.as_slice() else {
                return Err(retry());
            };
            owner = alias.trim_end_matches('.').to_ascii_lowercase();
            if !valid_host(&owner.replace('_', "a")) || !owner.contains('.') {
                return Err(retry());
            }
        }
    }
    submit()
}

fn lookup(http: &Client, name: &str, kind: u16) -> Result<Vec<String>> {
    if let Ok(v) = system_lookup(name, kind) {
        return Ok(v);
    }
    for endpoint in PUBLIC {
        if let Ok(v) = public_lookup(http, endpoint, name, kind) {
            return Ok(v);
        }
    }
    bail!("无法查询 {name} 的 DNS 记录")
}
fn visible(http: &Client, name: &str, values: &[String], ns: &str) -> bool {
    let all = |got: Vec<String>| values.iter().all(|x| got.contains(x));
    if !ns.is_empty()
        && let Ok(vals) = local_lookup(name, 16, ns, Duration::from_secs(3))
        && !vals.is_empty()
    {
        return all(vals);
    }
    PUBLIC
        .into_iter()
        .any(|endpoint| public_lookup(http, endpoint, name, 16).is_ok_and(all))
        || system_lookup(name, 16).is_ok_and(all)
}
pub(super) fn authorize(
    http: &Client,
    dns: &Value,
    items: &[(String, String)],
    deadline: Deadline,
    submit: impl FnOnce() -> Result<()>,
) -> Result<Option<String>> {
    if items.is_empty() {
        return Ok(None);
    }
    let mut p = Provider::new(http, dns);
    p.deadline = deadline;
    let mut published = Published {
        records: vec![],
        undo: vec![],
    };
    let mut handlers = vec![];
    for sig in [libc::SIGTERM, libc::SIGINT] {
        handlers.push(signal_hook::flag::register(
            sig,
            p.deadline.cancelled.clone(),
        )?)
    }
    let result = (|| {
        let mut grouped = BTreeMap::<String, Vec<String>>::new();
        for (name, value) in items {
            grouped.entry(name.clone()).or_default().push(value.clone())
        }
        for (name, values) in grouped {
            p.deadline.timeout(Duration::from_secs(15))?;
            acme::progress("write-dns", "添加 DNS 验证记录", &name);
            p.publish(&name, &values, &mut published)?
        }
        acme::progress("wait-dns", "等待 DNS 生效", "正在查询本次申请的 TXT 记录");
        let deadline = p
            .deadline
            .end
            .min(Instant::now() + Duration::from_secs(180));
        for (name, values, servers) in &mut published.records {
            if servers.is_empty() {
                servers.push(String::new())
            }
            for ns in servers {
                loop {
                    p.deadline.timeout(Duration::from_secs(3))?;
                    ensure!(
                        Instant::now() < deadline,
                        "等待 {name} 的 DNS TXT 记录生效超时"
                    );
                    if visible(http, name, values, ns) {
                        break;
                    }
                    p.deadline.pause(Duration::from_secs(3))?;
                }
            }
        }
        p.deadline.timeout(Duration::from_secs(30))?;
        submit()
    })();
    let warning = p.cleanup(published.undo, Duration::from_secs(30));
    for handler in handlers {
        signal_hook::low_level::unregister(handler);
    }
    match (result, warning) {
        (Err(e), Some(note)) => bail!("{e}。{note}"),
        (Err(e), None) => Err(e),
        (Ok(()), w) => Ok(w),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manual_waits_for_all_values_before_submitting() -> Result<()> {
        const OWNER: &str = "_acme-challenge.example.org";
        const SECOND: &str = "_acme-challenge.web.example.org";
        let items = vec![
            (OWNER.to_owned(), "apex".to_owned()),
            (OWNER.to_owned(), "wildcard".to_owned()),
            (SECOND.to_owned(), "web".to_owned()),
        ];
        let mut attempts = 0;
        let mut submit = || {
            attempts += 1;
            Ok(())
        };
        for first in [
            vec![],
            vec!["wildcard".to_owned()],
            vec!["wrong".to_owned()],
        ] {
            let err = confirm_manual(
                &items,
                |_, kind| Ok(if kind == 16 { first.clone() } else { vec![] }),
                &mut submit,
            )
            .unwrap_err();
            assert!(err.to_string().contains(OWNER));
        }
        let both = vec!["wildcard".to_owned(), "apex".to_owned()];
        let err = confirm_manual(
            &items,
            |name, _| {
                if name == SECOND {
                    bail!("lookup timed out")
                }
                Ok(both.clone())
            },
            &mut submit,
        )
        .unwrap_err();
        assert!(err.to_string().contains(SECOND));
        let mut queries = 0;
        confirm_manual(
            &items,
            |name, kind| {
                queries += 1;
                Ok(match (name, kind) {
                    (OWNER, 16) => both.clone(),
                    (SECOND, 16) => vec![],
                    (SECOND, 5) => vec!["delegated.example.net.".into()],
                    ("delegated.example.net", 16) => vec!["web".into()],
                    _ => bail!("unexpected lookup"),
                })
            },
            &mut submit,
        )?;
        assert_eq!(queries, 4);
        assert_eq!(attempts, 1);
        Ok(())
    }

    #[test]
    fn zone_scope() {
        assert!(check_zone("a.example.com", "example.com").is_ok());
        assert!(check_zone("badexample.com", "example.com").is_err());
        for bad in ["", "0", "?x", "x/a", ".."] {
            assert!(id(&json!(bad)).is_err())
        }
        assert_eq!(query_string(&[("b", " "), ("a", "*~+")]), "a=%2A~%2B&b=%20");
    }
    #[test]
    fn preserve_edited_records() {
        let r = json!({"SiteId":42,"RecordName":"record.example.com","RecordType":"TXT","Data":{"Value":"mine"}});
        assert!(check_esa(&r, "42", "RECORD.example.com", "mine").is_ok());
        assert!(check_esa(&r, "42", "record.example.com", "other").is_err());
        assert!(check_esa(&r, "43", "record.example.com", "mine").is_err());
    }
    #[test]
    fn owner_and_type_must_match() {
        let v = json!({"Answer":[{"name":"EXAMPLE.org.","type":16,"data":"\"right\""},{"name":"example.com.","type":16,"data":"wrong"},{"name":"example.org","type":5,"data":"wrong"}]});
        assert_eq!(answers(&v, "example.org", 16), ["right"]);
    }
}

#[cfg(test)]
mod provider_tests {
    use super::*;
    const OWNER: &str = "_acme-challenge.web.example.org";
    #[test]
    fn cancelled_order_still_gets_one_bounded_cleanup_budget() -> Result<()> {
        use std::sync::atomic::AtomicUsize;
        static CALLS: AtomicUsize = AtomicUsize::new(0);
        const LIMIT: Duration = Duration::from_millis(200);
        let http = Client::builder().no_proxy().build()?;
        let key = json!({"provider":"esa","accessId":"demo","secret":"test"});
        let mut provider = Provider::new(&http, &key);
        let order = provider.deadline.clone();
        order.cancelled.store(true, Ordering::Relaxed);
        provider.send = |request, action, _| {
            assert_eq!(action, "esa:ListRecords");
            let req = request.build()?;
            let timeout = *req.timeout().unwrap();
            assert!(timeout <= LIMIT);
            CALLS.fetch_add(1, Ordering::Relaxed);
            // Simulate an unresponsive provider using up this request's
            // remaining budget. No additional page or record may be queried.
            sleep(timeout);
            Ok(json!({"RequestId":"read","TotalCount":501,"Records":[{"RecordId":1000}]}))
        };
        assert!(provider.acs("GET", "ListSites", &[]).is_err());
        assert!(order.pause(Duration::from_secs(1)).is_err());
        assert_eq!(CALLS.load(Ordering::Relaxed), 0);
        let undo = ["1", "2"]
            .into_iter()
            .map(|record| Undo::Esa {
                site: "10".into(),
                record: record.into(),
                name: OWNER.into(),
                value: "test".into(),
            })
            .collect();
        let warning = provider.cleanup(undo, LIMIT).unwrap();
        assert!(warning.contains("部分 TXT 记录未能清理"));
        assert_eq!(CALLS.load(Ordering::Relaxed), 1);
        assert!(order.timeout(LIMIT).is_err());
        Ok(())
    }

    #[test]
    fn acs3_published_vector() -> Result<()> {
        let hdr = [
            ("x-acs-action", "RunInstances"),
            ("x-acs-content-sha256", &sha("")),
            ("x-acs-date", "2023-10-26T10:22:32Z"),
            ("x-acs-signature-nonce", "3156853299f313e23d1673dc12e1703d"),
            ("x-acs-version", "2014-05-26"),
        ];
        let auth = acs_signature(
            "POST",
            "ecs.cn-shanghai.aliyuncs.com",
            "ImageId=win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd&RegionId=cn-shanghai",
            &hdr,
            &json!({"accessId":"YourAccessKeyId","secret":"YourAccessKeySecret"}),
        )?;
        assert_eq!(
            auth,
            "ACS3-HMAC-SHA256 Credential=YourAccessKeyId,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0"
        );
        Ok(())
    }
    fn fake(req: RequestBuilder, action: &str, _: bool) -> Result<Value> {
        let req = req.build()?;
        assert!(req.headers().contains_key("Authorization"));
        let q = req
            .url()
            .query_pairs()
            .into_owned()
            .collect::<BTreeMap<_, _>>();
        let path = req.url().path();
        let data = req
            .body()
            .and_then(|b| b.as_bytes())
            .filter(|b| !b.is_empty())
            .map(serde_json::from_slice::<Value>)
            .transpose()?
            .unwrap_or_default();
        let huawei = json!({"name":format!("{OWNER}."),"records":["\"wildcard\"","\"apex\""],"id":"new-set","type":"TXT"});
        Ok(match action {
            "alidns:AddDomainRecord" => {
                assert_eq!(q["RR"], "_acme-challenge.web");
                assert_eq!(q["Value"], "apex");
                assert_eq!(q["Type"], "TXT");
                json!({"RequestId":"add","RecordId":"mine"})
            }
            "alidns:DeleteDomainRecord" => {
                assert_eq!(q["RecordId"], "mine");
                json!({"RequestId":"delete","RecordId":"mine"})
            }
            "esa:ListSites" => {
                json!({"RequestId":"list","Sites":[{"SiteId":10,"SiteName":"example.org","AccessType":"NS","Status":"active"}]})
            }
            "esa:CreateRecord" => {
                assert_eq!(q["SiteId"], "10");
                assert_eq!(q["RecordName"], OWNER);
                assert_eq!(q["Data"], r#"{"Value":"apex"}"#);
                json!({"RequestId":"created","RecordId":5})
            }
            "esa:ListRecords" => {
                json!({"RequestId":"listed","Records":[{"SiteId":10,"RecordType":"TXT","RecordId":5,"RecordName":OWNER,"Data":{"Value":"apex"}}]})
            }
            "esa:DeleteRecord" => {
                assert_eq!(q["RecordId"], "5");
                json!({"RequestId":"deleted"})
            }
            "dnspod:CreateRecord" => {
                assert_eq!(data["SubDomain"], "_acme-challenge.web");
                assert_eq!(data["RecordType"], "TXT");
                assert_eq!(data["Value"], "apex");
                json!({"Response":{"RequestId":"created","RecordId":123}})
            }
            "dnspod:DescribeRecord" => {
                assert_eq!(data["RecordId"], 123);
                json!({"Response":{"RequestId":"checked","RecordInfo":{"Id":123,"SubDomain":"_acme-challenge.web","RecordType":"TXT","Value":"apex"}}})
            }
            "dnspod:DeleteRecord" => {
                assert_eq!(data["RecordId"], 123);
                json!({"Response":{"RequestId":"deleted"}})
            }
            "Huawei Cloud DNS" => match (req.method().as_str(), path) {
                ("GET", "/v2/zones") => json!({"zones":[{"id":"zone","name":"example.org."}]}),
                ("POST", "/v2/zones/zone/recordsets") => {
                    assert_eq!(data["records"], json!(["\"apex\"", "\"wildcard\""]));
                    assert_eq!(data["type"], "TXT");
                    huawei
                }
                ("GET", "/v2/zones/zone/recordsets/new-set") => huawei,
                ("DELETE", "/v2/zones/zone/recordsets/new-set") => json!({}),
                _ => bail!("unexpected request"),
            },
            s if s.starts_with("Cloudflare") => match (req.method().as_str(), path) {
                ("GET", "/client/v4/zones") => {
                    assert_eq!(q["name"], "example.net");
                    json!({"success":true,"result":[{"name":"example.net","id":"zone"}]})
                }
                ("POST", "/client/v4/zones/zone/dns_records") => {
                    assert_eq!(data["name"], "_acme-challenge.example.net");
                    assert_eq!(data["content"], "\"apex\"");
                    json!({"success":true,"result":{"id":"mine"}})
                }
                ("DELETE", "/client/v4/zones/zone/dns_records/mine") => json!({"success":true}),
                _ => bail!("unexpected Cloudflare request"),
            },
            _ => bail!("unexpected {action}"),
        })
    }
    #[test]
    fn publish_and_delete_only_owned_records() -> Result<()> {
        let http = Client::builder().no_proxy().build()?;
        for p in ["alidns", "esa", "tencentcloud", "huaweicloud", "cloudflare"] {
            let key = json!({"provider":p,"accessId":"demo","secret":"test","zone":if p=="cloudflare"{""}else{"example.org"}});
            let mut provider = Provider::new(&http, &key);
            provider.send = fake;
            provider.lookup = |_, n, k| {
                assert_eq!(k, 5);
                Ok(if n == OWNER {
                    vec!["_acme-challenge.example.net.".into()]
                } else {
                    vec![]
                })
            };
            let mut v = Published {
                records: vec![],
                undo: vec![],
            };
            let mut values = vec!["apex".into()];
            if p == "huaweicloud" {
                values.push("wildcard".into())
            }
            provider.publish(OWNER, &values, &mut v)?;
            assert_eq!(v.undo.len(), 1);
            assert_eq!(v.records[0].1, values);
            provider.undo(v.undo.pop().unwrap())?;
        }
        Ok(())
    }
    #[test]
    fn rollback_partial_publish() -> Result<()> {
        let http = Client::builder().no_proxy().build()?;
        let key = json!({"provider":"esa","accessId":"demo","secret":"test","zone":"example.org"});
        let mut provider = Provider::new(&http, &key);
        provider.send = |r, a, m| {
            if a == "esa:CreateRecord"
                && r.try_clone()
                    .unwrap()
                    .build()?
                    .url()
                    .query()
                    .unwrap()
                    .contains("second")
            {
                bail!("fake provider failure")
            }
            fake(r, a, m)
        };
        let mut state = Published {
            records: vec![],
            undo: vec![],
        };
        assert!(
            provider
                .publish(OWNER, &["apex".into(), "second".into()], &mut state)
                .is_err()
        );
        assert_eq!(state.undo.len(), 1);
        provider.undo(state.undo.pop().unwrap())
    }
}
