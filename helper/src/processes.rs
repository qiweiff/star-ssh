use crate::{
    system::{read, uint, uptime, users},
    version,
};
use anyhow::{Result, bail, ensure};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    net::Ipv4Addr,
    thread::sleep,
    time::{Duration, Instant},
};

struct Stat {
    sampled: Instant,
    name: String,
    state: String,
    ppid: u32,
    priority: i64,
    nice: i64,
    ticks: u64,
    start: u64,
}
fn parse_stat(data: &str) -> Option<Stat> {
    // comm may contain spaces or any number of closing parentheses.
    let (_, rest) = data.split_once('(')?;
    let (name, tail) = rest.rsplit_once(')')?;
    let f: Vec<_> = tail.split_whitespace().take(20).collect();
    if f.len() != 20 {
        return None;
    }
    Some(Stat {
        sampled: Instant::now(),
        name: name.into(),
        state: f[0].into(),
        ppid: f[1].parse().ok()?,
        priority: f[15].parse().ok()?,
        nice: f[16].parse().ok()?,
        ticks: uint(f[11]).saturating_add(uint(f[12])),
        start: f[19].parse().ok()?,
    })
}

fn endpoint(hex: &str) -> Option<(String, u16)> {
    let (addr, port) = hex.split_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    if port == 0 || !addr.is_ascii() {
        return None;
    }
    let address = match addr.len() {
        8 => Ipv4Addr::from(u32::from_str_radix(addr, 16).ok()?.to_ne_bytes()).to_string(),
        32 => {
            let mut groups = Vec::with_capacity(8);
            for i in (0..32).step_by(8) {
                let [a, b, c, d] = u32::from_str_radix(&addr[i..i + 8], 16).ok()?.to_ne_bytes();
                groups.push(format!("{a:02X}{b:02X}:{c:02X}{d:02X}"));
            }
            groups.join(":")
        }
        _ => return None,
    };
    Some((address, port))
}
type Ports = HashMap<String, Vec<(u16, &'static str, String)>>;
fn sockets() -> Ports {
    let mut out = Ports::new();
    for proto in ["tcp", "udp"] {
        for suffix in ["", "6"] {
            for line in read(format!("/proc/net/{proto}{suffix}")).lines().skip(1) {
                let f: Vec<_> = line.split_whitespace().take(10).collect();
                if f.len() != 10 || (proto == "tcp" && f[3] != "0A") {
                    continue;
                }
                if let Some((address, port)) = endpoint(f[1]) {
                    out.entry(f[9].into())
                        .or_default()
                        .push((port, proto, address))
                }
            }
        }
    }
    out
}
fn descriptors(root: &str, sockets: &Ports, v: &mut Value) {
    let mut ports = BTreeSet::new();
    let Ok(entries) = fs::read_dir(format!("{root}/fd")) else {
        return;
    };
    let mut count = 0;
    for fd in entries.flatten() {
        count += 1;
        if let Ok(p) = fs::read_link(fd.path())
            && let Some(i) = p
                .to_str()
                .and_then(|s| s.strip_prefix("socket:["))
                .and_then(|s| s.strip_suffix(']'))
            && let Some(socket) = sockets.get(i)
        {
            ports.extend(socket.iter())
        }
    }
    if count > 0 {
        v["fdCount"] = count.into()
    }
    if !ports.is_empty() {
        v["listeningPorts"] = ports
            .into_iter()
            .map(|(p, proto, addr)| json!({"port":p,"protocol":proto,"address":addr}))
            .collect()
    }
}
fn process(
    pid: u32,
    first: &BTreeMap<u32, Stat>,
    hz: f64,
    boot: chrono::DateTime<Utc>,
    users: &HashMap<String, String>,
    sockets: &Ports,
) -> Option<Value> {
    let root = format!("/proc/{pid}");
    let file = |name: &str| read(format!("{root}/{name}"));
    let now = parse_stat(&file("stat"))?;
    let old = first.get(&pid)?;
    if now.start != old.start {
        return None;
    } // PID recycled between samples
    let mut v = json!({"pid":pid,"ppid":now.ppid,"name":now.name,"state":now.state});
    if now.priority != 0 {
        v["priority"] = now.priority.into()
    }
    if now.nice != 0 {
        v["nice"] = now.nice.into()
    }
    if let Some(parent) = first.get(&now.ppid) {
        v["parentName"] = json!(parent.name)
    }
    let elapsed = now.sampled.duration_since(old.sampled).as_secs_f64();
    if now.ticks > old.ticks && elapsed > 0. {
        v["cpuPercent"] = json!((now.ticks - old.ticks) as f64 / hz / elapsed * 100.)
    }
    if now.start != 0
        && let Some(t) =
            boot.checked_add_signed(chrono::Duration::seconds((now.start as f64 / hz) as i64))
    {
        v["startedAt"] = t.to_rfc3339_opts(SecondsFormat::Secs, true).into()
    }
    let cmd = file("cmdline").trim_end_matches('\0').replace('\0', " ");
    v["command"] = json!(if cmd.trim().is_empty() {
        now.name.as_str()
    } else {
        cmd.trim()
    });
    for (name, key) in [("exe", "executable"), ("cwd", "cwd")] {
        if let Ok(link) = fs::read_link(format!("{root}/{name}")) {
            v[key] = link.display().to_string().into()
        }
    }
    if let Some(cg) = file("cgroup")
        .lines()
        .map(str::trim)
        .find(|s| !s.is_empty())
    {
        v["cgroup"] = cg.into()
    }
    for line in file("status").lines().chain(file("io").lines()) {
        let Some((k, s)) = line.split_once(':') else {
            continue;
        };
        let (field, scale) = match k {
            "Uid" => {
                if let Some(id) = s.split_whitespace().next() {
                    v["user"] = json!(users.get(id).map_or(id, String::as_str));
                }
                continue;
            }
            "VmRSS" => ("memoryRss", 1024),
            "VmSize" => ("memoryVsz", 1024),
            "Threads" => ("threads", 1),
            "read_bytes" => ("readBytes", 1),
            "write_bytes" => ("writeBytes", 1),
            _ => continue,
        };
        let n = uint(s).saturating_mul(scale);
        if n != 0 {
            v[field] = n.into()
        }
    }
    descriptors(&root, sockets, &mut v);
    Some(v)
}
pub fn list() -> Value {
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    let hz = if hz > 0 { hz as f64 } else { 100. };
    let boot = Utc::now() - chrono::Duration::seconds(uptime() as i64);
    let first: BTreeMap<_, _> = fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse::<u32>().ok()?;
            if pid == std::process::id() {
                return None;
            }
            Some((pid, parse_stat(&read(entry.path().join("stat")))?))
        })
        .collect();
    sleep(Duration::from_millis(300));
    let sockets = sockets();
    let users = users();
    let rows: Vec<_> = first
        .keys()
        .filter_map(|pid| process(*pid, &first, hz, boot, &users, &sockets))
        .collect();
    let mut v = version();
    let m = v.as_object_mut().unwrap();
    m.remove("goarch");
    m.remove("goos");
    v["collectedAt"] = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true).into();
    v["processes"] = rows.into();
    v
}
fn options(args: &[String]) -> Result<(i32, i32)> {
    let mut pid = 0;
    let mut signal = libc::SIGTERM;
    let mut it = args.iter();
    while let Some(opt) = it.next() {
        match opt.as_str() {
            "--json" => (),
            "--pid" => {
                let Some(arg) = it.next() else {
                    bail!("missing --pid value")
                };
                pid = arg.parse::<i32>().unwrap_or(0);
                ensure!(pid > 0, "invalid pid")
            }
            "--signal" => {
                let Some(arg) = it.next() else {
                    bail!("missing --signal value")
                };
                let s = arg.trim().to_ascii_uppercase();
                signal = match s.strip_prefix("SIG").unwrap_or(&s) {
                    "TERM" | "15" => libc::SIGTERM,
                    "KILL" | "9" => libc::SIGKILL,
                    "INT" | "2" => libc::SIGINT,
                    "HUP" | "1" => libc::SIGHUP,
                    _ => bail!("unsupported signal: {arg}"),
                }
            }
            _ => bail!("unknown process-kill option: {opt}"),
        }
    }
    ensure!(pid > 0, "missing --pid");
    Ok((pid, signal))
}
pub fn kill(args: &[String]) -> Result<Value> {
    let (pid, signal) = options(args)?;
    // options rejects 0, negatives and overflow before a syscall can target a process group.
    if unsafe { libc::kill(pid, signal) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(json!({"ok":true,"pid":pid,"signal":signal}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn proc_parsing() {
        let s = parse_stat("5 (A) B) T 1 2 3 4 5 6 7 8 9 10 11 12 13 14 -5 -6 17 18 19").unwrap();
        assert_eq!(
            (s.name.as_str(), s.ticks, s.priority, s.nice, s.start),
            ("A) B", 23, -5, -6, 19)
        );
        assert!(parse_stat("1 (truncated) T 1").is_none());
        assert_eq!(endpoint("0100007F:0050"), Some(("127.0.0.1".into(), 80)));
        assert_eq!(
            endpoint("00000000000000000000000001000000:1F90").unwrap().0,
            "0000:0000:0000:0000:0000:0000:0000:0001"
        );
        for invalid in ["bad", "xyz:abcd", "00000000:FFFFF", "00000000:0000"] {
            assert!(endpoint(invalid).is_none())
        }
    }
    #[test]
    fn signal_bounds_and_real_child() -> Result<()> {
        for pid in ["0", "-1", "2147483648", "x"] {
            assert!(options(&["--pid".into(), pid.into()]).is_err())
        }
        for s in ["INT", "SIGKILL", "hup", "15"] {
            assert!(options(&["--pid".into(), "1".into(), "--signal".into(), s.into()]).is_ok())
        }
        assert!(options(&["--pid".into(), "1".into(), "--signal".into(), "0".into()]).is_err());
        let mut child = std::process::Command::new("sleep").arg("3").spawn()?;
        kill(&["--pid".into(), child.id().to_string()])?;
        assert!(!child.wait()?.success());
        Ok(())
    }
}
