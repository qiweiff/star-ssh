use super::package::{read_cache, PackageSource};
use super::registry::{archive_extension, BUILTINS};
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
    compose: Option<super::compose::Template>,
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
    if doc.schema != 1 || doc.revision == 0 || doc.apps.len() > 32 {
        return Err(INVALID.into());
    }
    let mut ids = std::collections::HashSet::new();
    for app in &doc.apps {
        if !ids.insert(app.id.as_str()) {
            return Err(INVALID.into());
        }
        if [&app.name, &app.description].iter().any(|s| {
            s.trim().is_empty() || s.chars().count() > 140 || s.chars().any(char::is_control)
        }) {
            return Err(INVALID.into());
        }
        if let Some(template) = &app.compose {
            if doc.revision < 5
                || (template.database.is_some() && doc.revision < 6)
                || app.adapter != "docker-compose"
                || app.repository.is_some()
                || !app.releases.is_empty()
                || !template.valid(&app.id)
            {
                return Err(INVALID.into());
            }
            continue;
        }
        if let Some(builtin) = BUILTINS.get(&app.id) {
            if doc.revision < builtin.since
                || app.adapter != builtin.adapter
                || app.repository.is_some()
            {
                return Err(INVALID.into());
            }
        } else {
            let repo = app.repository.as_deref().ok_or(INVALID)?;
            if !tool_id(&app.id)
                || app.adapter != "linux-binary"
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
        if BUILTINS
            .get(&app.id)
            .is_some_and(|spec| spec.github.is_none())
        {
            if !app.releases.is_empty() {
                return Err(INVALID.into());
            }
        } else {
            validate_releases(&app.releases)?;
        }
    }
    if BUILTINS
        .iter()
        .any(|(id, builtin)| builtin.since <= doc.revision && !ids.contains(id.as_str()))
    {
        return Err(INVALID.into());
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
    pub(super) fn template(
        &self,
        id: &str,
        revision: u64,
    ) -> Result<&super::compose::Template, String> {
        if self.revision != revision {
            return Err("应用目录已更新，请刷新后重试".into());
        }
        self.apps
            .iter()
            .find(|app| app.id == id)
            .and_then(|app| app.compose.as_ref())
            .ok_or_else(|| "此应用不在已验证的 Compose 目录中".into())
    }

    pub(super) fn allows(&self, id: &str) -> bool {
        self.apps
            .iter()
            .any(|app| app.id == id && !app.releases.is_empty())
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
        // Only inert tools can supply a repository in the signed catalog.
        // Service filenames come from the local manifest, with one allowed
        // substitution: the exact semver selected from the verified releases.
        let (repo, asset) = if let Some(builtin) = BUILTINS.get(id) {
            let source = builtin.github.as_ref().ok_or(INVALID)?;
            let name = if arch == "amd64" {
                &source.amd64
            } else {
                &source.arm64
            };
            (
                source.repository.as_str(),
                name.replace("{version}", version),
            )
        } else {
            let repo = app.repository.as_deref().ok_or(INVALID)?;
            let (_, name) = repo.split_once('/').ok_or(INVALID)?;
            (repo, format!("{name}-linux-{arch}"))
        };
        Ok((
            format!("https://github.com/{repo}/releases/download/v{version}/{asset}"),
            hash,
        ))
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
        cache: dir.join(format!("{hash}.{}", archive_extension(id)?)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compose_templates_are_pinned_to_the_verified_revision() {
        let mut doc = verify(SEED).unwrap();
        doc.apps.retain(|app| app.compose.is_none());
        let id = "compose-demo";
        let mut item = serde_json::json!({
            "id": id, "adapter": "docker-compose", "name": "Sample", "description": "Service",
            "compose": { "image": "docker.io/example/demo", "tag": "1.0.1",
               "digest": format!("sha256:{}", "a".repeat(64)), "port": 8080, "dataPath": "/data",
               "environment":{"MODE":"testing"}, "healthPath":"/health" }
        });
        doc.apps.push(serde_json::from_value(item.clone()).unwrap());
        doc.revision = 4;
        assert!(validate(&doc).is_err());
        doc.revision = 5;
        validate(&doc).unwrap();
        assert!(doc.template(id, 5).is_ok());
        assert!(doc.template(id, 4).is_err());
        assert!(doc.template("nginx", 5).is_err());
        assert!(!doc.allows(id));
        assert!(doc.source(id, "1.0.1", "amd64").is_err());
        for (field, invalid) in [
            ("tag", "latest"),
            ("dataPath", "/../etc"),
            ("digest", "abc"),
            ("image", "example.com/org/service"),
        ] {
            let mut changed = item.clone();
            changed["compose"][field] = invalid.into();
            *doc.apps.last_mut().unwrap() = serde_json::from_value(changed).unwrap();
            assert!(validate(&doc).is_err());
        }
        item["id"] = "compose-star-ssh-sync".into();
        *doc.apps.last_mut().unwrap() = serde_json::from_value(item.clone()).unwrap();
        assert!(validate(&doc).is_err());
        item["compose"]["privileged"] = true.into();
        assert!(serde_json::from_value::<Application>(item).is_err());
    }

    #[test]
    fn database_templates_require_local_profiles_and_revision_six() {
        use serde_json::json;
        let mut doc = verify(SEED).unwrap();
        doc.apps.retain(|app| app.compose.is_none());
        for (engine, tag, port, data) in [
            ("redis", "7.4.12-alpine", 6379, "/data"),
            ("mysql", "8.4.13.1", 3306, "/var/lib/mysql"),
            (
                "postgres",
                "17.12-bookworm",
                5432,
                "/var/lib/postgresql/data",
            ),
        ] {
            let id = format!("compose-{engine}");
            let item = json!({
                "id": id, "adapter":"docker-compose", "name":engine, "description":"Database",
                "compose": {"database":engine, "image":format!("docker.io/library/{engine}"),
                    "tag":tag, "port":port, "dataPath":data, "environment":{},
                    "digest":format!("sha256:{}", "a".repeat(64))}
            });
            doc.apps.push(serde_json::from_value(item.clone()).unwrap());
            doc.revision = 5;
            assert!(validate(&doc).is_err());
            doc.revision = 6;
            validate(&doc).unwrap();
            assert!(doc.template(&id, 6).is_ok());
            for (field, invalid) in [
                ("database", json!("unknown")),
                ("tag", json!("next")),
                ("port", json!(80)),
                ("image", json!("docker.io/example/custom")),
                ("healthPath", json!("/health")),
                ("dataPath", json!("/tmp")),
                ("environment", json!({"PASSWORD":"secret"})),
            ] {
                let mut changed = item.clone();
                changed["compose"][field] = invalid;
                *doc.apps.last_mut().unwrap() = serde_json::from_value(changed).unwrap();
                assert!(validate(&doc).is_err(), "{field}");
            }
            doc.apps.pop();
        }
    }

    #[test]
    fn database_requests_only_allow_structured_operations() {
        use super::super::compose::Request;
        use serde_json::json;
        let request = |op| json!({"type":"database", "instance":"abcd", "operation":op});
        for op in [
            json!({"kind":"overview"}),
            json!({"kind":"password"}),
            json!({"kind":"configure","text":"updated","expected":"initial"}),
            json!({"kind":"backup","name":""}),
            json!({"kind":"schedule","hour":-1,"keep":0}),
            json!({"kind":"removeBackup","file":"file.rdb"}),
        ] {
            let input = request(op);
            let parsed: Request = serde_json::from_value(input.clone()).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), input);
        }
        for op in [
            json!({"kind":"scheduled"}),
            json!({"kind":"sql","text":"SELECT 1"}),
            json!({"kind":"password","file":"/tmp"}),
            json!({"kind":"restore","name":"sample"}),
            json!({"kind":"create","name":"demo","command":"ignored"}),
        ] {
            assert!(serde_json::from_value::<Request>(request(op)).is_err());
        }
    }

    #[test]
    fn compose_request_accepts_only_typed_host_bindings() {
        use super::super::compose::Request;
        use serde_json::json;
        let request = json!({"type":"install","binding":{"mode":"local","port":14403}});
        for b in [
            json!({"mode":"local","port":14403}),
            json!({"mode":"all","port":65535}),
            json!({"mode":"ip","ip":"192.0.2.1","port":9000}),
            json!({"mode":"ip","ip":"::1","port":9000}),
            json!({"mode":"none"}),
        ] {
            let install = json!({"type":"install","binding":b});
            let update = json!({"type":"rebind","binding":b,"instance":"abcd","previous":request["binding"]});
            let start = json!({"type":"start","instance":"abcd","previous":b});
            let restart = json!({"type":"restart","instance":"abcd","previous":b});
            let recover = json!({"type":"recover","instance":"abcd","rollback":{"binding":b,"attempt":{"mode":"none"},"running":true}});
            for input in [install, update, start, restart, recover] {
                let parsed: Request = serde_json::from_value(input.clone()).unwrap();
                assert_eq!(serde_json::to_value(parsed).unwrap(), input);
            }
        }
        for invalid in [
            json!({"mode":"none","port":80}),
            json!({"mode":"local","port":0}),
            json!({"mode":"all","port":65536}),
            json!({"mode":"ip","ip":"invalid","port":80}),
            json!({"mode":"raw","ports":["80:80"]}),
            json!({"mode":"local","port":80,"ip":"0.0.0.0"}),
        ] {
            assert!(
                serde_json::from_value::<Request>(json!({"type":"install","binding":invalid}))
                    .is_err()
            );
        }
        assert!(serde_json::from_value::<Request>(
            json!({"type":"rebind","instance":"abcd","binding":{"mode":"none"}})
        )
        .is_err());
        for action in [
            "start",
            "restart",
            "recover",
            "deleteVolume",
            "clearVolumeRecord",
        ] {
            assert!(
                serde_json::from_value::<Request>(json!({"type":action,"instance":"abcd"}))
                    .is_err()
            );
        }
        for action in ["deleteVolume", "clearVolumeRecord"] {
            let request =
                json!({"type":action,"instance":"abcd","confirm":"starssh-compose-demo_data"});
            let decoded: Request = serde_json::from_value(request.clone()).unwrap();
            assert_eq!(serde_json::to_value(decoded).unwrap(), request);
            assert!(
                serde_json::from_value::<Request>(json!({"type":action,"confirm":"demo"})).is_err()
            );
        }
        for key in ["image", "command", "template", "instance"] {
            let mut changed = request.clone();
            changed[key] = "ignored".into();
            assert!(serde_json::from_value::<Request>(changed).is_err());
        }
    }

    #[test]
    fn docker_is_a_workspace_entry_only_from_revision_four() {
        let mut doc = verify(SEED).unwrap();
        doc.apps
            .retain(|app| app.id != "docker" && app.compose.is_none());
        doc.revision = 3;
        validate(&doc).unwrap();
        doc.revision = 4;
        assert!(validate(&doc).is_err());
        let mut docker = doc
            .apps
            .iter()
            .find(|app| app.id == "nginx")
            .unwrap()
            .clone();
        docker.id = "docker".into();
        docker.adapter = "docker-engine".into();
        doc.apps.push(docker);
        validate(&doc).unwrap();
        assert!(!doc.allows("docker"));
        doc.revision = 3;
        assert!(validate(&doc).is_err());
        doc.revision = 4;
        let releases = doc
            .apps
            .iter()
            .find(|app| app.id == "xray")
            .unwrap()
            .releases
            .clone();
        doc.apps.last_mut().unwrap().releases = releases;
        assert!(validate(&doc).is_err());
    }

    #[test]
    fn frp_has_a_fixed_source_and_requires_a_supported_catalog() {
        let mut doc = verify(SEED).unwrap();
        doc.apps
            .retain(|app| matches!(app.id.as_str(), "nginx" | "xray"));
        doc.revision = 3;
        assert!(validate(&doc).is_err());
        let mut frp = doc
            .apps
            .iter()
            .find(|app| app.id == "xray")
            .unwrap()
            .clone();
        frp.id = "frp".into();
        frp.adapter = "frp".into();
        frp.releases[0].version = "0.73.0".into();
        frp.releases.truncate(1);
        doc.apps.push(frp);
        validate(&doc).unwrap();
        assert!(doc.allows("frp"));
        for arch in ["amd64", "arm64"] {
            assert_eq!(doc.source("frp", "0.73.0", arch).unwrap().0,
                format!("https://github.com/fatedier/frp/releases/download/v0.73.0/frp_0.73.0_linux_{arch}.tar.gz"));
        }
        assert!(doc.source("frp", "0.73.0", "armv7").is_err());
        assert!(doc.source("frp", "0.72.0", "arm64").is_err());
        doc.apps.reverse();
        validate(&doc).unwrap();
        let frp = doc.apps.iter().position(|app| app.id == "frp").unwrap();
        doc.apps[frp].repository = Some("other/frp".into());
        assert!(validate(&doc).is_err());
        doc.apps[frp].repository = None;
        doc.apps.push(doc.apps[frp].clone());
        assert!(validate(&doc).is_err());
        doc.apps.pop();
        doc.revision = 2;
        assert!(validate(&doc).is_err());
    }

    #[test]
    fn signed_tools_use_fixed_release_paths_and_distinct_ids() {
        let mut doc = verify(SEED).unwrap();
        doc.apps.retain(|app| BUILTINS.contains_key(&app.id));
        let mut tool = doc
            .apps
            .iter()
            .find(|app| app.id == "xray")
            .unwrap()
            .clone();
        tool.id = "tool-example".into();
        tool.adapter = "linux-binary".into();
        tool.repository = Some("example/demo".into());
        doc.apps.insert(0, tool.clone());
        validate(&doc).unwrap();
        doc.apps.rotate_left(1);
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
            doc.apps.last_mut().unwrap().repository = Some(bad.into());
            assert!(validate(&doc).is_err());
        }
        for id in ["xray", "tool-", "tool-..", "tool-a/b", "tool-a;ls"] {
            assert!(!tool_id(id));
        }
        doc.apps.retain(|app| BUILTINS.contains_key(&app.id));
        for i in doc.apps.len()..32 {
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
