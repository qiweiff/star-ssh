use crate::file_replace::LocalDownload;
use reqwest::{redirect::Policy, Client, Response, StatusCode};
use semver::Version;
use serde::Serialize;
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{ipc::Channel, utils::config::BundleType, AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterBuilder, UpdaterExt};
use tokio::sync::Mutex;

const RELEASES: &str = "https://github.com/qiweiff/star-ssh/releases";
const MANIFEST: &str = "https://github.com/qiweiff/star-ssh/releases/latest/download/latest.json";
const PUBLIC_KEY: Option<&str> = option_env!("STAR_SSH_UPDATER_PUBKEY");
const MAX_PACKAGE: u64 = 512 * 1024 * 1024;
const BUSY: &str = "正在处理更新，请稍后再试。";

#[derive(Default)]
pub(crate) struct UpdateState(Mutex<Option<Update>>);

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum CheckResult {
    Manual,
    Unpublished,
    Current,
    Available { version: String },
    Ready { version: String },
}

#[derive(Clone, Serialize)]
pub(crate) struct DownloadProgress {
    version: String,
    percent: u8,
}

fn package_suffix(bundle: Option<BundleType>) -> Option<&'static str> {
    match bundle {
        Some(BundleType::Nsis) if cfg!(all(windows, target_arch = "x86_64")) => {
            Some("x64-setup.exe")
        }
        Some(BundleType::Deb) if cfg!(all(target_os = "linux", target_arch = "x86_64")) => {
            Some("amd64.deb")
        }
        _ => None,
    }
}

fn newer_version(current: &Version, value: &str) -> Result<Option<String>, String> {
    let latest = Version::parse(value)
        .ok()
        .filter(|v| v.pre.is_empty() && v.build.is_empty())
        .ok_or("无法识别更新清单中的正式版本号。")?;
    Ok((latest > *current).then(|| latest.to_string()))
}

fn package_url(version: &str, suffix: &str) -> String {
    format!("{RELEASES}/download/v{version}/star-ssh_{version}_{suffix}")
}

fn parse_update(
    builder: UpdaterBuilder,
    manifest: serde_json::Value,
    key: &str,
    version: &str,
    suffix: &str,
) -> Result<Update, String> {
    // restore_update enforces the signed version even when we reuse a cached package.
    let update = builder
        .pubkey(key)
        .endpoints(vec![MANIFEST.parse().map_err(|_| "更新地址无效。")?])
        .and_then(|builder| builder.build())
        .and_then(|updater| updater.restore_update(manifest))
        .map_err(|_| "更新清单无效或缺少当前平台的安装包。")?
        .ok_or("没有可安装的更新。")?;
    if update.version != version || update.download_url.as_str() != package_url(version, suffix) {
        return Err("安装包地址与正式版本不匹配，已停止更新。".into());
    }
    Ok(update)
}

fn cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map(|dir| dir.join("star-ssh-update.bin"))
        .map_err(|_| "无法访问更新缓存目录。".into())
}

fn read_package(path: &Path) -> Option<Vec<u8>> {
    let file = fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_PACKAGE + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX_PACKAGE).then_some(bytes)
}

fn cache_package(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    fs::create_dir_all(
        path.parent()
            .ok_or_else(|| std::io::Error::other("Missing cache directory"))?,
    )?;
    let mut download = LocalDownload::new(path)?;
    download
        .file
        .as_mut()
        .ok_or_else(|| std::io::Error::other("Missing temporary file"))?
        .write_all(bytes)?;
    download.commit()
}

fn github_client() -> Result<Client, String> {
    Client::builder()
        .user_agent("StarSSH")
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(30))
        .redirect(Policy::custom(|attempt| {
            let url = attempt.url();
            if attempt.previous().len() < 5
                && url.scheme() == "https"
                && url.port().is_none()
                && matches!(
                    url.host_str(),
                    Some(
                        "github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                    )
                )
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|_| "无法初始化更新检查。".into())
}

async fn read_response(
    mut response: Response,
    limit: u64,
    mut progress: impl FnMut(u8),
) -> Result<Vec<u8>, String> {
    if response.status() != StatusCode::OK {
        return Err(format!(
            "GitHub 返回 HTTP {}，请稍后重试。",
            response.status().as_u16()
        ));
    }
    let total = response.content_length().filter(|n| *n > 0);
    if total.is_some_and(|size| size > limit) {
        return Err("更新文件过大，已停止下载。".into());
    }
    let mut bytes = Vec::new();
    let mut last = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "更新下载中断，请重试。")?
    {
        if bytes.len() as u64 + chunk.len() as u64 > limit {
            return Err("更新文件过大，已停止下载。".into());
        }
        bytes.extend_from_slice(&chunk);
        if let Some(size) = total {
            let percent = (bytes.len() as u64 * 100 / size).min(99) as u8;
            if percent > last {
                progress(percent);
                last = percent;
            }
        }
    }
    Ok(bytes)
}

#[tauri::command]
pub(crate) async fn check_app_update(
    app: AppHandle,
    state: State<'_, UpdateState>,
    automatic: bool,
    progress: Channel<DownloadProgress>,
) -> Result<CheckResult, String> {
    let mut pending = state.0.try_lock().map_err(|_| BUSY)?;
    if let Some(update) = pending.as_ref() {
        return Ok(CheckResult::Ready {
            version: update.version.clone(),
        });
    }

    let signing = PUBLIC_KEY
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .zip(package_suffix(tauri::utils::platform::bundle_type()));
    // Development and unpackaged builds must not update an installed copy.
    if automatic && signing.is_none() {
        return Ok(CheckResult::Manual);
    }
    let client = github_client()?;
    let response = client
        .get(MANIFEST)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| "无法连接 GitHub，请检查网络后重试。")?;
    if response.status() == StatusCode::NOT_FOUND {
        return Ok(CheckResult::Unpublished);
    }
    let manifest: serde_json::Value =
        serde_json::from_slice(&read_response(response, 128 * 1024, |_| {}).await?)
            .map_err(|_| "无法读取更新清单，请稍后重试。")?;
    let Some(version) = newer_version(
        &app.package_info().version,
        manifest["version"].as_str().unwrap_or_default(),
    )?
    else {
        if signing.is_some() {
            let _ = fs::remove_file(cache_path(&app)?);
        }
        return Ok(CheckResult::Current);
    };
    let Some((key, suffix)) = signing else {
        return Ok(CheckResult::Available { version });
    };

    let update = parse_update(app.updater_builder(), manifest, key, &version, suffix)?;

    let path = cache_path(&app)?;
    let report = |percent| {
        let _ = progress.send(DownloadProgress {
            version: version.clone(),
            percent,
        });
    };
    // Keep disk I/O and signature verification off the SSH runtime's async workers.
    let cached = tauri::async_runtime::spawn_blocking({
        let path = path.clone();
        let update = update.clone();
        move || read_package(&path).is_some_and(|bytes| update.verify(&bytes).is_ok())
    })
    .await
    .map_err(|_| "无法验证缓存的安装包。")?;
    if !cached {
        report(0);
        let response = client
            .get(update.download_url.clone())
            .timeout(Duration::from_secs(15 * 60))
            .send()
            .await
            .map_err(|_| "无法下载安装包，请检查网络后重试。")?;
        let bytes = read_response(response, MAX_PACKAGE, report).await?;
        report(100);
        tauri::async_runtime::spawn_blocking({
            let update = update.clone();
            move || {
                update
                    .verify(&bytes)
                    .map_err(|_| "安装包签名或版本验证失败，已停止更新。")?;
                cache_package(&path, &bytes).map_err(|_| "无法保存更新，请检查磁盘空间和写入权限。")
            }
        })
        .await
        .map_err(|_| "无法验证下载的安装包。")??;
    }
    *pending = Some(update);
    Ok(CheckResult::Ready { version })
}

#[tauri::command]
pub(crate) async fn install_app_update(
    app: AppHandle,
    state: State<'_, UpdateState>,
    version: String,
) -> Result<(), String> {
    let mut pending = state.0.try_lock().map_err(|_| BUSY)?;
    let update = pending
        .take_if(|update| update.version == version)
        .ok_or("待安装版本已变更，请重新检查更新。")?;
    let path = cache_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_package(&path).ok_or("更新缓存不可用，请重新检查更新。")?;
        // The plugin verifies these exact bytes again, then launches NSIS or dpkg.
        update
            .install(&bytes)
            .map_err(|_| "安装未完成，请检查安装权限或重新检查更新。")
    })
    .await
    .map_err(|_| "无法启动安装程序。")??;
    // NSIS exits and relaunches the app itself. Debian returns here after dpkg.
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_numeric_versions_and_never_offers_a_downgrade() {
        let installed = Version::new(0, 9, 2);
        assert_eq!(
            newer_version(&installed, "0.10.0").unwrap().as_deref(),
            Some("0.10.0")
        );
        for version in ["0.9.2", "0.9.1", "0.8.20"] {
            assert_eq!(newer_version(&installed, version).unwrap(), None);
        }
    }

    #[test]
    fn only_offers_stable_versions_and_packaged_installs() {
        for version in [
            "latest",
            "1.2",
            "1.2.3-rc.1",
            "1.2.3+build",
            "1.2.3/x",
            "v1.2.3",
        ] {
            assert!(newer_version(&Version::new(0, 1, 0), version).is_err());
        }
        assert_eq!(package_suffix(None), None);
        assert_eq!(package_suffix(Some(BundleType::AppImage)), None);
        assert_eq!(
            package_url("1.2.3", "amd64.deb"),
            "https://github.com/qiweiff/star-ssh/releases/download/v1.2.3/star-ssh_1.2.3_amd64.deb"
        );
    }

    #[test]
    fn rejects_unexpected_sources_tampering_and_relabelled_packages() {
        // Tauri CLI test vector for "StarSSH updater test", signed with a discarded key.
        const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDUwOUNDRkIxRjZEQjA4RkIKUldUN0NOdjJzYytjVU4vUjVlMWluZEVSbnJ6bEU1VDVsNXIwenQzZXdXa2E5TURYYUMyY1hkRSsK";
        const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUN0NOdjJzYytjVUdiK2lwVHNoUTlGdWVVbW9mbG9WUHQ4Z3AxM0phb1Zob29yUU1ic0t4ZFhnVjRNKzZBc1NmZnZqbExvVzB5UU8vQ3dSSXhHTHNnazVWQUY4UXZwY2djPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3MDg2MzM1CWZpbGU6Zml4dHVyZQl2ZXJzaW9uOjEuMi4zCnBETUkxcEEvbEljME1CaEV4TjNEMEVMVmpET0JLc2djbWpGemptYi8yS2NvbGp4WVdwU0NJa0FJZTdVS0QzWC9NYm5jSno5MldoYUtWdHJFbE9nS0FRPT0K";
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        context.config_mut().plugins = serde_json::from_value(config["plugins"].clone()).unwrap();
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        let parse = |version: &str, url: &str| {
            parse_update(
                app.updater_builder().target("windows-x86_64"),
                serde_json::json!({
                    "version": version,
                    "platforms": { "windows-x86_64": { "url": url, "signature": SIGNATURE } }
                }),
                KEY,
                version,
                "x64-setup.exe",
            )
        };
        let update = parse("1.2.3", &package_url("1.2.3", "x64-setup.exe")).unwrap();
        update.verify(b"StarSSH updater test").unwrap();
        assert!(update.verify(b"modified").is_err());
        assert!(parse("1.2.3", "https://example.invalid/setup.exe").is_err());
        let relabelled = parse("1.2.4", &package_url("1.2.4", "x64-setup.exe")).unwrap();
        assert!(relabelled.verify(b"StarSSH updater test").is_err());
    }

    #[test]
    fn replaces_only_the_update_cache_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cache/update.bin");
        assert!(read_package(&path).is_none());
        cache_package(&path, b"previous").unwrap();
        cache_package(&path, b"new").unwrap();
        assert_eq!(read_package(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }
}
