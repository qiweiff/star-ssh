use super::*;
use reqwest::blocking::{Client, Response};
const SOCKET: &str = "/var/run/docker.sock";
pub(super) fn service() -> Service {
    Service {
        name: "star-ssh-nginx-docker".into(),
        description: "StarSSH Docker website backend sync".into(),
        start: "site-certs website watch-docker".into(),
        after: "docker".into(),
        enable_on_start: true,
        ..Default::default()
    }
}
pub(super) fn upstream(n: &str) -> String {
    format!("_star_ssh_docker_{}", &sha(n)[..32])
}
pub(super) fn path(n: &str) -> PathBuf {
    Path::new("/run/star-ssh-nginx-docker")
        .join(upstream(n))
        .join("backend.inc")
}
pub(super) fn config(n: &str) -> String {
    format!(
        "upstream {} {{\n    server 127.0.0.1:1 down;\n    include \"{}/*.inc\";\n}}\n\n",
        upstream(n),
        path(n).parent().unwrap().display()
    )
}
pub(super) fn server(address: &str) -> String {
    format!("    server {address};\n")
}
pub(super) fn parse(target: &str) -> Result<(&str, u16)> {
    let (name, p) = target
        .split_once(':')
        .context("请选择或输入容器内部端口，格式为 容器名:内部端口")?;
    ensure!(valid(name), "请输入有效的 Docker 容器名");
    Ok((name, port(p)?))
}
fn valid(name: &str) -> bool {
    Regex::new("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$")
        .unwrap()
        .is_match(name)
}
fn client() -> Result<Client> {
    Ok(Client::builder()
        .unix_socket(SOCKET)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()?)
}
fn inspect(c: &Client, n: &str) -> Result<Value> {
    ensure!(valid(n), "请输入有效的 Docker 容器名");
    let v: Value = c
        .get(format!("http://docker/containers/{n}/json"))
        .send()?
        .error_for_status()?
        .json()?;
    ensure!(
        v["Name"] == format!("/{n}") && yes(&v["State"], "Running"),
        "找不到正在运行的 Docker 容器 {n}，请使用完整容器名"
    );
    Ok(v)
}
fn ip(v: &Value) -> Option<IpAddr> {
    ["IPAddress", "GlobalIPv6Address"]
        .iter()
        .filter_map(|k| s(v, k).parse::<IpAddr>().ok())
        .map(|ip| ip.to_canonical())
        .find(|ip| {
            !ip.is_loopback()
                && !ip.is_multicast()
                && !ip.is_unspecified()
                && match ip {
                    IpAddr::V4(a) => !a.is_link_local() && !a.is_broadcast(),
                    IpAddr::V6(a) => !a.is_unicast_link_local(),
                }
        })
}
pub(super) fn resolve(t: &str, network: &str) -> Result<(String, String, String)> {
    let (n, p) = parse(t)?;
    let c = client()?;
    let v = inspect(&c, n)?;
    let mut out = None;
    for (k, endpoint) in v["NetworkSettings"]["Networks"]
        .as_object()
        .context("容器缺少可用网络")?
    {
        if !network.is_empty() && k != network {
            continue;
        }
        let Some(addr) = ip(endpoint) else { continue };
        let id = s(endpoint, "NetworkID");
        if !valid(id) {
            continue;
        }
        let detail: Value = c
            .get(format!("http://docker/networks/{id}"))
            .send()?
            .error_for_status()?
            .json()?;
        if detail["Driver"] != "bridge" {
            continue;
        }
        ensure!(
            out.is_none(),
            "容器连接了多个桥接网络，请填写 Docker 网络名称"
        );
        out = Some((
            format!("{n}:{p}"),
            k.clone(),
            SocketAddr::new(addr, p).to_string(),
        ))
    }
    out.context("容器在所选 Docker 桥接网络中没有可用地址")
}
pub(super) fn reachable(addr: &str) -> bool {
    addr.parse::<SocketAddr>()
        .is_ok_and(|a| TcpStream::connect_timeout(&a, Duration::from_millis(500)).is_ok())
}
fn listener(line: &str, addresses: &[IpAddr]) -> Option<u16> {
    let fields: Vec<_> = line.split_whitespace().take(4).collect();
    if fields.get(3) != Some(&"0A") {
        return None;
    }
    let addr = nginx::proc_addr(fields[1])?;
    addresses
        .iter()
        .any(|a| a == &addr.ip() || addr.ip().is_unspecified() && (addr.is_ipv6() || a.is_ipv4()))
        .then_some(addr.port())
}
pub(super) fn ports(f: Flags) -> Result<Value> {
    let v = inspect(&client()?, f.req("--container")?.trim())?;
    let mut ports = BTreeMap::new();
    if let Some(exposed) = v["Config"]["ExposedPorts"].as_object() {
        for name in exposed.keys() {
            if let Some(p) = name.strip_suffix("/tcp").and_then(|p| port(p).ok()) {
                ports.insert(p, false);
            }
        }
    }
    let network = f.get("--docker-network");
    let addresses: Vec<_> = v["NetworkSettings"]["Networks"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(n, _)| network.is_empty() || n.as_str() == network)
        .filter_map(|(_, e)| ip(e))
        .collect();
    let sandbox = Path::new(s(&v["NetworkSettings"], "SandboxKey"));
    if let Some(pid) = v["State"]["Pid"]
        .as_u64()
        .filter(|p| *p > 0 && sandbox.is_absolute())
        && let (Ok(a), Ok(b)) = (
            fs::metadata(sandbox),
            fs::metadata(format!("/proc/{pid}/ns/net")),
        )
        && a.dev() == b.dev()
        && a.ino() == b.ino()
    {
        for file in ["tcp", "tcp6"] {
            for line in fs::read_to_string(format!("/proc/{pid}/net/{file}"))
                .unwrap_or_default()
                .lines()
            {
                if let Some(p) = listener(line, &addresses) {
                    ports.insert(p, true);
                }
            }
        }
    }
    let mut list: Vec<_> = ports.into_iter().collect();
    list.sort_by_key(|(_, up)| !*up);
    Ok(Value::Array(
        list.into_iter()
            .map(|(p, listening)| json!({"port":p,"listening":listening}))
            .collect(),
    ))
}
fn sites() -> Result<Vec<Value>> {
    Ok(website::records()?
        .into_iter()
        .filter(|v| v["backendMode"] == "docker")
        .collect())
}
pub(super) fn stop_unused() {
    if sites().is_ok_and(|v| v.is_empty()) {
        let _ = service().remove();
    }
}
fn sync(c: &Client, initial: bool) -> Result<Option<Duration>> {
    let records = sites()?;
    if records.is_empty() {
        return Ok(None);
    }
    let mut filters = vec![];
    for v in &records {
        filters.push(format!("^/?{}$", regex::escape(parse(s(v, "target"))?.0)))
    }
    let missing = !Path::new(SOCKET).exists();
    let containers: Vec<Value> = if missing {
        vec![]
    } else {
        c.get("http://docker/containers/json")
            .query(&[(
                "filters",
                json!({"name":filters,"status":["running"]}).to_string(),
            )])
            .send()?
            .error_for_status()?
            .json()?
    };
    let mut pending = missing;
    let mut updates = vec![];
    for v in records {
        let n = s(&v, "name");
        let (name, p) = parse(s(&v, "target"))?;
        let endpoint = containers
            .iter()
            .find(|a| {
                a["Names"]
                    .as_array()
                    .is_some_and(|names| names.iter().any(|n| n == &format!("/{name}")))
            })
            .and_then(|a| ip(&a["NetworkSettings"]["Networks"][s(&v, "dockerNetwork")]));
        let file = path(n);
        let old = if file.try_exists()? {
            Some(text(&file)?)
        } else {
            None
        };
        let desired = endpoint.and_then(|ip| {
            let addr = SocketAddr::new(ip, p).to_string();
            let data = server(&addr);
            if Some(&data) == old.as_ref() || reachable(&addr) {
                Some(data)
            } else {
                pending = true;
                None
            }
        });
        if old != desired {
            updates.push((v, file, desired))
        }
    }
    if initial || !updates.is_empty() {
        let _lock = nginx_lock()?;
        transaction(|t| {
            for (v, p, data) in updates {
                let n = s(&v, "name");
                if !website::path(n).exists() || website::record(n)?["revision"] != v["revision"] {
                    continue;
                }
                t.change(p, data.as_deref().map(str::as_bytes), 0o600)?
            }
            if nginx::pid()?.is_some() {
                nginx::activate(false)?
            }
            Ok(())
        })?;
    }
    Ok(Some(Duration::from_secs(if pending { 3 } else { 60 })))
}
fn relevant(event: &Value, records: &[Value]) -> bool {
    let name = s(&event["Actor"]["Attributes"], "name").trim_start_matches('/');
    name.is_empty()
        || event["Action"] == "rename"
        || records.iter().any(|r| {
            if event["Type"] == "network" {
                r["dockerNetwork"] == name
            } else {
                parse(s(r, "target")).is_ok_and(|(n, _)| n == name)
            }
        })
}
pub(super) fn watch() -> Result<Value> {
    use std::{
        io::{BufRead, BufReader},
        sync::mpsc,
        thread,
    };
    let c = client()?;
    let (tx, rx) = mpsc::sync_channel(1);
    let events = c.clone();
    thread::spawn(move || {
        loop {
            let stream = || -> Result<Response> {
                Ok(events.get("http://docker/events").query(&[("filters",r#"{"type":["network","container"],"event":["start","die","rename","destroy","connect","disconnect"]}"#)]).timeout(Duration::from_secs(3600)).send()?.error_for_status()?)
            };
            if let Ok(response) = stream() {
                // Also reconcile on reconnect to close the gap between streams.
                if let Err(mpsc::TrySendError::Disconnected(_)) = tx.try_send(()) {
                    return;
                }
                let mut cache = None;
                for line in BufReader::new(response).lines().map_while(Result::ok) {
                    if let Ok(event) = serde_json::from_str::<Value>(&line) {
                        let changed = fs::metadata(root("websites"))
                            .and_then(|m| m.modified())
                            .ok();
                        if cache.as_ref().map(|(t, _)| *t) != changed || changed.is_none() {
                            cache = changed.zip(sites().ok());
                        }
                        let wake = cache.as_ref().is_none_or(|(_, r)| relevant(&event, r));
                        if changed.is_some_and(|t| {
                            t.elapsed().unwrap_or_default() < Duration::from_secs(2)
                        }) {
                            cache = None;
                        }
                        if wake && let Err(mpsc::TrySendError::Disconnected(_)) = tx.try_send(()) {
                            return;
                        }
                    }
                }
            }
            sleep(Duration::from_secs(3))
        }
    });
    let mut initial = true;
    loop {
        let retry = match sync(&c, initial) {
            Ok(None) => return Ok(Value::Null),
            Ok(Some(d)) => {
                initial = false;
                d
            }
            Err(e) => {
                eprintln!("{e}");
                Duration::from_secs(5)
            }
        };
        let _ = rx.recv_timeout(retry);
        sleep(Duration::from_millis(250))
    }
}
#[test]
fn listeners_and_events() {
    let addresses = ["172.18.0.2".parse().unwrap()];
    assert_eq!(
        listener("0: 00000000:1F90 00000000:0000 0A", &addresses),
        Some(8080)
    );
    assert_eq!(
        listener("1: 0100007F:2328 00000000:0000 0A", &addresses),
        None
    );
    assert_eq!(
        listener("2: 020012AC:2329 00000000:0000 0A", &addresses),
        Some(9001)
    );
    assert_eq!(
        listener("3: 030012AC:232A 00000000:0000 0A", &addresses),
        None
    );
    assert_eq!(
        listener("4: 00000000:232B 00000000:0000 01", &addresses),
        None
    );
    assert_eq!(
        listener(
            "0: 00000000000000000000000000000000:2382 00:0000 0A",
            &addresses
        ),
        Some(9090)
    );
    let bindings = [json!({"target":"orders-api:8080","dockerNetwork":"app-net"})];
    let start =
        json!({"Type":"container","Action":"start","Actor":{"Attributes":{"name":"/orders-api"}}});
    let network =
        json!({"Type":"network","Action":"disconnect","Actor":{"Attributes":{"name":"app-net"}}});
    for event in [start, network] {
        assert!(!relevant(&event, &[]));
        assert!(relevant(&event, &bindings));
    }
    assert!(relevant(&json!({"Action":"rename"}), &[]));
}
#[test]
fn endpoint() {
    assert!(parse("a/b:12").is_err());
    assert!(parse("test:65536").is_err());
    assert_eq!(parse("abc-foo:8080").unwrap().1, 8080);
    assert_eq!(
        ip(&json!({"IPAddress":"127.0.0.1","GlobalIPv6Address":"fd01::2"}))
            .unwrap()
            .to_string(),
        "fd01::2"
    );
}
