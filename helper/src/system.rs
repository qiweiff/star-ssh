use crate::version;
use anyhow::{Result, ensure};
use chrono::{Local, SecondsFormat, Utc};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    ffi::CString,
    fs,
    mem::MaybeUninit,
    path::Path,
    process::Command,
};

pub fn read(path: impl AsRef<Path>) -> String {
    fs::read(path)
        .map(|s| String::from_utf8_lossy(&s).into_owned())
        .unwrap_or_default()
}
fn fields(data: &str, sep: char) -> HashMap<&str, &str> {
    data.lines()
        .map(str::trim)
        .filter(|l| !l.starts_with('#'))
        .filter_map(|l| l.split_once(sep))
        .map(|(k, v)| (k.trim(), v.trim().trim_matches('"')))
        .collect()
}
pub fn uint(s: &str) -> u64 {
    s.split_whitespace()
        .next()
        .and_then(|v| v.parse().ok())
        .unwrap_or_default()
}
pub fn uptime() -> f64 {
    read("/proc/uptime")
        .split_whitespace()
        .next()
        .and_then(|f| f.parse().ok())
        .unwrap_or_default()
}
pub fn users() -> HashMap<String, String> {
    read("/etc/passwd")
        .lines()
        .filter_map(|l| {
            let mut f = l.split(':');
            let name = f.next()?;
            let uid = f.nth(1)?;
            Some((uid.into(), name.into()))
        })
        .collect()
}
fn threads() -> usize {
    let mut mask = MaybeUninit::<libc::cpu_set_t>::zeroed();
    // sched_getaffinity reflects cpusets, independently of CFS quotas.
    unsafe {
        if libc::sched_getaffinity(0, size_of::<libc::cpu_set_t>(), mask.as_mut_ptr()) == 0 {
            return (libc::CPU_COUNT(&mask.assume_init()) as usize).max(1);
        }
    }
    std::thread::available_parallelism().map_or(1, usize::from)
}
fn cpu_info(text: &str) -> Value {
    let mut sockets = HashSet::new();
    let mut cores = HashSet::new();
    let mut model = "";
    let mut per_socket = 0;
    let (mut socket, mut core) = ("0", "");
    for l in text.lines().chain([""]) {
        if l.trim().is_empty() {
            if !core.is_empty() {
                cores.insert((socket, core));
            }
            (socket, core) = ("0", "");
        } else if let Some((key, val)) = l.split_once(':') {
            let v = val.trim();
            match key.trim() {
                "model name" if model.is_empty() => model = v,
                "physical id" => {
                    socket = v;
                    sockets.insert(v);
                }
                "core id" => core = v,
                "cpu cores" if per_socket == 0 => per_socket = uint(v) as usize,
                _ => (),
            }
        }
    }
    let threads = threads();
    let count = if !cores.is_empty() {
        cores.len()
    } else if per_socket > 0 {
        per_socket.saturating_mul(sockets.len().max(1))
    } else {
        threads
    };
    let mut v = json!({"threads":threads,"cores":count});
    if !model.is_empty() {
        v["model"] = model.into()
    }
    v
}
fn load() -> Value {
    let text = read("/proc/loadavg");
    let mut f = text.split_whitespace();
    let mut n = || {
        f.next()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or_default()
    };
    json!({"oneMinute":n(),"fiveMinutes":n(),"fifteenMinutes":n()})
}
fn disk(mount: &str, device: &str, system: &str) -> Value {
    let mut v = json!({"mountPoint":mount,"totalBytes":0,"availableBytes":0,"usedBytes":0});
    if !device.is_empty() {
        v["device"] = device.into();
        v["fileSystem"] = system.into();
    }
    let Ok(name) = CString::new(mount) else {
        return v;
    };
    let mut buf = MaybeUninit::<libc::statfs>::uninit();
    // Only read the kernel result when statfs populated the whole struct.
    if unsafe { libc::statfs(name.as_ptr(), buf.as_mut_ptr()) } == 0 {
        let s = unsafe { buf.assume_init() };
        let block = s.f_bsize as u64;
        v["totalBytes"] = s.f_blocks.saturating_mul(block).into();
        v["availableBytes"] = s.f_bavail.saturating_mul(block).into();
        v["usedBytes"] = s
            .f_blocks
            .saturating_sub(s.f_bfree)
            .saturating_mul(block)
            .into();
        if s.f_files != 0 {
            v["inodes"] = s.f_files.into()
        }
        if s.f_ffree != 0 {
            v["freeInodes"] = s.f_ffree.into()
        }
    }
    v
}
fn storage(root_first: bool) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut disks = Vec::new();
    let mounts = read("/proc/mounts");
    for row in mounts.lines() {
        let mut f = row.split_whitespace();
        let (Some(dev), Some(path), Some(fs)) = (f.next(), f.next(), f.next()) else {
            continue;
        };
        if !dev.starts_with('/')
            || !matches!(
                fs,
                "ext2"
                    | "ext3"
                    | "ext4"
                    | "xfs"
                    | "btrfs"
                    | "zfs"
                    | "apfs"
                    | "hfs"
                    | "hfsplus"
                    | "ntfs"
                    | "exfat"
                    | "vfat"
            )
            || !seen.insert(path)
        {
            continue;
        }
        let d = disk(&path.replace("\\040", " "), dev, fs);
        if d["totalBytes"] != 0 {
            disks.push(d);
        }
    }
    if root_first || mounts.is_empty() {
        let root = disks
            .iter()
            .position(|d| d["mountPoint"] == "/")
            .map(|i| disks.remove(i))
            .unwrap_or_else(|| disk("/", "", ""));
        if root["totalBytes"] != 0 {
            disks.insert(0, root);
        }
    }
    disks
}
fn gpus() -> Vec<Value> {
    let mut results: Vec<_> = glob::glob("/proc/driver/nvidia/gpus/*/information")
        .unwrap()
        .flatten()
        .filter_map(|p| {
            let s = read(p);
            fields(&s, ':')
                .get("Model")
                .filter(|v| !v.is_empty())
                .map(|m| json!({"name":m}))
        })
        .collect();
    if results.is_empty()
        && let Ok(output) = Command::new("lspci").output()
    {
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let lower = line.to_lowercase();
            if ["vga", "3d", "display"].iter().any(|s| lower.contains(s)) {
                results.push(json!({"name":line.trim()}))
            }
        }
    }
    results
}
fn hostname() -> String {
    read("/proc/sys/kernel/hostname").trim().into()
}
pub fn info() -> Value {
    let mut v = version();
    let local = Local::now();
    let mut zone = read("/etc/timezone").trim().to_string();
    if zone.is_empty() {
        zone = fs::read_link("/etc/localtime")
            .ok()
            .and_then(|p| {
                p.strip_prefix("/usr/share/zoneinfo/")
                    .ok()
                    .map(|s| s.display().to_string())
            })
            .unwrap_or_else(|| local.format("%Z").to_string());
    }
    let utc = local
        .with_timezone(&Utc)
        .to_rfc3339_opts(SecondsFormat::Secs, true);
    v["collectedAt"] = json!(utc);
    v["time"] = json!({"local":local.to_rfc3339_opts(SecondsFormat::Secs,true),"utc":utc,"timezone":zone,"utcOffsetSeconds":local.offset().local_minus_utc()});
    let uid = unsafe { libc::getuid() }.to_string();
    v["username"] = json!(users().get(&uid).unwrap_or(&uid));
    v["uid"] = uid.into();
    v["gid"] = unsafe { libc::getgid() }.to_string().into();
    v["hostname"] = hostname().into();
    v["cpu"] = cpu_info(&read("/proc/cpuinfo"));
    v["cpuCount"] = v["cpu"]["threads"].clone();
    v["load"] = load();
    v["rootDisk"] = disk("/", "", "");
    let storage = storage(false);
    if !storage.is_empty() {
        v["storage"] = storage.into()
    }
    let gpu = gpus();
    if !gpu.is_empty() {
        v["gpus"] = gpu.into()
    }
    let os = read("/etc/os-release");
    let release = fields(&os, '=');
    if !release.is_empty() {
        v["osRelease"] = json!(release)
    }
    let mem = read("/proc/meminfo");
    let m = fields(&mem, ':');
    for (k, out) in [
        ("MemTotal", "memoryTotalKb"),
        ("MemFree", "memoryFreeKb"),
        ("MemAvailable", "memoryAvailableKb"),
    ] {
        if let Some(n) = m.get(k).map(|s| uint(s)).filter(|n| *n > 0) {
            v[out] = n.into()
        }
    }
    v
}

fn cpu_stats(s: &str) -> Value {
    let mut lines = s.lines();
    let mut first = lines.next().unwrap_or_default().split_whitespace();
    if first.next() != Some("cpu") {
        return json!({"total":0});
    }
    // Guest counters are already included in user and nice.
    let f: Vec<_> = first.take(8).map(uint).collect();
    if f.len() < 4 {
        return json!({"total":0});
    }
    let count = lines.take_while(|s| s.starts_with("cpu")).count();
    json!({"count":if count==0{threads()}else{count},"total":f.iter().copied().fold(0u64,u64::saturating_add),"idle":f[3],"user":f[0].saturating_add(f[1]),"system":f[2],"wait":f.get(4).copied().unwrap_or_default()})
}
fn networks(data: &str) -> Vec<Value> {
    data.lines()
        .filter_map(|l| {
            let (name, values) = l.split_once(':')?;
            let name = name.trim();
            if matches!(name, "" | "lo") {
                return None;
            }
            let mut f = values.split_whitespace();
            Some(json!({"name":name,"rxBytes":uint(f.next()?),"txBytes":uint(f.nth(7)?)}))
        })
        .collect()
}
fn devices(data: &str, sys: &Path) -> Vec<Value> {
    let names: HashSet<_> = fs::read_dir(sys)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|d| d.file_name().into_string().ok())
        .collect();
    data.lines().filter_map(|l|{
        let f:Vec<_>=l.split_whitespace().take(14).collect();
        if f.len()<14||!names.contains(f[2])||["loop","ram","zram"].iter().any(|prefix|f[2].starts_with(prefix)){return None}
        let mut d=json!({"name":f[2],"readBytes":uint(f[5]).saturating_mul(512),"writeBytes":uint(f[9]).saturating_mul(512),"operations":uint(f[3]).saturating_add(uint(f[7])),"millis":uint(f[6]).saturating_add(uint(f[10]))});
        if fs::read_dir(sys.join(f[2]).join("slaves")).is_ok_and(|mut it|it.next().is_some()){d["stacked"]=true.into()}
        Some(d)
    }).collect()
}
pub fn overview(details: bool) -> Result<Value> {
    let uptime = uptime();
    let cpu = cpu_stats(&fs::read_to_string("/proc/stat")?);
    ensure!(
        uptime > 0. && cpu["total"] != 0,
        "无法读取 CPU 计数器或系统运行时间"
    );
    let mem = read("/proc/meminfo");
    let m = fields(&mem, ':');
    let bytes = |k| uint(m.get(k).copied().unwrap_or("")).saturating_mul(1024);
    let cache = bytes("Cached").saturating_add(bytes("Buffers"));
    let free = bytes("MemFree");
    let available = if m.contains_key("MemAvailable") {
        bytes("MemAvailable")
    } else {
        free.saturating_add(cache)
    };
    let mut v = json!({"uptime":uptime,"cpu":cpu,"load":load(),"memory":{"total":bytes("MemTotal"),"available":available,"free":free,"cache":cache,"swapTotal":bytes("SwapTotal"),"swapFree":bytes("SwapFree")},"networks":networks(&read("/proc/net/dev")),"disks":devices(&read("/proc/diskstats"),Path::new("/sys/block"))});
    if details {
        v["details"] = json!({"hostname":hostname(),"os":fields(&read("/etc/os-release"),'=').get("PRETTY_NAME").copied().unwrap_or(""),"kernel":read("/proc/sys/kernel/osrelease").trim(),"arch":version()["goarch"],"cpu":cpu_info(&read("/proc/cpuinfo")),"storage":storage(true)});
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counter_boundaries() {
        assert_eq!(
            cpu_stats("cpu  60 3 15 400 6 2 3 1 21 2\ncpu0 1\ncpu1 2\nintr 1\n"),
            json!({"count":2,"total":490,"idle":400,"wait":6,"user":63,"system":15})
        );
        assert_eq!(cpu_stats("cpu 0\n")["total"], 0);
        assert_eq!(
            networks("lo: 1 1 2 3 4 5 6 7 8\n eth0: 123 1 2 3 4 5 6 7 456\neth1: 10"),
            vec![json!({"name":"eth0","rxBytes":123,"txBytes":456})]
        );
        assert_eq!(
            cpu_info("physical id:0\ncore id:0\n\nphysical id:1\ncore id:0")["cores"],
            2
        );
    }
    #[test]
    fn disk_boundaries() -> Result<()> {
        let d = tempfile::tempdir()?;
        for name in ["nvme0n1/slaves", "loop0", "dm-0/slaves/nvme0n1p1"] {
            fs::create_dir_all(d.path().join(name))?;
        }
        let disks = devices(
            "259 0 nvme0n1 3 0 31 12 5 0 200 15 0 7 8\n259 1 nvme0n1p1 2 0 20 5 2 0 50 3 0 0 0\n7 0 loop0 1 0 10 5 4 0 20 3 0 0 0\n253 0 dm-0 2 0 20 5 2 0 50 3 0 0 0\n8 0 sda",
            d.path(),
        );
        assert_eq!(disks.len(), 2);
        assert_eq!(
            disks[0],
            json!({"name":"nvme0n1","readBytes":31*512,"writeBytes":200*512,"operations":8,"millis":27})
        );
        assert_eq!(disks[1]["stacked"], true);
        Ok(())
    }
}
