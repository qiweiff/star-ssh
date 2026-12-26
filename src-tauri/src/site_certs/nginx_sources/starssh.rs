use super::{
    cache_package, download, read_cache, sort_versions, Catalog, Choice, Entry, PackageSource,
    Source, Target, MAX_DOWNLOAD,
};
use crate::app_update::github_client;
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use regex::Regex;
use semver::Version;
use serde::Deserialize;
use std::{fs, path::Path};

const KEY: Option<&str> = option_env!("STAR_SSH_UPDATER_PUBKEY");
const RELEASES: &str = "https://api.github.com/repos/qiweiff/star-ssh/releases?per_page=100";
const DOWNLOAD: &str = "https://github.com/qiweiff/star-ssh/releases/download";
const BAD_SIGNATURE: &str = "StarSSH 独立版签名或版本不匹配，已取消安装。";

fn decode(encoded: &[u8]) -> Result<String, String> {
    std::str::from_utf8(encoded)
        .ok()
        .and_then(|s| STANDARD.decode(s.trim()).ok())
        .and_then(|b| String::from_utf8(b).ok())
        .ok_or_else(|| BAD_SIGNATURE.to_owned())
}

fn public_key() -> Result<PublicKey, String> {
    let key = KEY
        .filter(|k| !k.trim().is_empty())
        .ok_or("此构建未配置独立版验签公钥，请使用正式版客户端。")?;
    PublicKey::decode(&decode(key.as_bytes())?).map_err(|_| BAD_SIGNATURE.to_owned())
}

fn verify(key: &PublicKey, name: &str, data: &[u8], encoded: &[u8]) -> Result<(), String> {
    let signature = Signature::decode(&decode(encoded)?).map_err(|_| BAD_SIGNATURE.to_owned())?;
    key.verify(data, &signature, false)
        .map_err(|_| BAD_SIGNATURE.to_owned())?;
    // Bind the recipe, version and CPU to the authenticated filename. Version 0.0.0
    // also prevents these assets being accepted as a future desktop app update.
    let comment = signature.trusted_comment();
    if !comment.split('\t').any(|f| f == format!("file:{name}"))
        || !comment.split('\t').any(|f| f == "version:0.0.0")
        || !data.starts_with(b"\x7fELF")
    {
        return Err(BAD_SIGNATURE.into());
    }
    Ok(())
}

fn parse_tag(tag: &str) -> Option<Choice> {
    let (version, recipe) = tag.strip_prefix("nginx-v")?.split_once('-')?;
    let v = Version::parse(version).ok()?;
    if !v.pre.is_empty()
        || !v.build.is_empty()
        || !Regex::new("^[a-f0-9]{12}$").unwrap().is_match(recipe)
    {
        return None;
    }
    Some(Choice {
        source: Source::Starssh,
        version: version.into(),
        id: tag.into(),
    })
}

fn cached(dir: &Path, name: &str, key: &PublicKey) -> Option<Vec<u8>> {
    let sig = read_cache(&dir.join(format!("{name}.sig")), 4096)?;
    let data = read_cache(&dir.join(name), MAX_DOWNLOAD)?;
    verify(key, name, &data, &sig).ok()?;
    Some(data)
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    assets: Vec<Asset>,
}
#[derive(Deserialize)]
struct Asset {
    name: String,
}

async fn remote_entries(platform: &str) -> Result<Vec<Choice>, String> {
    let data = download(&github_client()?, RELEASES, 4 * 1024 * 1024).await?;
    let releases: Vec<Release> = serde_json::from_slice(&data).map_err(|_| "无法读取独立版列表")?;
    Ok(releases
        .into_iter()
        .filter(|r| !r.draft)
        .filter_map(|r| {
            let choice = parse_tag(&r.tag_name)?;
            let name = format!("{}-{platform}", choice.id);
            (r.assets.iter().any(|a| a.name == name)
                && r.assets.iter().any(|a| a.name == format!("{name}.sig")))
            .then_some(choice)
        })
        .collect())
}

pub(super) async fn list(dir: &Path, target: &Target) -> Result<Catalog, String> {
    let key = public_key()?;
    let mut catalog = Catalog::default();
    let suffix = format!("-{}", target.platform);
    for item in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = item.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(choice) = name.strip_suffix(&suffix).and_then(parse_tag) else {
            continue;
        };
        if cached(dir, name, &key).is_some() {
            catalog.entries.push(Entry {
                choice,
                cached: true,
            });
        }
    }
    match remote_entries(&target.platform).await {
        Ok(builds) => {
            for choice in builds {
                if !catalog.entries.iter().any(|e| e.choice == choice) {
                    catalog.entries.push(Entry {
                        choice,
                        cached: false,
                    });
                }
            }
        }
        Err(e) if catalog.entries.is_empty() => return Err(e),
        Err(e) => catalog.warning = Some(format!("未能刷新，当前显示本机缓存。{e}")),
    }
    sort_versions(&mut catalog.entries);
    Ok(catalog)
}

pub(super) async fn prepare(
    dir: &Path,
    target: &Target,
    choice: &Choice,
) -> Result<PackageSource, String> {
    if parse_tag(&choice.id).as_ref() != Some(choice) {
        return Err("无效的 Nginx 独立版编号".into());
    }
    let key = public_key()?;
    let name = format!("{}-{}", choice.id, target.platform);
    if let Some(data) = cached(dir, &name, &key) {
        return Ok(PackageSource::Ready(data));
    }
    let url = format!("{DOWNLOAD}/{}/{name}", choice.id);
    let client = github_client()?;
    let sig = download(&client, &format!("{url}.sig"), 4096).await?;
    let dir = dir.to_owned();
    Ok(PackageSource::Remote {
        client,
        url,
        limit: MAX_DOWNLOAD,
        check: Some(Box::new(move |data, _| {
            verify(&key, &name, &data, &sig)?;
            // A full or read-only cache must not prevent installing verified bytes.
            let _ = cache_package(&dir.join(&name), &data);
            let _ = cache_package(&dir.join(format!("{name}.sig")), &sig);
            Ok(data)
        })),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_recipe_tags() {
        for name in [
            "v0.2.3",
            "nginx-v1.30.0-alpha",
            "nginx-v1.30.0-../../a",
            "nginx-v1.30.0-0123456789ab.exe",
        ] {
            assert!(parse_tag(name).is_none());
        }
        assert_eq!(
            parse_tag("nginx-v1.30.0-0123456789ab").unwrap().version,
            "1.30.0"
        );
    }

    #[test]
    fn checks_tauri_signature_filename_and_cached_bytes() {
        // Fixed test fixture generated with the Tauri CLI and a throwaway key.
        let key = PublicKey::decode(&decode(b"dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEIwMjVBRkY4NUJDQkQ3ODQKUldTRTE4dGIrSzhsc0dsZEdsN2NMbGplK21qQXFsc0RKWEpLZmNrajBTcGI0OVlQNUtQT3h4MUsK").unwrap()).unwrap();
        let sig=b"dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTRTE4dGIrSzhsc0hDYTR2RjIwTlFidWNJY2U0c0sxTnVMaWUrTFZNSHhUdHdtQmZIR3RwczVIdDJ1WTN3aituL0xEU3BWYWVFMDhPYWJqV2taWmYxL0p5eXFNWTVCTVE0PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MDE4Njg5CWZpbGU6bmdpbngtdjEuMzAuMC0wMTIzNDU2Nzg5YWItbGludXgtYW1kNjQJdmVyc2lvbjowLjAuMApFMkhCN2xzVmhPZHdIdjBCSUxyekFrWjRBbmtyV2lnWTBaUmRkOWZDUno0bEhUd3Zxa2JINHd3VVc3dHpHa0lhN0Z4ZlVRUDlteVFNcmRDcGlWU01BQT09Cg==";
        let name = "nginx-v1.30.0-0123456789ab-linux-amd64";
        let data = b"\x7fELF\x01\x02\x03\x04";
        assert!(verify(&key, name, data, sig).is_ok());
        assert!(verify(&key, "nginx-v1.30.0-0123456789ab-linux-arm64", data, sig).is_err());
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        cache_package(&dir.join(name), data).unwrap();
        cache_package(&dir.join(format!("{name}.sig")), sig).unwrap();
        assert_eq!(cached(&dir, name, &key).unwrap(), data);
        fs::write(dir.join(name), b"\x7fELFmodified").unwrap();
        assert!(cached(&dir, name, &key).is_none());
        fs::remove_dir_all(dir).unwrap();
    }
}
