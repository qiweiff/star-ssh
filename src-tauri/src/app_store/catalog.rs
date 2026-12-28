use super::package::{read_cache, PackageSource};
use crate::app_update::{cache_package, github_client, read_response};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use ring::signature;
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{path::Path, time::Duration};
use tokio::sync::Mutex;

const KEY: &str = "agGVXI8EXsh57h05z_1mrEnZBY18iwIpocw9k5XThqM";
const ENDPOINT: &str =
    "https://github.com/qiweiff/star-ssh-appstore/releases/latest/download/catalog.signed.json";
const SEED: &[u8] = include_bytes!("seed.json");
const INVALID: &str = "应用目录格式或签名无效";
const MAX_CATALOG: u64 = 65536;
// Built-in integrations retain their IDs and order. Only inert tool
// installations may be added by the signed catalog without a new client.
const APPS: &[(&str, &str)] = &[("nginx", "site-certs"), ("xray", "xray-core")];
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

#[derive(Deserialize, Serialize, Debug, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
struct Application {
    id: String,
    adapter: String,
    name: String,
    description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    repository: Option<String>,
    #[serde(default)]
    releases: Vec<Release>,
}

#[derive(Deserialize, Serialize, Debug, PartialEq, Clone)]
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
    validate(&doc)?;
    Ok(doc)
}

pub(super) fn tool_id(id: &str) -> bool {
    id.strip_prefix("tool-").is_some_and(|s| {
        (1..=40).contains(&s.len())
            && s.as_bytes()[0].is_ascii_alphanumeric()
            && s.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    })
}

fn validate(doc: &Catalog) -> Result<(), String> {
    if doc.schema != 1 || doc.revision == 0 || !(APPS.len()..=32).contains(&doc.apps.len()) {
        return Err(INVALID.into());
    }
    for (index, app) in doc.apps.iter().enumerate() {
        if [&app.name, &app.description].iter().any(|s| {
            s.trim().is_empty() || s.chars().count() > 140 || s.chars().any(char::is_control)
        }) {
            return Err(INVALID.into());
        }
        if let Some(&(id, adapter)) = APPS.get(index) {
            if app.id != id || app.adapter != adapter || app.repository.is_some() {
                return Err(INVALID.into());
            }
        } else {
            let repo = app.repository.as_deref().ok_or(INVALID)?;
            if !tool_id(&app.id)
                || app.adapter != "linux-binary"
                || doc.apps[..index].iter().any(|a| a.id == app.id)
                || repo.split('/').count() != 2
                || repo.split('/').any(|s| {
                    !(1..=64).contains(&s.len())
                        || !s.as_bytes()[0].is_ascii_alphanumeric()
                        || !s
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                })
            {
                return Err(INVALID.into());
            }
        }
        if app.adapter == "site-certs" {
            if !app.releases.is_empty() {
                return Err(INVALID.into());
            }
        } else {
            validate_releases(&app.releases)?;
        }
    }
    Ok(())
}

fn validate_releases(releases: &[Release]) -> Result<(), String> {
    if !(1..=6).contains(&releases.len()) {
        return Err(INVALID.into());
    }
    let mut previous = None;
    for release in releases {
        let v = Version::parse(&release.version).map_err(|_| INVALID)?;
        if v.major > 99999
            || v.minor > 99999
            || v.patch > 99999
            || !v.build.is_empty()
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
    Ok(())
}

pub(super) fn local(dir: &Path) -> Result<Catalog, String> {
    let seed = verify(SEED)?;
    let cached = read_cache(&dir.join("catalog.json"), MAX_CATALOG).and_then(|b| verify(&b).ok());
    Ok(cached
        .filter(|c| c.revision > seed.revision)
        .unwrap_or(seed))
}

async fn fetch_catalog() -> Result<Vec<u8>, String> {
    let response = github_client()?
        .get(ENDPOINT)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| "无法连接 GitHub，请检查本机网络")?;
    read_response(response, MAX_CATALOG).await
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
        Some(fetch_catalog().await)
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

impl Catalog {
    pub(super) fn allows(&self, id: &str) -> bool {
        self.apps
            .iter()
            .any(|app| app.id == id && app.adapter != "site-certs")
    }

    fn source(&self, id: &str, version: &str, arch: &str) -> Result<(String, &str), String> {
        let app = self.apps.iter().find(|app| app.id == id).ok_or(INVALID)?;
        let entry = app
            .releases
            .iter()
            .find(|e| e.version == version)
            .ok_or("版本不在已验证的应用目录中，请刷新")?;
        let hash = match arch {
            "amd64" => &entry.amd64,
            "arm64" => &entry.arm64,
            _ => return Err("不支持的服务器架构".into()),
        };
        let url = match app.adapter.as_str() {
            "xray-core" => {
                let platform = if arch == "amd64" { "64" } else { "arm64-v8a" };
                format!("https://github.com/XTLS/Xray-core/releases/download/v{version}/Xray-linux-{platform}.zip")
            }
            "linux-binary" => {
                let repo = app.repository.as_deref().ok_or(INVALID)?;
                let (_, name) = repo.split_once('/').ok_or(INVALID)?;
                format!(
                    "https://github.com/{repo}/releases/download/v{version}/{name}-linux-{arch}"
                )
            }
            _ => return Err(INVALID.into()),
        };
        Ok((url, hash))
    }
}

pub(super) fn package(
    dir: &Path,
    id: &str,
    revision: u64,
    version: &str,
    arch: &str,
) -> Result<PackageSource, String> {
    let doc = local(dir)?;
    if doc.revision != revision {
        return Err("应用目录已更新，请刷新后重试".into());
    }
    let (url, hash) = doc.source(id, version, arch)?;
    Ok(PackageSource::Pinned {
        url,
        sha256: hash.into(),
        cache: dir.join(format!(
            "{hash}.{}",
            if tool_id(id) { "bin" } else { "zip" }
        )),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_tools_use_fixed_release_paths_and_distinct_ids() {
        let mut doc = verify(SEED).unwrap();
        doc.apps.truncate(APPS.len());
        let mut tool = doc.apps[1].clone();
        tool.id = "tool-example".into();
        tool.adapter = "linux-binary".into();
        tool.repository = Some("example/demo".into());
        doc.apps.push(tool.clone());
        validate(&doc).unwrap();
        let version = &tool.releases[0].version;
        assert_eq!(
            doc.source(&tool.id, version, "arm64").unwrap().0,
            format!(
                "https://github.com/example/demo/releases/download/v{version}/demo-linux-arm64"
            )
        );
        assert!(!doc.allows("nginx") && !doc.allows("tool-other"));
        doc.apps.push(tool.clone());
        assert!(validate(&doc).is_err());
        doc.apps.pop();
        for bad in [
            "a/..",
            "a/b/c",
            "example/a?x",
            "https://elsewhere",
            "/foo",
            "a/a b",
        ] {
            doc.apps[2].repository = Some(bad.into());
            assert!(validate(&doc).is_err());
        }
        for id in ["xray", "tool-", "tool-..", "tool-a/b", "tool-a;ls"] {
            assert!(!tool_id(id));
        }
        doc.apps.truncate(APPS.len());
        for i in 0..30 {
            let mut app = tool.clone();
            app.id = format!("tool-{i}");
            doc.apps.push(app);
        }
        validate(&doc).unwrap();
        doc.apps.push(tool);
        assert!(validate(&doc).is_err());
    }
    #[test]
    fn signed_seed_and_pinned_sources() {
        let catalog = verify(SEED).unwrap();
        let v = &catalog
            .apps
            .iter()
            .find(|app| app.id == "xray")
            .unwrap()
            .releases[0]
            .version;
        assert!(catalog.source("other", v, "amd64").is_err());
        let cache = tempfile::tempdir().unwrap();
        assert!(package(cache.path(), "xray", catalog.revision + 1, v, "amd64").is_err());
        assert!(catalog
            .source("xray", v, "arm64")
            .unwrap()
            .0
            .ends_with("Xray-linux-arm64-v8a.zip"));
        assert!(catalog
            .source("xray", v, "amd64")
            .unwrap()
            .0
            .ends_with("Xray-linux-64.zip"));
        assert!(catalog.source("xray", v, "other").is_err());
        assert!(catalog.source("xray", "../other", "arm64").is_err());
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
