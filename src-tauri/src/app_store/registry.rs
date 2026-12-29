//! This local manifest is also embedded in the helper. Downloaded catalogs
//! cannot add service names or change an application's installation format.
use serde::Deserialize;
use std::{collections::BTreeMap, sync::LazyLock};

#[derive(Deserialize)]
pub(super) struct Builtin {
    pub adapter: String,
    pub since: u64,
    pub services: Vec<String>,
    pub archive: Option<String>,
    pub github: Option<GitHubRelease>,
}

#[derive(Deserialize)]
pub(super) struct GitHubRelease {
    pub repository: String,
    pub amd64: String,
    pub arm64: String,
}

pub(super) static BUILTINS: LazyLock<BTreeMap<String, Builtin>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../helper/store-apps.json"))
        .expect("invalid bundled app manifest")
});

pub(super) fn archive_extension(id: &str) -> Result<&'static str, String> {
    if super::catalog::tool_id(id) {
        return Ok("bin");
    }
    BUILTINS
        .get(id)
        .and_then(|spec| spec.archive.as_deref())
        .ok_or_else(|| "不支持的应用安装包".into())
}

// Include every locally supported service, even if the current signed
// catalog is older or temporarily unavailable.
pub(crate) fn migration_guard() -> String {
    BUILTINS
        .values()
        .flat_map(|app| &app.services)
        .map(|name| format!("test ! -e /etc/systemd/system/star-ssh-{name}.service"))
        .collect::<Vec<_>>()
        .join(" && ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_covers_each_registered_unit_once() {
        let mut units = std::collections::HashSet::new();
        for (id, spec) in BUILTINS.iter() {
            assert!(!super::super::catalog::tool_id(id));
            assert!(spec.since > 0);
            assert_eq!(spec.services.is_empty(), spec.archive.is_none());
            assert_eq!(spec.archive.is_some(), spec.github.is_some());
            if let Some(source) = &spec.github {
                let extension = archive_extension(id).unwrap();
                assert_eq!(source.repository.split('/').count(), 2);
                for part in source.repository.split('/') {
                    assert!(
                        !part.is_empty()
                            && part
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                    );
                }
                for asset in [&source.amd64, &source.arm64] {
                    assert!(asset.ends_with(&format!(".{extension}")));
                    assert!(asset
                        .replace("{version}", "1.0.0")
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_')));
                }
            }
            for name in &spec.services {
                assert!(
                    !name.is_empty()
                        && name
                            .bytes()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
                );
                assert!(units.insert(name.as_str()));
                assert!(migration_guard().contains(&format!("/star-ssh-{name}.service")));
            }
        }
        for name in ["xray", "frps", "frpc"] {
            assert!(units.contains(name));
        }
        assert_eq!(archive_extension("xray").unwrap(), "zip");
        assert_eq!(archive_extension("frp").unwrap(), "tar.gz");
        assert_eq!(archive_extension("tool-test").unwrap(), "bin");
        assert!(archive_extension("nginx").is_err());
        assert!(archive_extension("unknown").is_err());
    }
}
