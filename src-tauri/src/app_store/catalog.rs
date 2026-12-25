use crate::app_update::{cache_package, github_client, read_response};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use ring::signature;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path, time::Duration};
use tokio::sync::Mutex;

const KEY: &str = "agGVXI8EXsh57h05z_1mrEnZBY18iwIpocw9k5XThqM";
const ENDPOINT: &str =
    "https://github.com/qiweiff/star-ssh-appstore/releases/latest/download/catalog.signed.json";
const SEED: &[u8] = include_bytes!("seed.json");
const INVALID: &str = "应用目录格式或签名无效";
const MAX_CATALOG: u64 = 65536;
const MAX_PACKAGE: u64 = 64 * 1024 * 1024;
static UPDATES: Mutex<()> = Mutex::const_new(());

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Catalog {
    schema: u32,
    pub revision: u64,
    apps: Vec<Application>,
}

#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Application {
    id: String,
    adapter: String,
    name: String,
    description: String,
    #[serde(default)]
    releases: Vec<Release>,
}

#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Release {
    version: String,
    amd64: String,
    arm64: String,
}

#[derive(Serialize)]
pub(crate) struct Listing {
    #[serde(flatten)]
    catalog: Catalog,
    warning: Option<String>,
}

fn verify(bytes: &[u8]) -> Result<Catalog, String> {
    if bytes.len() as u64 > MAX_CATALOG {
        return Err(INVALID.into());
    }
    let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let raw = STANDARD.decode(envelope.payload).map_err(|_| INVALID)?;
    let sig = STANDARD.decode(envelope.signature).map_err(|_| INVALID)?;
    signature::UnparsedPublicKey::new(
        &signature::ED25519,
        URL_SAFE_NO_PAD.decode(KEY).map_err(|_| INVALID)?,
    )
    .verify(&raw, &sig)
    .map_err(|_| INVALID)?;
    let doc: Catalog = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
    let [nginx, xray] = doc.apps.as_slice() else {
        return Err(INVALID.into());
    };
    if doc.schema != 1
        || doc.revision == 0
        || nginx.id != "nginx"
        || nginx.adapter != "site-certs"
        || !nginx.releases.is_empty()
        || xray.id != "xray"
        || xray.adapter != "xray-core"
        || !(1..=6).contains(&xray.releases.len())
    {
        return Err(INVALID.into());
    }
    let mut previous = None;
    for release in &xray.releases {
        let v = Version::parse(&release.version).map_err(|_| INVALID)?;
        if !v.build.is_empty()
            || !v.pre.is_empty()
            || previous.is_some_and(|p| p <= v)
            || release.amd64 == release.arm64
            || [&release.amd64, &release.arm64].iter().any(|h| {
                h.len() != 64
                    || !h
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
        {
            return Err(INVALID.into());
        }
        previous = Some(v);
    }
    Ok(doc)
}

fn read_limited(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let mut data = vec![];
    fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut data)
        .ok()?;
    (data.len() as u64 <= limit).then_some(data)
}

pub(super) fn local(dir: &Path) -> Result<Catalog, String> {
    let seed = verify(SEED)?;
    let cached = read_limited(&dir.join("catalog.json"), MAX_CATALOG).and_then(|b| verify(&b).ok());
    Ok(cached
        .filter(|c| c.revision > seed.revision)
        .unwrap_or(seed))
}

async fn fetch(url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let response = github_client()?
        .get(url)
        .timeout(Duration::from_secs(if limit == MAX_CATALOG {
            20
        } else {
            180
        }))
        .send()
        .await
        .map_err(|_| "无法连接 GitHub，请检查本机网络")?;
    read_response(response, limit, |_| {}).await
}

fn accept(dir: &Path, previous: &Catalog, bytes: &[u8]) -> Result<Catalog, String> {
    let next = verify(bytes)?;
    if next.revision < previous.revision
        || (next.revision == previous.revision && next != *previous)
    {
        return Err("拒绝过期或重复编号的应用目录".into());
    }
    if next.revision > previous.revision {
        cache_package(&dir.join("catalog.json"), bytes)
            .map_err(|e| format!("无法保存应用目录: {e}"))?;
    }
    Ok(next)
}

pub(super) async fn listing(dir: &Path, refresh: bool) -> Result<Listing, String> {
    let bytes = if refresh {
        Some(fetch(ENDPOINT, MAX_CATALOG).await)
    } else {
        None
    };
    let _guard = UPDATES.lock().await;
    let mut catalog = local(dir)?;
    let mut warning = None;
    if let Some(result) = bytes {
        match result.and_then(|b| accept(dir, &catalog, &b)) {
            Ok(next) => catalog = next,
            Err(message) => warning = Some(format!("{message}，正在使用本机已验证目录。")),
        }
    }
    Ok(Listing { catalog, warning })
}

pub(super) struct Package {
    pub version: String,
    pub digest: String,
    pub data: Vec<u8>,
}

impl Catalog {
    fn source(&self, version: &str, arch: &str) -> Result<(String, &str), String> {
        let entry = self.apps[1]
            .releases
            .iter()
            .find(|e| e.version == version)
            .ok_or("版本不在已验证的应用目录中，请刷新")?;
        let (platform, hash) = match arch {
            "amd64" => ("64", &entry.amd64),
            "arm64" => ("arm64-v8a", &entry.arm64),
            _ => return Err("不支持的服务器架构".into()),
        };
        Ok((format!("https://github.com/XTLS/Xray-core/releases/download/v{version}/Xray-linux-{platform}.zip"),hash))
    }

    pub(super) async fn package(
        &self,
        dir: &Path,
        version: &str,
        arch: &str,
    ) -> Result<Package, String> {
        let (url, hash) = self.source(version, arch)?;
        let path = dir.join(format!("{hash}.zip"));
        let valid = |data: &[u8]| hex::encode(Sha256::digest(data)) == hash;
        let data = match read_limited(&path, MAX_PACKAGE).filter(|data| valid(data)) {
            Some(data) => data,
            None => {
                let bytes = fetch(&url, MAX_PACKAGE).await?;
                if !valid(&bytes) {
                    return Err("Xray 安装包摘要不符，已取消上传".into());
                }
                cache_package(&path, &bytes).map_err(|e| format!("无法缓存安装包: {e}"))?;
                bytes
            }
        };
        Ok(Package {
            version: version.into(),
            digest: hash.into(),
            data,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_seed_and_pinned_sources() {
        let catalog = verify(SEED).unwrap();
        let v = &catalog.apps[1].releases[0].version;
        assert!(catalog
            .source(v, "arm64")
            .unwrap()
            .0
            .ends_with("Xray-linux-arm64-v8a.zip"));
        assert!(catalog
            .source(v, "amd64")
            .unwrap()
            .0
            .ends_with("Xray-linux-64.zip"));
        assert!(catalog.source(v, "other").is_err());
        assert!(catalog.source("../other", "arm64").is_err());
        let mut doc: serde_json::Value = serde_json::from_slice(SEED).unwrap();
        doc["payload"] = STANDARD.encode(b"modified").into();
        assert!(verify(&serde_json::to_vec(&doc).unwrap()).is_err());
    }
    #[test]
    fn rejects_rollback_even_with_a_valid_signature() {
        let mut previous = verify(SEED).unwrap();
        previous.revision += 1;
        assert!(accept(Path::new("."), &previous, SEED).is_err());
    }
}
