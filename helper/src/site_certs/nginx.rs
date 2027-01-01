use super::*;
use std::io::{Seek, SeekFrom};
pub(super) fn base() -> PathBuf {
    root("nginx")
}
pub(super) fn bin() -> PathBuf {
    base().join("sbin/nginx")
}
pub(super) fn conf() -> PathBuf {
    base().join("conf/nginx.conf")
}
pub(super) fn configs() -> PathBuf {
    base().join("conf/conf.d")
}
pub(super) fn config_files() -> Result<Vec<PathBuf>> {
    Ok(files(configs())?
        .into_iter()
        .filter(|p| {
            p.extension().is_some_and(|e| e == "conf")
                && !p.file_name().unwrap().to_string_lossy().starts_with('.')
        })
        .collect())
}
pub(super) fn quote(x: &str) -> String {
    format!("\"{}\"", x.replace('\\', "\\\\").replace('"', "\\\""))
}
pub(super) fn service() -> Service {
    service_at(&base())
}
pub(super) fn service_at(prefix: &Path) -> Service {
    Service {
        name: "star-ssh-nginx".into(),
        description: "StarSSH isolated Nginx".into(),
        start: "site-certs nginx start".into(),
        stop: "site-certs nginx stop".into(),
        reload: "site-certs nginx reload".into(),
        pid_file: prefix.join("run/nginx.pid").display().to_string(),
        ..Default::default()
    }
}
pub(super) fn sync(t: &mut Changes) -> Result<()> {
    for dir in [
        configs(),
        base().join("run"),
        base().join("logs"),
        base().join("sbin"),
    ] {
        mkdir(dir)?
    }
    let user = Command::new("id")
        .arg("-un")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|u| {
            !u.is_empty()
                && u.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        })
        .unwrap_or_else(|| "nobody".into());
    t.put(conf(), include_str!("nginx.conf").replace("%s", &user))?;
    t.put(base().join("conf/mime.types"), include_bytes!("mime.types"))?;
    challenge::snippet(t)
}
pub(super) fn pid() -> Result<Option<u32>> {
    let Some(pid) = text(base().join("run/nginx.pid"))
        .ok()
        .and_then(|t| t.trim().parse::<u32>().ok())
        .filter(|p| *p > 0)
    else {
        return Ok(None);
    };
    if !Path::new(&format!("/proc/{pid}")).exists() {
        return Ok(None);
    }
    let m = fs::metadata(bin())?;
    ensure!(
        fs::metadata(format!("/proc/{pid}/exe"))
            .is_ok_and(|x| m.dev() == x.dev() && m.ino() == x.ino()),
        "无法确认 PID {pid} 属于 StarSSH 的 Nginx，请检查 PID 文件"
    );
    Ok(Some(pid))
}
pub(super) fn version(path: &Path) -> Result<String> {
    let out = Command::new(path).arg("-v").output()?;
    let raw = String::from_utf8_lossy(&[out.stderr, out.stdout].concat()).into_owned();
    ensure!(out.status.success(), "{}", raw.lines().next().unwrap_or(""));
    Ok(raw.trim_start_matches("nginx version:").trim().to_string())
}
pub(super) fn invoke(path: &Path, conf: &Path, args: &[&str]) -> Result<()> {
    invoke_in(&base(), path, conf, args).map(drop)
}
pub(super) fn invoke_in(prefix: &Path, path: &Path, conf: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let out = Command::new(path)
        .args([
            "-e",
            "stderr",
            "-p",
            &format!("{}/", prefix.display()),
            "-c",
        ])
        .arg(conf)
        .args(args)
        .output()
        .context("执行 Nginx 失败")?;
    ensure!(
        out.status.success(),
        "nginx {}: {}",
        args.join(" "),
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(out.stdout)
}
pub(super) fn test() -> Result<()> {
    invoke(&bin(), &conf(), &["-t"])
}
pub(super) fn tokens(config: &str) -> impl Iterator<Item = regex::Match<'_>> {
    static RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r###"#[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\$\{[^}\r\n]*\}|\\.|[^\s{};#"'\\])+"###).unwrap()
    });
    RE.find_iter(config)
        .filter(|token| !token.as_str().starts_with('#'))
}
pub(super) fn directives(config: &str) -> Vec<(String, String, std::ops::Range<usize>)> {
    let mut out = vec![];
    let mut words = Vec::new();
    let mut blocks = vec![];
    for token in tokens(config) {
        match token.as_str() {
            "{" => {
                blocks.push(words.first().map_or("", |m: &regex::Match| m.as_str()));
                words.clear()
            }
            "}" => {
                blocks.pop();
                words.clear()
            }
            ";" => {
                if words.len() >= 2 {
                    let k = words[0].as_str();
                    if k != "listen"
                        || (blocks.last() == Some(&"server")
                            && !words
                                .iter()
                                .any(|w| matches!(w.as_str(), "quic" | "reuseport")))
                    {
                        let v = words[1]
                            .as_str()
                            .trim_matches(['"', '\''])
                            .replace("\\\"", "\"")
                            .replace("\\'", "'")
                            .replace("\\\\", "\\");
                        out.push((k.to_string(), v, words[1].range()));
                    }
                }
                words.clear();
            }
            _ => words.push(token),
        }
    }
    out
}
pub(super) fn check_references(dir: Option<&Path>, external: &[&Path]) -> Result<()> {
    check_from(&conf(), dir, external)
}
fn check_from(main: &Path, dir: Option<&Path>, external: &[&Path]) -> Result<()> {
    fn entry(path: &Path) -> PathBuf {
        match (
            path.parent().and_then(|p| p.canonicalize().ok()),
            path.file_name(),
        ) {
            (Some(parent), Some(n)) => parent.join(n),
            _ => path.to_owned(),
        }
    }
    let external: Vec<_> = external.iter().map(|p| entry(p)).collect();
    let dir = dir.map(entry);
    let mut visited = BTreeSet::new();
    let mut queue = vec![main.to_path_buf()];
    while let Some(file) = queue.pop() {
        if !file.try_exists()? || !visited.insert(file.canonicalize()?) {
            continue;
        }
        for (k, v, _) in directives(&fs::read_to_string(&file)?) {
            let p = main.parent().context("invalid Nginx config path")?.join(&v);
            if k == "include" {
                for path in glob::glob(p.to_str().context("invalid path")?)? {
                    queue.push(path?)
                }
            }
            if matches!(
                k.as_str(),
                "ssl_certificate"
                    | "ssl_certificate_key"
                    | "ssl_client_certificate"
                    | "ssl_trusted_certificate"
                    | "proxy_ssl_certificate"
                    | "proxy_ssl_certificate_key"
                    | "proxy_ssl_trusted_certificate"
            ) {
                // Keep the lexical reference too. A nested symlink pointing
                // outside a managed directory disappears when it is removed.
                for target in [p.clone(), entry(&p), p.canonicalize().unwrap_or(p.clone())] {
                    ensure!(
                        !external.contains(&target)
                            && !dir.as_ref().is_some_and(|d| target.starts_with(d)),
                        "无法删除证书文件。Nginx 配置「{}」仍引用「{}」，请先更换该站点的证书或删除该站点",
                        file.display(),
                        p.display()
                    );
                }
            }
        }
    }
    Ok(())
}
pub(super) fn wanted() -> Vec<SocketAddr> {
    config_files()
        .unwrap_or_default()
        .iter()
        .filter_map(|f| text(f).ok())
        .flat_map(|c| directives(&c))
        .filter_map(|(k, v, _)| {
            if k != "listen" {
                return None;
            }
            let addr = v.trim_start_matches("*:");
            if let Ok(p) = port(addr) {
                Some(SocketAddr::from(([0; 4], p)))
            } else {
                addr.parse().ok()
            }
        })
        .collect()
}
fn sockets(pid: u32) -> Result<BTreeSet<String>> {
    Ok(fs::read_dir(format!("/proc/{pid}/fd"))?
        .flatten()
        .filter_map(|f| fs::read_link(f.path()).ok())
        .filter_map(|link| {
            Some(
                link.to_str()?
                    .strip_prefix("socket:[")?
                    .strip_suffix(']')?
                    .to_string(),
            )
        })
        .collect())
}
fn owner(port: u16, inode: &str) -> anyhow::Error {
    for pid in files("/proc")
        .unwrap_or_default()
        .iter()
        .filter_map(|p| p.file_name()?.to_str()?.parse::<u32>().ok())
    {
        if sockets(pid).is_ok_and(|s| s.contains(inode)) {
            let name: String = fs::read_to_string(format!("/proc/{pid}/comm"))
                .unwrap_or_default()
                .chars()
                .filter(|c| !c.is_control())
                .collect();
            return anyhow!(
                "端口 {port} 已被 {name}（PID {pid}）占用，StarSSH 的 Nginx 无法监听。请释放端口或更换监听端口。"
            );
        }
    }
    anyhow!("端口 {port} 已被占用，无法读取占用进程，请检查服务器上的监听服务和当前账号权限。")
}
#[derive(Default)]
struct Listeners {
    ours: BTreeSet<SocketAddr>,
    others: BTreeMap<SocketAddr, String>,
}
impl Listeners {
    fn read(pid: Option<u32>) -> Result<Self> {
        let owned = pid.map(sockets).transpose()?.unwrap_or_default();
        let mut l = Self::default();
        for f in ["/proc/net/tcp", "/proc/net/tcp6"] {
            if f.ends_with('6') && !Path::new(f).exists() {
                continue;
            }
            for line in fs::read_to_string(f)?.lines() {
                let v: Vec<_> = line.split_whitespace().collect();
                if v.len() < 10 || v[3] != "0A" {
                    continue;
                }
                let Some(a) = proc_addr(v[1]) else { continue };
                if owned.contains(v[9]) {
                    l.ours.insert(a);
                } else {
                    l.others.insert(a, v[9].into());
                }
            }
        }
        Ok(l)
    }
    fn check(&self, wanted: &[SocketAddr], verify: bool) -> Result<()> {
        for bind in wanted {
            if self.ours.iter().any(|a| {
                a.port() == bind.port()
                    && a.is_ipv4() == bind.is_ipv4()
                    && (a.ip().is_unspecified() || a == bind)
            }) {
                continue;
            }
            for (a, inode) in &self.others {
                if a.port() != bind.port() {
                    continue;
                }
                if a.is_ipv4() == bind.is_ipv4() {
                    if a == bind || a.ip().is_unspecified() || bind.ip().is_unspecified() {
                        return Err(owner(bind.port(), inode));
                    }
                } else if a.is_ipv6()
                    && a.ip().is_unspecified()
                    && !self
                        .ours
                        .iter()
                        .any(|o| o.is_ipv4() && o.port() == bind.port())
                {
                    use socket2::{Domain, Socket, Type};
                    if let Ok(sock) = Socket::new(Domain::IPV4, Type::STREAM, None)
                        && sock.set_reuse_address(true).is_ok()
                        && sock
                            .bind(&(*bind).into())
                            .is_err_and(|e| e.kind() == io::ErrorKind::AddrInUse)
                    {
                        return Err(owner(bind.port(), inode));
                    }
                }
            }
            ensure!(!verify, "Nginx 重载后未监听 {bind}，请检查 Nginx 错误日志");
        }
        Ok(())
    }
}
pub(super) fn check_ports(w: &[SocketAddr], verify: bool) -> Result<()> {
    if !w.is_empty()
        && let Ok(l) = Listeners::read(pid()?)
    {
        l.check(w, verify)?
    }
    Ok(())
}
fn children(pid: u32) -> BTreeSet<String> {
    let candidates = fs::read_to_string(format!("/proc/{pid}/task/{pid}/children"))
        .map(|c| c.split_whitespace().map(String::from).collect::<Vec<_>>())
        .unwrap_or_else(|_| {
            files("/proc")
                .unwrap_or_default()
                .iter()
                .filter_map(|p| Some(p.file_name()?.to_str()?.parse::<u32>().ok()?.to_string()))
                .collect()
        });
    candidates
        .into_iter()
        .filter(|p| {
            fs::read_to_string(format!("/proc/{p}/stat")).is_ok_and(|line| {
                line.rsplit_once(") ").is_some_and(|(_, v)| {
                    let mut f = v.split_whitespace();
                    f.next() != Some("Z") && f.next() == Some(&pid.to_string())
                })
            })
        })
        .collect()
}
fn log_size() -> u64 {
    fs::metadata(base().join("logs/error.log")).map_or(0, |m| m.len())
}
fn tail(max: u64) -> String {
    let mut log = String::new();
    if let Ok(mut f) = File::open(base().join("logs/error.log")) {
        let _ = f.seek(SeekFrom::Start(log_size().saturating_sub(max)));
        let _ = f.take(max).read_to_string(&mut log);
    }
    log
}
fn guarded(op: impl FnOnce() -> Result<()>) -> Result<()> {
    let mut w = wanted();
    check_ports(&w, false)?;
    let size = log_size();
    op().map_err(|err| {
        for line in tail(log_size().saturating_sub(size).min(8192)).lines() {
            if let Some(addr) = line
                .split_once("bind() to ")
                .and_then(|(_, x)| x.split_once(" failed (98:"))
                .and_then(|(a, _)| a.parse().ok())
            {
                w.push(addr)
            }
        }
        check_ports(&w, false).err().unwrap_or(err)
    })
}
pub(super) fn reload() -> Result<()> {
    let master = pid()?.context("未检测到 StarSSH 的 Nginx 主进程，请先启动 Nginx")?;
    guarded(|| {
        let old = children(master);
        invoke(&bin(), &conf(), &["-s", "reload"])?;
        for _ in 0..80 {
            sleep(Duration::from_millis(50));
            ensure!(pid()? == Some(master), "Nginx 主进程在重载时退出");
            if children(master).difference(&old).next().is_some() {
                return check_ports(&wanted(), true);
            }
        }
        bail!("Nginx 重载超时，未检测到新的工作进程，请检查 Nginx 错误日志")
    })
}
pub(super) fn activate(start: bool) -> Result<()> {
    test()?;
    if pid()?.is_some() {
        reload()?
    } else if start {
        guarded(|| service().start())?
    }
    Ok(())
}
pub(super) fn stop(managed: bool) -> Result<()> {
    if managed {
        service().stop()?
    }
    if pid()?.is_some() {
        invoke(&bin(), &conf(), &["-s", "stop"])?;
        for _ in 0..60 {
            if pid()?.is_none() {
                return Ok(());
            }
            sleep(Duration::from_millis(50))
        }
        bail!("等待 Nginx 停止超时")
    }
    Ok(())
}
fn status() -> Result<Value> {
    let installed = bin().try_exists()?;
    let mut v = json!({"target":packages::target(),"rootPath":base(),"binPath":bin(),"configPath":conf(),"installed":installed,"ports":[],"running":false,"bootEnabled":service().enabled()});
    if !crate::service::kind().is_empty() {
        v["bootMethod"] = crate::service::kind().into()
    }
    if !installed {
        return Ok(v);
    }
    if let Ok(src) = text(base().join("sbin/nginx.source")) {
        v["source"] = src.trim().into()
    }
    if let Ok(ver) = version(&bin()) {
        v["version"] = ver.into()
    }
    match pid() {
        Err(e) => v["listenerWarning"] = e.to_string().into(),
        Ok(master) => {
            if let Some(p) = master {
                v["running"] = true.into();
                v["pid"] = p.into()
            }
            let w = wanted();
            if master.is_some() || !w.is_empty() {
                match Listeners::read(master) {
                    Ok(l) => {
                        v["ports"] =
                            json!(l.ours.iter().map(|a| a.port()).collect::<BTreeSet<_>>());
                        if let Err(e) = l.check(&w, false) {
                            v["listenerWarning"] = e.to_string().into()
                        }
                    }
                    Err(_) => v["portsUnavailable"] = true.into(),
                }
            }
        }
    }
    let log = tail(4096);
    if !log.is_empty() {
        v["errorLog"] = log.into()
    }
    Ok(v)
}
pub(super) fn handle(cmd: &str, f: Flags) -> Result<Value> {
    if cmd == "status" {
        return status();
    }
    if cmd == "upstream" {
        return upstream::handle(f.0);
    }
    if service().invoked_by_init() && matches!(cmd, "start" | "stop" | "reload") {
        match cmd {
            "start" => guarded(|| {
                if pid()?.is_some() {
                    test()?;
                    stop(false)?
                }
                invoke(&bin(), &conf(), &[])
            }),
            "stop" => stop(false),
            _ => reload(),
        }?;
        return Ok(Value::Null);
    }
    let _lock = nginx_lock()?;
    match cmd {
        "install" => packages::install(f)?,
        "uninstall" => {
            docker::service().remove()?;
            service().remove()?;
            stop(false)?;
            if base().try_exists()? {
                fs::remove_dir_all(base())?
            }
        }
        "enable-boot" | "disable-boot" => {
            ensure!(
                cmd == "disable-boot" || bin().is_file(),
                "无法启用 Nginx 开机启动"
            );
            service().set_boot(cmd == "enable-boot")?
        }
        "start" | "stop" | "restart" | "reload" | "validate-reload" => {
            if !bin().exists() {
                return status();
            }
            if cmd == "stop" {
                stop(true)?
            } else {
                transaction(sync)?;
                match cmd {
                    "start" => activate(true)?,
                    "restart" => {
                        test()?;
                        guarded(|| service().restart())?
                    }
                    "reload" => reload()?,
                    _ => activate(false)?,
                }
            }
        }
        _ => bail!("unknown site-certs nginx command: {cmd}"),
    }
    status()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_directives() {
        let dir = directives(
            "server { # listen 7000;\n listen 80;listen 443 quic;ssl_certificate \"a b\"; location / {listen 2000;} }",
        );
        assert_eq!(dir.len(), 2);
        assert_eq!(dir[0].1, "80");
        assert_eq!(dir[1].1, "a b")
    }
    #[test]
    fn conflict() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        assert!(
            Listeners::read(None)
                .unwrap()
                .check(&[addr], false)
                .unwrap_err()
                .to_string()
                .contains(&std::process::id().to_string())
        );
        assert!(
            Listeners::read(Some(std::process::id()))
                .unwrap()
                .check(&[addr], true)
                .is_ok()
        )
    }
}

pub(super) fn proc_addr(raw: &str) -> Option<SocketAddr> {
    let (host, p) = raw.split_once(':')?;
    if !matches!(host.len(), 8 | 32) || p.len() != 4 {
        return None;
    }
    let mut b = vec![];
    for word in host.as_bytes().as_chunks::<8>().0 {
        b.extend(
            u32::from_str_radix(std::str::from_utf8(word).ok()?, 16)
                .ok()?
                .to_ne_bytes(),
        );
    }
    let ip = match b.len() {
        4 => IpAddr::from(<[u8; 4]>::try_from(b).ok()?),
        16 => IpAddr::from(<[u8; 16]>::try_from(b).ok()?).to_canonical(),
        _ => return None,
    };
    let a = SocketAddr::new(ip, u16::from_str_radix(p, 16).ok()?);
    Some(a)
}

#[test]
fn included_references_preserve_symlinks() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = dir.path();
    let main = p.join("nginx.conf");
    let site = p.join("conf.d/site.conf");
    let cert = p.join("old cert");
    let outside = p.join("outside");
    for d in [site.parent().unwrap(), &cert, &outside] {
        mkdir(d)?
    }
    fs::write(&main, "http { include conf.d/*.conf; }")?;
    fs::write(outside.join("site.crt"), "sample")?;
    std::os::unix::fs::symlink(&outside, cert.join("link"))?;
    fs::write(
        &site,
        "server { ssl_certificate \"old cert/link/site.crt\"; ssl_certificate_key\n'old cert/site.key'; # ssl_certificate \"old cert/unused.crt\";\n}",
    )?;
    fs::write(
        p.join("conf.d/disabled.conf.old"),
        "ssl_certificate 'old cert/unused.crt';",
    )?;
    assert!(check_from(&main, Some(&cert), &[]).is_err());
    assert!(check_from(&main, None, &[&outside.join("site.crt")]).is_err());
    assert!(check_from(&main, None, &[&cert.join("site.key")]).is_err());
    check_from(&main, None, &[&cert.join("unused.crt")])?;
    remove(site)?;
    check_from(&main, Some(&cert), &[])
}
