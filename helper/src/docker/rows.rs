//! Normalize the several Docker CLI output formats into the desktop protocol.
use chrono::{DateTime, SecondsFormat};
use serde_json::{Value, json};
use std::collections::HashMap;
pub(super) fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub(super) fn array(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn strings(v: &Value) -> Vec<&str> {
    if let Some(s) = v.as_str().filter(|s| !s.is_empty()) {
        vec![s]
    } else {
        array(v)
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .collect()
    }
}
fn first<'a>(values: &[&'a str]) -> &'a str {
    values
        .iter()
        .copied()
        .find(|v| !v.trim().is_empty())
        .unwrap_or_default()
}
fn number(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| string(v).parse().ok())
        .unwrap_or_default()
}
pub(super) fn lines(s: &str) -> impl Iterator<Item = &str> {
    s.lines().map(str::trim).filter(|l| !l.is_empty())
}
pub(super) fn csv(s: &str) -> impl Iterator<Item = &str> {
    s.split(',').map(str::trim).filter(|l| !l.is_empty())
}
fn objects(s: &str) -> impl Iterator<Item = Value> + '_ {
    lines(s)
        .filter_map(|l| serde_json::from_str(l).ok())
        .filter(Value::is_object)
}
fn label<'a>(s: &'a str, key: &str) -> &'a str {
    csv(s)
        .find_map(|l| l.strip_prefix(key)?.strip_prefix('='))
        .unwrap_or_default()
}
fn optional(v: &mut Value, key: &str, s: &str) {
    if !s.is_empty() {
        v[key] = json!(s);
    }
}
fn state(s: &str) -> String {
    first(&[s, "created"]).to_lowercase()
}
fn created(s: &str) -> String {
    DateTime::parse_from_rfc3339(s)
        .or_else(|_| DateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S %z %Z"))
        .map(|dt| dt.to_utc().to_rfc3339_opts(SecondsFormat::Secs, true))
        .unwrap_or_else(|_| s.to_owned())
}
pub(super) fn container_rows(input: &str, stats: &str) -> Value {
    let stats = objects(stats)
        .map(|r| (string(&r["Name"]).to_owned(), r))
        .collect::<HashMap<_, _>>();
    let rows = objects(input)
        .map(|r| {
            let name = string(&r["Names"]);
            let stat = stats.get(name).unwrap_or(&Value::Null);
            let mem = string(&stat["MemUsage"]);
            let (usage, limit) = mem.split_once('/').unwrap_or((mem, ""));
            let cpu = string(&stat["CPUPerc"])
                .trim()
                .trim_end_matches('%')
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())
                .unwrap_or(0.);
            let ports = csv(string(&r["Ports"]))
                .map(|s| {
                    let (host, container) = s.split_once("->").unwrap_or(("", s));
                    json!({"host":host,"container":container})
                })
                .collect::<Vec<_>>();
            let networks = csv(string(&r["Networks"]))
                .map(|s| json!({"name":s,"ip":"","gateway":""}))
                .collect::<Vec<_>>();
            let mut data = json!({
                "id": string(&r["ID"]), "name": name, "image": string(&r["Image"]),
                "state": state(string(&r["State"])), "status": string(&r["Status"]),
                "ports": ports, "networks": networks, "cpuPercent": cpu,
                "memUsage": usage.trim(), "memLimit": limit.trim(),
                "createdAt": created(string(&r["CreatedAt"]))
            });
            let labels = string(&r["Labels"]);
            optional(
                &mut data,
                "composeProject",
                label(labels, "com.docker.compose.project"),
            );
            optional(
                &mut data,
                "composeService",
                label(labels, "com.docker.compose.service"),
            );
            data
        })
        .collect();
    Value::Array(rows)
}
fn entries(v: &Value) -> impl Iterator<Item = (&String, &Value)> {
    v.as_object().into_iter().flatten()
}
pub(super) fn detail(kind: &str, item: &Value) -> Value {
    let name = string(&item["Name"]);
    if kind == "volume" {
        let mut value = json!({
            "name": name, "driver": string(&item["Driver"]),
            "mountpoint": string(&item["Mountpoint"])
        });
        optional(&mut value, "createdAt", string(&item["CreatedAt"]));
        optional(&mut value, "scope", string(&item["Scope"]));
        return value;
    }
    if kind == "network" {
        let containers = entries(&item["Containers"])
            .map(
                |(_, c)| json!({"name":string(&c["Name"]),"ipv4Address":string(&c["IPv4Address"])}),
            )
            .collect::<Vec<_>>();
        let mut value = json!({
            "id": string(&item["Id"]), "name": name, "driver": string(&item["Driver"]),
            "scope": string(&item["Scope"]), "containers": containers
        });
        let config = &item["IPAM"]["Config"][0];
        optional(&mut value, "subnet", string(&config["Subnet"]));
        optional(&mut value, "gateway", string(&config["Gateway"]));
        return value;
    }
    let config = &item["Config"];
    let host = &item["HostConfig"];
    let ns = &item["NetworkSettings"];
    let networks = entries(&ns["Networks"])
        .map(|(name, n)| {
            json!({
                "name": name, "ip": string(&n["IPAddress"]), "gateway": string(&n["Gateway"])
            })
        })
        .collect::<Vec<_>>();
    let mounts = array(&item["Mounts"])
        .iter()
        .map(|r| {
            let mode = string(&r["Mode"]);
            let rw = r["RW"].as_bool().map(|b| b.to_string()).unwrap_or_default();
            json!({
                "type": string(&r["Type"]), "source": string(&r["Source"]),
                "destination": string(&r["Destination"]), "mode": first(&[mode,&rw])
            })
        })
        .collect::<Vec<_>>();
    let mut ports = vec![];
    for (target, b) in entries(&ns["Ports"]) {
        if array(b).is_empty() {
            ports.push(json!({"host":"","container":target}));
        }
        for bind in array(b) {
            let ip = string(&bind["HostIp"]);
            let port = string(&bind["HostPort"]);
            let addr = match (ip, port) {
                ("", v) | (v, "") => v.to_string(),
                (ip, port) if ip.contains(':') => format!("[{ip}]:{port}"),
                _ => format!("{ip}:{port}"),
            };
            ports.push(json!({"host":addr,"container":target}));
        }
    }
    let mut value = json!({
        "id": string(&item["Id"]), "name": name.trim_start_matches('/'),
        "image": first(&[string(&config["Image"]),string(&item["Image"])]),
        "state": state(string(&item["State"]["Status"])),
        "platform": string(&item["Platform"]),
        "restartPolicy": first(&[string(&host["RestartPolicy"]["Name"]),"no"]),
        "env": strings(&config["Env"]), "workingDir": string(&config["WorkingDir"]),
        "networks": networks, "mounts": mounts, "ports": ports
    });
    optional(&mut value, "hostname", string(&config["Hostname"]));
    optional(&mut value, "networkMode", string(&host["NetworkMode"]));
    for (key, source) in [("entrypoint", "Entrypoint"), ("cmd", "Cmd")] {
        let values = strings(&config[source]);
        if !values.is_empty() {
            value[key] = json!(values);
        }
    }
    value
}
pub(super) fn list_rows(kind: &str, input: &str) -> Value {
    let rows = objects(input)
        .map(|row| match kind {
            "image" => {
                let repo = string(&row["Repository"]);
                let tag = string(&row["Tag"]);
                let full = if matches!(tag, "" | "<none>") {
                    repo.to_owned()
                } else {
                    format!("{repo}:{tag}")
                };
                json!({
                    "id": string(&row["ID"]), "repoTag": full, "size": string(&row["Size"]),
                    "created": first(&[string(&row["CreatedSince"]),string(&row["CreatedAt"])]),
                    "dangling": repo == "<none>" || tag == "<none>"
                })
            }
            "network" => json!({
                "id": string(&row["ID"]), "name": string(&row["Name"]),
                "driver": string(&row["Driver"]), "scope": string(&row["Scope"])
            }),
            _ => {
                let mut v = json!({"name":string(&row["Name"]),"driver":string(&row["Driver"])});
                optional(&mut v, "mountpoint", string(&row["Mountpoint"]));
                v
            }
        })
        .collect();
    Value::Array(rows)
}
pub(super) fn df(input: &str) -> Value {
    let empty = json!({"total":0,"active":0,"size":"","reclaimable":""});
    let mut result = json!({"images":empty,"containers":empty,"volumes":empty});
    for r in objects(input) {
        let key = match string(&r["Type"]).to_lowercase().as_str() {
            "images" => "images",
            "containers" => "containers",
            "local volumes" | "volumes" => "volumes",
            _ => continue,
        };
        result[key] = json!({
            "total": number(&r["TotalCount"]), "active": number(&r["Active"]),
            "size": string(&r["Size"]), "reclaimable": string(&r["Reclaimable"])
        });
    }
    result
}
// Compose releases have variously emitted arrays or concatenated JSON
// objects. Notices before and between records do not invalidate the rows.
fn compose_rows(mut input: &str) -> Vec<Value> {
    let mut rows = vec![];
    while let Some(pos) = input.find(['{', '[']) {
        input = &input[pos..];
        let mut stream = serde_json::Deserializer::from_str(input).into_iter::<Value>();
        match stream.next() {
            Some(Ok(v)) => {
                input = &input[stream.byte_offset()..];
                match v {
                    Value::Array(xs) => rows.extend(xs.into_iter().filter(Value::is_object)),
                    Value::Object(_) => rows.push(v),
                    _ => {}
                }
            }
            _ => input = &input[1..],
        }
    }
    rows
}
pub(super) fn projects(s: &str) -> Value {
    let rows = compose_rows(s)
        .into_iter()
        .map(|r| {
            let field = |a: &str, b: &str| first(&[string(&r[a]), string(&r[b])]);
            let raw = field("Status", "status");
            let low = raw.to_lowercase();
            let status = [
                ("restart", "restarting"),
                ("running", "running"),
                ("paused", "paused"),
                ("exited", "stopped"),
                ("stopped", "stopped"),
            ]
            .into_iter()
            .find_map(|(k, v)| low.contains(k).then_some(v))
            .unwrap_or(if low.is_empty() { "" } else { "partial" });
            let mut value = json!({
                "name": field("Name","name"), "configFiles": field("ConfigFiles","configFiles"),
                "status": status, "services": []
            });
            optional(&mut value, "rawStatus", raw);
            value
        })
        .collect();
    Value::Array(rows)
}
fn ports(r: &Value, compose: bool) -> Vec<String> {
    if compose && r["Publishers"].is_array() {
        return array(&r["Publishers"])
            .iter()
            .filter_map(|p| {
                let target = number(&p["TargetPort"]);
                let src = number(&p["PublishedPort"]);
                if target == 0 && src == 0 {
                    return None;
                }
                let mut dst = target.to_string();
                let protocol = string(&p["Protocol"]);
                if !protocol.is_empty() {
                    dst.push('/');
                    dst.push_str(protocol);
                }
                if src == 0 {
                    return Some(dst);
                }
                Some(match string(&p["URL"]) {
                    "" | "0.0.0.0" | "::" => format!("{src}:{dst}"),
                    url => format!("{url}:{src}:{dst}"),
                })
            })
            .collect();
    }
    let s = first(&[
        if compose {
            string(&r["Publishers"])
        } else {
            ""
        },
        string(&r["Ports"]),
    ]);
    csv(s.trim_matches(['[', ']']))
        .map(|s| s.trim_matches('"').to_owned())
        .filter(|s| !s.is_empty())
        .collect()
}
pub(super) fn services(input: &str, compose: bool) -> Value {
    let rows = compose_rows(input)
        .into_iter()
        .map(|r| {
            let name = first(&[string(&r["Names"]), string(&r["Name"])]);
            let labels = first(&[string(&r["Labels"]), string(&r["Label"])]);
            let service = first(&[
                string(&r["Service"]),
                label(labels, "com.docker.compose.service"),
                name,
            ]);
            let mut row = json!({
                "name": service, "image": string(&r["Image"]),
                "status": first(&[string(&r["State"]),string(&r["Status"])]),
                "ports": ports(&r,compose)
            });
            optional(&mut row, "container", name);
            row
        })
        .collect();
    Value::Array(rows)
}
