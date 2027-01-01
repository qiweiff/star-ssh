//! Remote application manager. Neither the signed catalog nor the CLI can
//! supply unit names, host commands, credential paths or arbitrary manifests.
use crate::{
    atomic_write, layout, managed_data_directory, missing, private_program_directory,
    remote_data_dir, trusted,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, OpenOptions, Permissions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

macro_rules! re {
    ($pat:literal) => {{
        static RE: std::sync::LazyLock<Regex> =
            std::sync::LazyLock::new(|| Regex::new($pat).unwrap());
        &*RE
    }};
}
mod archive;
mod backup;
mod compose;
mod database;
mod frp;
mod native;
mod recipe;
mod subprocess;
mod tls;
pub use tls::{check_xray_certificate_references, check_xray_external_certificate_files};
#[cfg(test)]
mod tests;

fn uid() -> u32 {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() }
}
fn secret(n: usize) -> Result<String> {
    use rand::RngCore;
    let mut buf = vec![0u8; n];
    rand::rngs::OsRng
        .try_fill_bytes(&mut buf)
        .map_err(|_| anyhow!("无法生成安全随机数"))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}
fn digest(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(data))
}
fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn installed(name: &str) -> bool {
    std::env::var_os("PATH").is_some_and(|p| {
        std::env::split_paths(&p).any(|d| {
            d.is_absolute()
                && d.join(name)
                    .metadata()
                    .is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0)
        })
    })
}
fn read_file(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let f = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = f.metadata()?;
    ensure!(m.is_file() && m.len() <= limit, "文件类型或大小有误");
    let mut data = Vec::with_capacity(m.len() as usize);
    f.take(limit + 1).read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= limit, "文件超过大小限制");
    Ok(data)
}
fn app_dir(id: &str, create: bool) -> Result<PathBuf> {
    let dir = managed_data_directory(remote_data_dir(), layout("apps"), create)?.join(id);
    private_program_directory(&dir, create)?;
    ensure!(
        dir.symlink_metadata()?.mode() & 0o777 == 0o700,
        "应用目录必须为私有目录（0700）"
    );
    Ok(dir)
}
pub fn run(args: &[String]) -> Result<Value> {
    if args.len() == 3 && args[0] == "backup" {
        backup::scheduled(&args[1], &args[2])?;
        return Ok(Value::Null);
    }
    if args.len() == 1 && args[0] == "compose" {
        let mut bytes = Vec::new();
        io::stdin().take(16385).read_to_end(&mut bytes)?;
        return compose::run(recipe::Request::parse(&bytes)?);
    }
    native::run(args)
}
