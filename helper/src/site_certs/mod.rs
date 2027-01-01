//! Website, Nginx and certificate commands. All paths are relative to the
//! configured data root. Lock ordering is certificate files, then Nginx.
use crate::{atomic_write, layout, lock_config_file, remote_data_dir, service::Service};
use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use chrono::{DateTime, Utc};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read, Write},
    net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};
mod accounts;
mod acme;
mod cert;
mod challenge;
mod dns;
mod docker;
mod migration;
mod nginx;
mod order_client;
mod packages;
mod trust;
mod upstream;
mod website;

pub use accounts::{list_accounts, read_account};
pub use acme::{install_auto_renew, issue_locked, renew_checked};
pub use cert::{deploy, list_certs, matching_leaf, read_cert, validate_pair};
pub fn run(args: &[String]) -> Result<Value> {
    let (group, rest) = args.split_first().context("missing site-certs command")?;
    let (cmd, args) = rest.split_first().context("missing site-certs action")?;
    match group.as_str() {
        "nginx" => nginx::handle(cmd, Flags(args)),
        "website" => website::handle(cmd, Flags(args)),
        "cert" => cert::handle(cmd, Flags(args)),
        "trust" => trust::handle(cmd, Flags(args)),
        _ => bail!("unknown site-certs command: {group}"),
    }
}
#[derive(Clone, Copy)]
struct Flags<'a>(&'a [String]);
impl<'a> Flags<'a> {
    fn get(self, k: &str) -> &'a str {
        self.0
            .windows(2)
            .find(|w| w[0] == k)
            .map_or("", |w| w[1].as_str())
    }
    fn has(self, k: &str) -> bool {
        self.0.iter().any(|s| s == k)
    }
    fn req(self, k: &str) -> Result<&'a str> {
        let v = self.get(k);
        ensure!(!v.is_empty(), "missing {k}");
        Ok(v)
    }
    fn port(self, k: &str) -> Result<u16> {
        port(self.req(k)?)
    }
    fn list(self, k: &str) -> Vec<String> {
        self.get(k)
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()
    }
}
fn port(x: &str) -> Result<u16> {
    let p = x.parse::<u16>().context("invalid port")?;
    ensure!(p != 0, "invalid port");
    Ok(p)
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn yes(v: &Value, k: &str) -> bool {
    v[k].as_bool() == Some(true)
}
fn strings(v: &Value) -> Result<Vec<String>> {
    Ok(serde_json::from_value(v.clone())?)
}
fn input() -> Result<Value> {
    let mut buf = vec![];
    io::stdin().take(65537).read_to_end(&mut buf)?;
    ensure!(buf.len() <= 65536, "请求过大");
    serde_json::from_slice(&buf).map_err(|_| anyhow!("无效的请求"))
}
fn now() -> i64 {
    Utc::now().timestamp()
}
fn sha(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data.as_ref()))
}
fn random_id() -> String {
    format!("{:032x}", rand::random::<u128>())
}
fn root(k: &str) -> PathBuf {
    remote_data_dir().join(layout(k))
}
fn cert_dir(name: &str) -> PathBuf {
    root("certs").join(sanitize_name(name))
}
pub fn cert_record_path(name: &str) -> PathBuf {
    cert_dir(name).join("record.json")
}
pub fn sanitize_name(name: &str) -> String {
    let n: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_.".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let n = n.trim_matches(['.', '_']);
    if n.is_empty() {
        "default".into()
    } else {
        n.into()
    }
}
fn check_name(n: &str) -> Result<()> {
    ensure!(n.len() <= 255 && sanitize_name(n) == n, "名称无效");
    Ok(())
}
pub fn normalize_domains(domains: &[String]) -> Result<Vec<String>> {
    ensure!(
        !domains.is_empty() && domains.len() <= 100,
        "请填写 1 至 100 个域名"
    );
    let mut out = vec![];
    for raw in domains {
        let raw = raw.trim();
        let d = raw.strip_suffix('.').unwrap_or(raw).to_ascii_lowercase();
        let h = d.strip_prefix("*.").unwrap_or(&d);
        ensure!(
            d.len() <= 253 && h.contains('.') && h.parse::<IpAddr>().is_err() && valid_host(h),
            "无效的域名 {raw}"
        );
        if !out.contains(&d) {
            out.push(d)
        }
    }
    Ok(out)
}
fn valid_host(h: &str) -> bool {
    h.len() <= 253
        && h.split('.').all(|x| {
            !x.is_empty()
                && x.len() <= 63
                && !x.starts_with('-')
                && !x.ends_with('-')
                && x.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}
fn mkdir(p: impl AsRef<Path>) -> Result<()> {
    let p = p.as_ref();
    if !p.try_exists()? {
        if let Some(parent) = p.parent()
            && !parent.as_os_str().is_empty()
        {
            mkdir(parent)?;
        }
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(p)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e.into());
        }
    }
    ensure!(p.symlink_metadata()?.is_dir(), "目录无效 {}", p.display());
    Ok(())
}
fn files(dir: impl AsRef<Path>) -> Result<Vec<PathBuf>> {
    let dir = dir.as_ref();
    if !dir.try_exists()? {
        return Ok(vec![]);
    }
    ensure!(dir.symlink_metadata()?.is_dir(), "目录无效");
    let mut out = fs::read_dir(dir)?
        .map(|e| e.map(|e| e.path()))
        .collect::<io::Result<Vec<_>>>()?;
    out.sort();
    Ok(out)
}
fn regular(p: &Path) -> Result<File> {
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(p)?;
    ensure!(
        file.metadata()?.is_file(),
        "not a regular file: {}",
        p.display()
    );
    Ok(file)
}
fn read(p: impl AsRef<Path>) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    regular(p.as_ref())?
        .take((64 << 20) + 1)
        .read_to_end(&mut data)?;
    ensure!(data.len() <= 64 << 20, "文件过大");
    Ok(data)
}
fn text(p: impl AsRef<Path>) -> Result<String> {
    Ok(String::from_utf8(read(p)?)?)
}
fn read_json(p: impl AsRef<Path>) -> Result<Value> {
    Ok(serde_json::from_slice(&read(p)?)?)
}
fn write_json(p: impl AsRef<Path>, v: &Value) -> Result<()> {
    let p = p.as_ref();
    mkdir(p.parent().context("invalid path")?)?;
    atomic_write(p, &serde_json::to_vec_pretty(v)?, 0o600)
}
fn remove(p: impl AsRef<Path>) -> Result<()> {
    match fs::remove_file(p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}
pub fn lock_certificate_files() -> Result<File> {
    mkdir(remote_data_dir())?;
    let file = File::options()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(root("cloudflareOriginLock"))?;
    ensure!(file.metadata()?.is_file(), "无效的证书锁文件");
    let start = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) => {
                ensure!(
                    start.elapsed() < Duration::from_secs(20),
                    "其他证书操作正在执行，请稍后重试"
                );
                sleep(Duration::from_millis(200))
            }
            Err(e) => bail!(e),
        }
    }
}
fn nginx_lock() -> Result<File> {
    mkdir(remote_data_dir())?;
    lock_config_file(root("nginxConfigLock"))
}
type PreviousFile = (PathBuf, Option<(Vec<u8>, u32)>);

/// Roll back changed files in reverse order if validation, publication or service reload fails.
#[derive(Default)]
struct Changes {
    previous: Vec<PreviousFile>,
    stage: Option<tempfile::TempDir>,
}
impl Changes {
    // Both helper generations recognize these staging directories during
    // interrupted first deployments. Never leave an unrecognized temporary
    // file next to server.key, even if the process is killed mid-write.
    fn stage_certificate(&mut self, dir: &Path) -> Result<()> {
        mkdir(dir)?;
        self.stage = Some(
            tempfile::Builder::new()
                .prefix(".cert-stage-")
                .tempdir_in(dir)?,
        );
        Ok(())
    }
    fn write(&self, p: &Path, data: &[u8], mode: u32) -> Result<()> {
        if let Some(stage) = &self.stage {
            ensure!(
                stage.path().parent() == p.parent(),
                "invalid certificate destination"
            );
            let temp = stage
                .path()
                .join(p.file_name().context("invalid certificate filename")?);
            atomic_write(&temp, data, mode)?;
            fs::rename(temp, p)?;
            Ok(())
        } else {
            atomic_write(p, data, mode)
        }
    }
    fn change(&mut self, p: impl AsRef<Path>, data: Option<&[u8]>, mode: u32) -> Result<()> {
        let p = p.as_ref();
        mkdir(p.parent().context("invalid path")?)?;
        let previous = match p.symlink_metadata() {
            Ok(meta) => Some((read(p)?, meta.mode() & 0o777)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        match data {
            Some(d) => self.write(p, d, mode),
            None => remove(p),
        }?;
        self.previous.push((p.to_owned(), previous));
        Ok(())
    }
    fn put(&mut self, p: impl AsRef<Path>, data: impl AsRef<[u8]>) -> Result<()> {
        self.change(p, Some(data.as_ref()), 0o600)
    }
    fn delete(&mut self, p: impl AsRef<Path>) -> Result<()> {
        self.change(p, None, 0o600)
    }
}
fn transaction<T>(op: impl FnOnce(&mut Changes) -> Result<T>) -> Result<T> {
    let mut tx = Changes::default();
    op(&mut tx).map_err(|mut e| {
        while let Some((p, d)) = tx.previous.pop() {
            let r = match d {
                Some((b, m)) => tx.write(&p, &b, m),
                None => remove(&p),
            };
            if let Err(err) = r {
                e = e.context(format!("撤销 {} 失败: {err}", p.display()))
            }
        }
        e
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stage_certificates_and_reject_broken_links() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("server.crt");
        let link = dir.path().join("server.key");
        std::os::unix::fs::symlink("missing", &link)?;
        fs::write(&file, "previous")?;
        let result = transaction(|tx| {
            tx.stage_certificate(dir.path())?;
            assert!(files(dir.path())?.iter().any(|p| {
                p.is_dir()
                    && p.file_name()
                        .unwrap()
                        .to_string_lossy()
                        .starts_with(".cert-stage-")
            }));
            tx.put(&file, "replacement")?;
            tx.put(&link, "invalid")
        });
        assert!(result.is_err());
        assert_eq!(text(&file)?, "previous");
        assert!(link.is_symlink());
        assert_eq!(files(dir.path())?.len(), 2);
        Ok(())
    }
    #[test]
    fn rollback_files() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("old");
        let q = d.path().join("new");
        fs::write(&p, b"old").unwrap();
        let _: Result<()> = transaction(|t| {
            t.put(&p, "updated")?;
            t.put(&q, "new")?;
            bail!("rollback")
        });
        assert_eq!(text(p).unwrap(), "old");
        assert!(!q.exists());
    }
    #[test]
    fn invalid_names() {
        for n in ["..", ".", "/etc", "x/../a", ""] {
            assert!(check_name(n).is_err())
        }
    }
}
