use super::*;
use std::net::IpAddr;
const FORMAT: &str = "frp 配置含有不支持的字段或格式，请核对原文件。原配置未修改";

fn zero(port: &u16) -> bool {
    *port == 0
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Auth {
    method: String,
    token: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Range {
    #[serde(default, skip_serializing_if = "zero")]
    single: u16,
    #[serde(default, skip_serializing_if = "zero")]
    start: u16,
    #[serde(default, skip_serializing_if = "zero")]
    end: u16,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Server {
    auth: Auth,
    #[serde(rename = "bindPort")]
    port: u16,
    #[serde(rename = "vhostHTTPPort", default, skip_serializing_if = "zero")]
    http: u16,
    #[serde(rename = "vhostHTTPSPort", default, skip_serializing_if = "zero")]
    https: u16,
    #[serde(rename = "allowPorts", default, skip_serializing_if = "Vec::is_empty")]
    allow: Vec<Range>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Client {
    auth: Auth,
    server_addr: String,
    server_port: u16,
    proxies: Vec<Proxy>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Proxy {
    name: String,
    #[serde(rename = "type")]
    protocol: String,
    #[serde(rename = "localIP")]
    local_ip: String,
    local_port: u16,
    #[serde(rename = "enabled")]
    _enabled: bool,
    #[serde(default, skip_serializing_if = "zero")]
    remote_port: u16,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    custom_domains: Vec<String>,
}
fn host(s: &str) -> bool {
    s.parse::<IpAddr>().is_ok()
        || (!s.is_empty()
            && s.len() <= 253
            && !s
                .chars()
                .any(|c| ":/\\@?#[]".contains(c) || c.is_whitespace() || c.is_control()))
}
// The visual editor only manages a canonical subset. Refuse a config that
// would lose any fields when the next save normalizes it.
fn canonical<T: serde::de::DeserializeOwned + Serialize>(data: &[u8]) -> Result<T> {
    let value: T = serde_json::from_slice(data).map_err(|_| anyhow!(FORMAT))?;
    let bytes = serde_json::to_vec(&value)?;
    ensure!(
        !bytes.windows(2).any(|w| w == b"{{")
            && !data.windows(2).any(|w| w == b"{{")
            && serde_json::from_slice::<Value>(&bytes)? == serde_json::from_slice::<Value>(data)?,
        FORMAT
    );
    Ok(value)
}
pub(super) fn validate(id: &str, data: &[u8]) -> Result<()> {
    let auth = match id {
        "frps" => {
            let s: Server = canonical(data)?;
            ensure!(
                s.port != 0
                    && s.port != s.http
                    && s.port != s.https
                    && (s.http == 0 || s.http != s.https),
                "请检查通信端口及 HTTP、HTTPS 入口端口，端口不能重复"
            );
            for r in s.allow {
                ensure!(
                    if r.single != 0 {
                        r.start == 0 && r.end == 0
                    } else {
                        r.start != 0 && r.start <= r.end
                    },
                    "允许的端口范围无效"
                );
            }
            s.auth
        }
        "frpc" => {
            let c: Client = canonical(data)?;
            ensure!(
                c.server_port != 0 && host(&c.server_addr),
                "请检查服务端地址、通信端口及隧道列表"
            );
            let mut seen = HashSet::new();
            for p in c.proxies {
                ensure!(
                    !p.name.trim().is_empty() && seen.insert(p.name),
                    "隧道名称不能为空或重复"
                );
                ensure!(
                    host(&p.local_ip) && p.local_port != 0,
                    "请检查隧道本地地址和端口"
                );
                match p.protocol.as_str() {
                    "tcp" | "udp" => ensure!(
                        p.remote_port != 0 && p.custom_domains.is_empty(),
                        "TCP 和 UDP 隧道需要指定远端端口"
                    ),
                    "http" | "https" => ensure!(
                        p.remote_port == 0
                            && p.custom_domains.len() == 1
                            && host(&p.custom_domains[0]),
                        "HTTP 和 HTTPS 隧道需要指定一个域名"
                    ),
                    _ => bail!("不支持该隧道协议"),
                }
            }
            c.auth
        }
        _ => bail!(FORMAT),
    };
    ensure!(
        auth.method == "token" && !auth.token.trim().is_empty(),
        "请填写认证 Token"
    );
    Ok(())
}
