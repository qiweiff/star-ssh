//! Only trusted desktop adapters construct sources. Never accept a URL, cache
//! path, verifier or command from the webview or from the signed catalog.
use super::install::{transfer_progress, InstallProgress, ReportProgress};
use crate::app_update::{cache_package, github_client};
use reqwest::{Client, StatusCode};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

pub(crate) fn digest(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

pub(crate) fn read_cache(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let file = fs::File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut data = Vec::new();
    file.take(limit + 1).read_to_end(&mut data).ok()?;
    (data.len() as u64 <= limit).then_some(data)
}

// Only specialized formats need a custom check. They can describe extra work
// (e.g. bundling a Debian package with its repository signatures).
type ExtraStep<'a> = &'a dyn Fn(&'static str, Option<u8>);
type Check = Box<dyn FnOnce(Vec<u8>, ExtraStep<'_>) -> Result<Vec<u8>, String> + Send>;

pub(crate) enum PackageSource {
    Ready(Vec<u8>),
    Pinned {
        url: String,
        sha256: String,
        cache: PathBuf,
    },
    Remote {
        client: Client,
        url: String,
        limit: u64,
        // Packages with a self-contained signature can instead be checked by the helper.
        check: Option<Check>,
    },
}

impl PackageSource {
    pub(super) async fn load(self, report: ReportProgress<'_>) -> Result<Vec<u8>, String> {
        match self {
            Self::Ready(bytes) => Ok(bytes),
            Self::Pinned { url, sha256, cache } => {
                const LIMIT: u64 = 64 * 1024 * 1024;
                let valid = |bytes: &[u8]| {
                    report(InstallProgress::Verifying);
                    digest(bytes) == sha256
                };
                if let Some(data) = read_cache(&cache, LIMIT).filter(|data| valid(data)) {
                    return Ok(data);
                }
                let data = fetch(&github_client()?, &url, LIMIT, Some(report)).await?;
                if !valid(&data) {
                    return Err("安装包摘要不符，已取消上传".into());
                }
                cache_package(&cache, &data).map_err(|e| format!("无法缓存安装包: {e}"))?;
                Ok(data)
            }
            Self::Remote {
                client,
                url,
                limit,
                check,
            } => {
                let data = fetch(&client, &url, limit, Some(report)).await?;
                if let Some(check) = check {
                    report(InstallProgress::Verifying);
                    check(data, &|label, percent| {
                        report(InstallProgress::Custom {
                            label,
                            percent: percent.map(|p| p.min(100)),
                        });
                    })
                } else {
                    Ok(data)
                }
            }
        }
    }
}

pub(crate) async fn metadata(client: &Client, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    fetch(client, url, limit, None).await
}

async fn fetch(
    client: &Client,
    url: &str,
    limit: u64,
    report: Option<ReportProgress<'_>>,
) -> Result<Vec<u8>, String> {
    if let Some(report) = report {
        report(InstallProgress::Downloading { percent: None });
    }
    let host = if url.starts_with("https://nginx.org/") {
        "nginx.org"
    } else {
        "GitHub"
    };
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(if report.is_some() { 180 } else { 30 }))
        .send()
        .await
        .map_err(|_| format!("无法连接 {host}，请检查本机网络。"))?;
    if response.status() != StatusCode::OK {
        return Err(format!("{host} 返回 HTTP {}。", response.status().as_u16()));
    }
    let oversized = "下载内容过大，已停止下载。";
    if response.content_length().is_some_and(|size| size > limit) {
        return Err(oversized.into());
    }
    let mut data = Vec::new();
    let mut progress = transfer_progress(response.content_length(), |percent| {
        if let Some(report) = report {
            report(InstallProgress::Downloading {
                percent: Some(percent),
            });
        }
    });
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| format!("{host} 下载中断，请重试。"))?
    {
        if (data.len() + chunk.len()) as u64 > limit {
            return Err(oversized.into());
        }
        data.extend_from_slice(&chunk);
        progress(data.len());
    }
    if data.is_empty() {
        return Err(format!("{host} 返回空文件"));
    }
    Ok(data)
}
