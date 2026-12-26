//! Only the signed desktop updater uses this partial cache. An incomplete file
//! can never replace a deferred, verified installer.
use super::{cache_package, cached_json, Update, BUSY, MAX_MANIFEST, MAX_PACKAGE};
use reqwest::{header, Client, Response, StatusCode};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncWriteExt, BufWriter},
    time::{sleep, timeout_at, Instant},
};

#[cfg(test)]
mod tests;

const RETRIES: u8 = 3;
const WINDOW: Duration = Duration::from_secs(30);
const MIN_BYTES: u64 = 32 * 1024;
const DISK_ERROR: &str = "无法写入更新缓存，请检查磁盘空间和目录权限。";
const OVERSIZED: &str = "更新文件过大，已停止下载。";

#[derive(Clone, Serialize)]
pub(super) struct Progress {
    percent: u8,
    resumed: bool,
    retry: Option<Retry>,
}

#[derive(Clone, Serialize)]
struct Retry {
    attempt: u8,
    limit: u8,
    seconds: u64,
    reason: String,
}

impl Progress {
    pub(super) fn verifying() -> Self {
        Self {
            percent: 100,
            resumed: false,
            retry: None,
        }
    }
}

enum Failure {
    Transient(String, u64),
    InvalidRange,
    Stop(String),
}

impl Failure {
    fn message(self) -> String {
        match self {
            Self::Transient(reason, _) | Self::Stop(reason) => reason,
            Self::InvalidRange => "更新服务器返回的文件范围无效。".into(),
        }
    }
}

impl From<reqwest::Error> for Failure {
    fn from(error: reqwest::Error) -> Self {
        let reason = if error.is_timeout() {
            "下载超时"
        } else if error.is_connect() {
            "无法连接 GitHub"
        } else {
            "下载中断"
        };
        Self::Transient(reason.into(), 0)
    }
}

impl From<std::io::Error> for Failure {
    fn from(_: std::io::Error) -> Self {
        Self::Stop(DISK_ERROR.into())
    }
}

fn http_error(response: &Response) -> Failure {
    let status = response.status();
    let message = format!("GitHub 返回 HTTP {}", status.as_u16());
    if status.is_server_error() || matches!(status.as_u16(), 408 | 429) {
        // Never retry sooner than requested. Defer long or unrecognized waits to the user.
        let delay = response
            .headers()
            .get(header::RETRY_AFTER)
            .map_or(Some(0), |value| value.to_str().ok()?.parse::<u64>().ok());
        if let Some(seconds @ 0..=60) = delay {
            return Failure::Transient(message, seconds);
        }
    }
    Failure::Stop(format!("{message}，请稍后重试。"))
}

fn backoff(attempt: u8, minimum: u64) -> Duration {
    Duration::from_secs(minimum.max(1 << attempt))
}

async fn document(mut response: Response, limit: u64) -> Result<Vec<u8>, Failure> {
    if response.status() != StatusCode::OK {
        return Err(http_error(&response));
    }
    if response.content_length().is_some_and(|size| size > limit) {
        return Err(Failure::Stop(OVERSIZED.into()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if bytes.len() as u64 + chunk.len() as u64 > limit {
            return Err(Failure::Stop(OVERSIZED.into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(crate) async fn read_response(response: Response, limit: u64) -> Result<Vec<u8>, String> {
    document(response, limit).await.map_err(Failure::message)
}

pub(super) async fn manifest(client: &Client, url: &str) -> Result<Option<Vec<u8>>, String> {
    for attempt in 0..=RETRIES {
        let result = match client
            .get(url)
            .timeout(Duration::from_secs(15))
            .send()
            .await
        {
            Ok(response) if response.status() == StatusCode::NOT_FOUND => return Ok(None),
            Ok(response) => document(response, MAX_MANIFEST).await,
            Err(error) => Err(error.into()),
        };
        match result {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(Failure::Transient(_, delay)) if attempt < RETRIES => {
                sleep(backoff(attempt, delay)).await
            }
            Err(error) => return Err(error.message()),
        }
    }
    unreachable!()
}

pub(super) fn lock(cache: &Path) -> Result<fs::File, &'static str> {
    fs::create_dir_all(cache.parent().ok_or(DISK_ERROR)?).map_err(|_| DISK_ERROR)?;
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(cache.with_extension("lock"))
        .map_err(|_| DISK_ERROR)?;
    file.try_lock().map_err(|_| BUSY)?;
    Ok(file)
}

pub(super) fn clear(cache: &Path) {
    let _ = fs::remove_file(cache.with_extension("part.json"));
    let _ = fs::remove_file(cache.with_extension("part"));
}

#[derive(Serialize, Deserialize)]
struct Checkpoint {
    url: String,
    signature: String,
    etag: Option<String>,
    total: Option<u64>,
}

struct Partial<'a> {
    cache: &'a Path,
    meta: Checkpoint,
    offset: u64,
}

impl<'a> Partial<'a> {
    fn open(cache: &'a Path, url: &str, signature: &str) -> Self {
        let meta = cached_json::<Checkpoint>(&cache.with_extension("part.json"));
        let file = fs::symlink_metadata(cache.with_extension("part")).ok();
        if let (Some(meta), Some(file)) = (meta, file) {
            let offset = file.len();
            if file.is_file()
                && offset > 0
                && offset <= MAX_PACKAGE
                && meta.url == url
                && meta.signature == signature
                && meta.total.is_none_or(|n| offset <= n && n <= MAX_PACKAGE)
                && meta.etag.as_deref().is_none_or(strong_etag)
            {
                return Self {
                    cache,
                    meta,
                    offset,
                };
            }
        }
        clear(cache);
        Self {
            cache,
            meta: Checkpoint {
                url: url.into(),
                signature: signature.into(),
                total: None,
                etag: None,
            },
            offset: 0,
        }
    }

    fn progress(&self, resumed: bool, retry: Option<Retry>) -> Progress {
        let percent = self
            .meta
            .total
            .filter(|&n| n > 0)
            .map_or(0, |n| (self.offset * 100 / n).min(99) as u8);
        Progress {
            percent,
            resumed,
            retry,
        }
    }

    fn output(&mut self, response: &Response) -> Result<fs::File, Failure> {
        let size = response.content_length();
        let etag = response
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .filter(|s| strong_etag(s));
        let path = self.cache.with_extension("part");
        if response.status() == StatusCode::PARTIAL_CONTENT {
            let total = range_total(response, self.offset).ok_or(Failure::InvalidRange)?;
            if self.offset == 0
                || self.meta.total.is_some_and(|n| n != total)
                || self
                    .meta
                    .etag
                    .as_deref()
                    .is_some_and(|tag| Some(tag) != etag)
            {
                return Err(Failure::InvalidRange);
            }
            self.meta.total = Some(total);
            let file = fs::OpenOptions::new().append(true).open(path)?;
            if file.metadata()?.len() != self.offset {
                return Err(Failure::InvalidRange);
            }
            return Ok(file);
        }
        // 200 also means the server ignored Range or the entity changed.
        // Never append a full response to the retained prefix.
        if size.is_some_and(|n| n > MAX_PACKAGE) {
            return Err(Failure::Stop(OVERSIZED.into()));
        }
        clear(self.cache);
        self.offset = 0;
        self.meta.total = size;
        self.meta.etag = etag.map(str::to_owned);
        let file = fs::File::create_new(path)?;
        cache_package(
            &self.cache.with_extension("part.json"),
            &serde_json::to_vec(&self.meta).map_err(|_| Failure::Stop(DISK_ERROR.into()))?,
        )?;
        Ok(file)
    }

    async fn attempt(
        &mut self,
        client: &Client,
        report: &impl Fn(Progress),
        window: Duration,
    ) -> Result<(), Failure> {
        // Start from the canonical GitHub URL on every attempt. A previous
        // redirect can be a short-lived, signed asset URL.
        let mut request = client
            .get(&self.meta.url)
            .header(header::ACCEPT_ENCODING, "identity")
            .timeout(Duration::from_secs(15 * 60));
        if self.offset > 0 {
            request = request.header(header::RANGE, format!("bytes={}-", self.offset));
            if let Some(tag) = &self.meta.etag {
                request = request.header(header::IF_RANGE, tag);
            }
        }
        let mut response = request.send().await?;
        match response.status() {
            StatusCode::OK | StatusCode::PARTIAL_CONTENT => {}
            StatusCode::RANGE_NOT_SATISFIABLE if self.offset > 0 => {
                return Err(Failure::InvalidRange)
            }
            _ => return Err(http_error(&response)),
        }
        if response
            .headers()
            .get(header::CONTENT_ENCODING)
            .is_some_and(|v| v != "identity")
        {
            return Err(Failure::Stop("更新文件的传输编码不受支持。".into()));
        }
        let file = self.output(&response)?;
        let mut out = BufWriter::with_capacity(128 * 1024, tokio::fs::File::from_std(file));
        let result = self.receive(&mut response, &mut out, report, window).await;
        // BufWriter drops unflushed data even after an ordinary network error.
        out.flush().await?;
        result
    }

    async fn receive(
        &mut self,
        response: &mut Response,
        out: &mut BufWriter<tokio::fs::File>,
        report: &impl Fn(Progress),
        window: Duration,
    ) -> Result<(), Failure> {
        let resumed = self.offset > 0;
        let mut last = None;
        let mut baseline = self.offset;
        let mut deadline = Instant::now() + window;
        loop {
            let event = self.progress(resumed, None);
            if last != Some(event.percent) {
                last = Some(event.percent);
                report(event);
            }
            // A few bytes every so often keep reqwest's per-read timeout alive.
            // Require meaningful progress even when the socket stays connected.
            let Some(chunk) = timeout_at(deadline, response.chunk())
                .await
                .map_err(|_| Failure::Transient("下载速度过慢".into(), 0))??
            else {
                break;
            };
            let next = self.offset + chunk.len() as u64;
            if next > MAX_PACKAGE || self.meta.total.is_some_and(|n| next > n) {
                return Err(Failure::Stop(OVERSIZED.into()));
            }
            out.write_all(&chunk).await?;
            self.offset = next;
            if self.offset - baseline >= MIN_BYTES {
                baseline = self.offset;
                deadline = Instant::now() + window;
            }
        }
        if self.offset == 0 || self.meta.total.is_some_and(|n| self.offset != n) {
            return Err(Failure::Transient("安装包未下载完整".into(), 0));
        }
        Ok(())
    }
}

fn strong_etag(value: &str) -> bool {
    value.len() >= 2
        && value.starts_with('"')
        && value.ends_with('"')
        && value[1..value.len() - 1]
            .bytes()
            .all(|b| b == b'!' || (b'#'..=b'~').contains(&b))
}

// Only the exact suffix we requested can be appended to the local file.
fn range_total(response: &Response, offset: u64) -> Option<u64> {
    let value = response
        .headers()
        .get(header::CONTENT_RANGE)?
        .to_str()
        .ok()?;
    let (range, size) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (first, last) = range.split_once('-')?;
    let total = size.parse::<u64>().ok()?;
    (total <= MAX_PACKAGE
        && offset < total
        && first.parse::<u64>().ok()? == offset
        && last.parse::<u64>().ok()? == total - 1
        && response
            .content_length()
            .is_none_or(|n| n == total - offset))
    .then_some(total)
}

pub(super) async fn installer(
    client: &Client,
    update: &Update,
    cache: &Path,
    report: &impl Fn(Progress),
) -> Result<PathBuf, String> {
    let part = Partial::open(cache, update.download_url.as_str(), &update.signature);
    fetch(client, part, report, WINDOW, RETRIES).await
}

async fn fetch(
    client: &Client,
    mut part: Partial<'_>,
    report: &impl Fn(Progress),
    window: Duration,
    retries: u8,
) -> Result<PathBuf, String> {
    let path = part.cache.with_extension("part");
    for attempt in 0..=retries {
        report(part.progress(part.offset > 0, None));
        if Some(part.offset) == part.meta.total && part.offset > 0 {
            return Ok(path);
        }
        let (reason, delay) = match part.attempt(client, report, window).await {
            Ok(()) => return Ok(path),
            Err(Failure::Stop(message)) => return Err(message),
            Err(Failure::Transient(reason, delay)) => (reason, delay),
            Err(Failure::InvalidRange) => {
                if part.offset == 0 {
                    return Err("更新服务器返回的文件范围无效。".into());
                }
                clear(part.cache);
                part.offset = 0;
                part.meta.total = None;
                ("续传范围不匹配，将重新下载".into(), 0)
            }
        };
        if attempt == retries {
            let hint = if part.offset > 0 {
                "已保留进度，点击「检查更新」继续下载。"
            } else {
                "请稍后重新检查更新。"
            };
            return Err(format!("{reason}。{hint}"));
        }
        let wait = backoff(attempt, delay);
        report(part.progress(
            false,
            Some(Retry {
                attempt: attempt + 1,
                limit: retries,
                seconds: wait.as_secs(),
                reason,
            }),
        ));
        sleep(wait).await;
    }
    unreachable!()
}
