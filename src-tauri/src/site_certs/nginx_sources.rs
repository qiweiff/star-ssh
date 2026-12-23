mod official;
mod starssh;

use crate::app_update::cache_package;
use reqwest::{Client, StatusCode};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, Manager};

const MAX_DOWNLOAD: u64 = 32 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub(crate) struct Target {
    pub platform: String,
    pub repository: String,
}

impl Target {
    fn arch(&self) -> Result<&str, String> {
        match self.platform.as_str() {
            "linux-amd64" => Ok("amd64"),
            "linux-arm64" => Ok("arm64"),
            _ => Err("不支持的 Nginx 服务器架构".into()),
        }
    }
}

pub(crate) fn bundled_version() -> Option<String> {
    if cfg!(debug_assertions) && !cfg!(has_nginx) {
        return None;
    }
    include_str!("../../../scripts/nginx/sources.txt")
        .lines()
        .next()?
        .rsplit_once("/nginx-")?
        .1
        .strip_suffix(".tar.gz")
        .map(str::to_owned)
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Source {
    Bundled,
    Stable,
    Mainline,
    Starssh,
}

impl Source {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Bundled => "bundled",
            Self::Starssh => "starssh",
            Self::Stable => "stable",
            Self::Mainline => "mainline",
        }
    }
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct Choice {
    pub source: Source,
    pub version: String,
    pub id: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct Entry {
    choice: Choice,
    cached: bool,
}

#[derive(Default, Serialize)]
pub(crate) struct Catalog {
    entries: Vec<Entry>,
    warning: Option<String>,
}

fn sort_versions(entries: &mut [Entry]) {
    entries.sort_by_cached_key(|e| std::cmp::Reverse(Version::parse(&e.choice.version).ok()));
}

fn cache_dir(app: &AppHandle, target: &Target) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法访问 Nginx 缓存")?
        .join("nginx")
        .join(target.arch()?))
}

pub(super) fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn read_cache(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let file = fs::File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut data = Vec::new();
    file.take(limit + 1).read_to_end(&mut data).ok()?;
    (data.len() as u64 <= limit).then_some(data)
}

async fn download(client: &Client, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let host = if url.starts_with("https://nginx.org/") {
        "nginx.org"
    } else {
        "GitHub"
    };
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(if limit < MAX_DOWNLOAD {
            30
        } else {
            180
        }))
        .send()
        .await
        .map_err(|_| format!("无法连接 {host}，请检查本机网络或选择内置版。"))?;
    if response.status() != StatusCode::OK {
        return Err(format!("{host} 返回 HTTP {}。", response.status().as_u16()));
    }
    let mut data = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| format!("{host} 下载中断，请重试。"))?
    {
        if (data.len() + chunk.len()) as u64 > limit {
            return Err("Nginx 下载内容过大".into());
        }
        data.extend_from_slice(&chunk);
    }
    if data.is_empty() {
        return Err(format!("{host} 返回空文件"));
    }
    Ok(data)
}

#[tauri::command]
pub(crate) async fn site_certs_nginx_versions(
    app: AppHandle,
    target: Target,
    kind: String,
) -> Result<Catalog, String> {
    target.arch()?;
    match kind.as_str() {
        "official" => official::list(&target).await,
        "starssh" => starssh::list(&cache_dir(&app, &target)?, &target).await,
        _ => Err("未知的 Nginx 来源".into()),
    }
}

pub(super) async fn prepare(
    app: &AppHandle,
    target: &Target,
    choice: &Choice,
) -> Result<Vec<u8>, String> {
    target.arch()?;
    match choice.source {
        Source::Bundled => {
            if bundled_version().as_deref() != Some(&choice.version) {
                return Err("本机内置版本不匹配，请重新打开安装窗口。".into());
            }
            Ok(super::nginx::nginx_binary_for_platform(&target.platform)?.to_vec())
        }
        Source::Starssh => starssh::prepare(&cache_dir(app, target)?, target, choice).await,
        Source::Stable | Source::Mainline => official::prepare(target, choice).await,
    }
}
