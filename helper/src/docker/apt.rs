use super::{
    command::{executable, execute, probe},
    engine::{Platform, Request, inspect_engine, progress},
};
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Permissions},
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    sync::LazyLock,
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

const KEY: &str = "/etc/apt/keyrings/starssh-docker.asc";
const SOURCE: &str = "/etc/apt/sources.list.d/starssh-docker.sources";
const DAEMON: &str = "/etc/docker/daemon.json";
const KEY_HASH: &str = "1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570";
const PLUGIN: &str = "docker-compose-plugin";
static PACKAGE_VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9]+:([0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4})-[a-zA-Z0-9.+~_-]+$").unwrap()
});

fn fetch(url: String, limit: u64) -> Result<Vec<u8>> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(25))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let response = client.get(url).send().context("无法访问 Docker 官方源")?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        "Docker 官方源返回 {}，请检查系统版本和服务器网络",
        response.status()
    );
    let mut bytes = vec![];
    response.take(limit + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= limit, "读取 Docker 官方源失败");
    Ok(bytes)
}
pub(super) fn versions() -> Result<Value> {
    let p = Platform::current();
    ensure!(p.supported(), "该系统暂不支持自动安装");
    let raw = fetch(
        format!(
            "{}/dists/{}/stable/binary-{}/Packages.gz",
            p.base(),
            p.codename,
            p.arch
        ),
        4 << 20,
    )?;
    let mut index = String::new();
    flate2::read::GzDecoder::new(&raw[..])
        .take((16 << 20) + 1)
        .read_to_string(&mut index)?;
    ensure!(index.len() <= 16 << 20, "Docker 版本索引无效");
    choices(&index)
}
pub(super) fn choices(input: &str) -> Result<Value> {
    let mut versions = vec![];
    for entry in input
        .split("\n\n")
        .filter(|s| s.starts_with("Package: docker-ce\n"))
    {
        for v in entry.lines().filter_map(|l| l.strip_prefix("Version: ")) {
            if let Some(m) = PACKAGE_VERSION.captures(v) {
                versions.push(m[1].to_owned())
            }
        }
    }
    ensure!(!versions.is_empty(), "当前发行版没有可用的 Docker 稳定版");
    versions.sort_by_cached_key(|s| {
        std::cmp::Reverse(
            s.split('.')
                .fold(0u64, |r, n| r * 10000 + n.parse::<u64>().unwrap()),
        )
    });
    versions.dedup();
    Ok(json!(versions))
}
pub(super) fn packages(
    p: &Platform,
    version: &str,
    input: &str,
    compose: bool,
) -> Result<Vec<String>> {
    let mut names = vec![PLUGIN];
    if !compose {
        names.extend([
            "docker-ce",
            "docker-ce-cli",
            "containerd.io",
            "docker-buildx-plugin",
        ]);
    }
    let base = p.base();
    let suite = format!("{}/stable", p.codename);
    let mut chosen = version.to_owned();
    let mut result = vec![];
    for name in names {
        let version = input
            .lines()
            .find_map(|l| {
                let mut fields = l.split('|').map(str::trim);
                if fields.next()? != name {
                    return None;
                }
                let v = fields.next()?;
                let mut origin = fields.next()?.split_whitespace();
                if fields.next().is_some()
                    || origin.next()?.trim_end_matches('/') != base
                    || origin.next()? != suite
                    || origin.next()? != p.arch
                {
                    return None;
                }
                if !v
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+-.:~_".contains(&b))
                    || v.is_empty()
                {
                    return None;
                }
                if matches!(name, "docker-ce" | "docker-ce-cli") {
                    let captures = PACKAGE_VERSION.captures(v)?;
                    if !chosen.is_empty() && chosen != captures[1] {
                        return None;
                    }
                    chosen = captures[1].to_string();
                }
                Some(v)
            })
            .ok_or_else(|| {
                anyhow::anyhow!("Docker 官方稳定源中未找到匹配的 {name}，请刷新版本或检查 APT 源")
            })?;
        result.push(format!("{name}={version}"));
    }
    Ok(result)
}
fn check_root(path: &str) -> Result<()> {
    if path.is_empty() {
        return Ok(());
    }
    for dir in Path::new(path).ancestors().filter(|p| p.parent().is_some()) {
        let meta = match dir.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            r => r?,
        };
        ensure!(
            meta.is_dir() && meta.mode() & 0o022 == 0 && meta.uid() == 0,
            "{} 必须是 root 所有且其他用户不可写的真实目录",
            dir.display()
        );
        if dir == Path::new(path) {
            ensure!(
                fs::read_dir(dir)?.next().is_none(),
                "请选择空目录，不会迁移或覆盖原有数据"
            )
        }
    }
    Ok(())
}
// A pre-existing configuration always wins. Keep identities and bytes so a
// concurrent administrator's changes survive any pre-install rollback.
#[derive(Default)]
pub(super) struct Created(Vec<(PathBuf, fs::Metadata, Vec<u8>)>);
impl Created {
    pub fn create(&mut self, path: &Path, data: Vec<u8>) -> Result<()> {
        let dir = path.parent().context("无效路径")?;
        fs::DirBuilder::new()
            .mode(0o755)
            .recursive(true)
            .create(dir)?;
        let mut tmp = NamedTempFile::new_in(dir)?;
        tmp.write_all(&data)?;
        tmp.as_file().sync_all()?;
        tmp.as_file()
            .set_permissions(Permissions::from_mode(0o644))?;
        let st = tmp.as_file().metadata()?;
        fs::hard_link(tmp.path(), path)
            .with_context(|| format!("无法新建 {}，不会覆盖已有文件", path.display()))?;
        self.0.push((path.to_owned(), st, data));
        Ok(())
    }
    pub fn rollback(&self) -> Result<()> {
        for (path, st, data) in self.0.iter().rev() {
            let now = match path.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                r => r?,
            };
            ensure!(
                now.dev() == st.dev() && now.ino() == st.ino(),
                "{} 已被替换，保留当前文件",
                path.display()
            );
            ensure!(
                &fs::read(path)? == data,
                "{} 已被修改，保留当前文件",
                path.display()
            );
            fs::remove_file(path)?;
        }
        Ok(())
    }
}
fn source(p: &Platform, files: &mut Created) -> Result<()> {
    let mut paths = vec![PathBuf::from("/etc/apt/sources.list")];
    if Path::new("/etc/apt/sources.list.d").try_exists()? {
        for e in fs::read_dir("/etc/apt/sources.list.d")? {
            let path = e?.path();
            if matches!(
                path.extension().and_then(|s| s.to_str()),
                Some("list" | "sources")
            ) {
                paths.push(path);
            }
        }
    }
    let base = p.base();
    for path in paths {
        if !path.try_exists()? {
            continue;
        }
        if fs::read_to_string(path)?
            .lines()
            .any(|l| l.split('#').next().unwrap_or("").contains(&base))
        {
            return Ok(());
        }
    }
    fetch(format!("{base}/dists/{}/InRelease", p.codename), 1 << 20)?;
    let key = fetch(format!("{base}/gpg"), 64 << 10)?;
    ensure!(
        format!("{:x}", Sha256::digest(&key)) == KEY_HASH,
        "Docker 官方签名公钥不匹配，已停止安装"
    );
    match File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(KEY)
    {
        Ok(f) => {
            let mut existing = vec![];
            ensure!(f.metadata()?.is_file(), "已有 Docker 密钥文件不匹配");
            f.take((64 << 10) + 1).read_to_end(&mut existing)?;
            ensure!(existing == key, "已有 Docker 密钥文件不匹配");
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => files.create(Path::new(KEY), key)?,
        Err(e) => return Err(e.into()),
    }
    files.create(Path::new(SOURCE),format!("Types: deb\nURIs: {base}\nSuites: {}\nComponents: stable\nArchitectures: {}\nSigned-By: {KEY}\n",p.codename,p.arch).into_bytes())
}
pub(super) fn install(req: &Request, deadline: Instant) -> Result<()> {
    let p = Platform::current();
    ensure!(p.supported(), "该系统暂不支持自动安装");
    let mut config = json!({});
    if !req.data_root.is_empty() {
        check_root(&req.data_root)?;
        config["data-root"] = json!(req.data_root);
    }
    if let Some(m) = req.mirrors.as_ref().filter(|m| !m.is_empty()) {
        config["registry-mirrors"] = json!(m);
    }
    let custom = config != json!({});
    ensure!(
        !custom || fs::symlink_metadata(DAEMON).is_err_and(|e| e.kind() == io::ErrorKind::NotFound),
        "已有 daemon.json，请清空自定义设置以保留原配置"
    );
    let mut files = Created::default();
    let mut args = vec![
        "--no-remove",
        "--no-upgrade",
        "--no-install-recommends",
        "-y",
        "install",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect::<Vec<_>>();
    let download = (|| -> Result<()> {
        progress(12, "检查 Docker 官方 APT 源和签名密钥");
        source(&p, &mut files)?;
        progress(22, "更新 APT 软件包索引");
        system(
            "apt-get",
            &[
                "-o",
                "Acquire::Retries=2",
                "-o",
                "APT::Update::Error-Mode=any",
                "update",
            ],
            deadline,
        )?;
        progress(36, "核对稳定版和软件包依赖");
        let (ok, index) = probe(
            "apt-cache",
            &[
                "madison",
                "docker-ce",
                "docker-ce-cli",
                "containerd.io",
                "docker-buildx-plugin",
                PLUGIN,
            ],
            deadline,
            "读取 Docker 软件包版本超时",
        )?;
        ensure!(ok, "读取 Docker 软件包版本失败");
        args.extend(packages(&p, &req.version, &index, req.action == "compose")?);
        progress(42, "从官方源下载软件包");
        let mut dl = vec!["--download-only"];
        dl.extend(args.iter().map(String::as_str));
        system("apt-get", &dl, deadline)?;
        ensure!(
            inspect_engine()?.0["action"] == req.action,
            "下载期间 Docker 环境发生变化，请重新检测"
        );
        if custom {
            check_root(&req.data_root)?;
            files.create(Path::new(DAEMON), serde_json::to_vec_pretty(&config)?)?;
        }
        Ok(())
    })();
    if let Err(e) = download {
        if let Err(rollback) = files.rollback() {
            bail!("{e:#}\n{rollback:#}")
        }
        return Err(e);
    }
    // From here dpkg may have started and files can be in use.
    progress(62, "安装已校验的软件包");
    system(
        "apt-get",
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        deadline,
    )
}
pub(super) fn system(name: &str, args: &[&str], deadline: Instant) -> Result<()> {
    let mut cmd = Command::new(
        executable(name).with_context(|| format!("{name} executable not found in PATH"))?,
    );
    cmd.args(args)
        .env("LC_ALL", "C")
        .env("DEBIAN_FRONTEND", "noninteractive")
        .env("NEEDRESTART_MODE", "l");
    let (ok, tail, stderr) = execute(
        &mut cmd,
        deadline,
        |stdout| {
            let re = Regex::new(
                r"^(Get:[0-9]+ .* |Unpacking |Setting up )(docker-ce(?:-cli)?|containerd\.io|docker-buildx-plugin|docker-compose-plugin) ",
            )?;
            let mut tail = String::new();
            let urls = Regex::new(r"(?i)https?://[^\s]+")?;
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            loop {
                line.clear();
                if reader
                    .by_ref()
                    .take(64 * 1024)
                    .read_until(b'\n', &mut line)?
                    == 0
                {
                    break;
                }
                // A maintainer script may emit a long uninterrupted stream.
                if line.len() == 64 * 1024 && !line.ends_with(b"\n") {
                    reader.skip_until(b'\n')?;
                    continue;
                }
                let line = String::from_utf8_lossy(&line);
                if let Some(m) = re.captures(&line) {
                    let (pct, text) = match &m[1] {
                        "Unpacking " => (64, "解包"),
                        "Setting up " => (74, "配置"),
                        _ => (46, "下载"),
                    };
                    progress(pct, &format!("{} {}", text, &m[2]));
                }
                tail.push_str(&urls.replace_all(&line, "[软件源]"));
                if tail.len() > 4096 {
                    tail.drain(..tail.ceil_char_boundary(tail.len() - 4096));
                }
            }
            Ok(tail)
        },
        "Docker 操作超时，请重新检测服务器状态",
    )?;
    if !ok {
        let msg = format!("{tail}\n{stderr}");
        let cleaned = Regex::new(r"(?i)https?://[^\s]+")?.replace_all(&msg, "[软件源]");
        bail!(
            "{name} 执行失败：{}",
            cleaned[cleaned.ceil_char_boundary(cleaned.len().saturating_sub(900))..].trim()
        )
    }
    Ok(())
}
