use reqwest::{Client, StatusCode};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const LATEST_RELEASE: &str = "https://api.github.com/repos/qiweiff/star-ssh/releases/latest";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum Update {
    Unpublished,
    Current,
    Available { version: String },
}

fn compare_release(current: &Version, tag: &str) -> Result<Update, String> {
    let latest = tag
        .strip_prefix('v')
        .and_then(|value| Version::parse(value).ok())
        .filter(|v| v.pre.is_empty() && v.build.is_empty())
        .ok_or("无法识别 GitHub 上的正式版本号，请查看更新日志。")?;
    if latest > *current {
        Ok(Update::Available {
            version: latest.to_string(),
        })
    } else {
        Ok(Update::Current)
    }
}

#[tauri::command]
pub(crate) async fn check_app_update(app: tauri::AppHandle) -> Result<Update, String> {
    let response = Client::builder()
        .user_agent("StarSSH")
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法初始化更新检查。")?
        .get(LATEST_RELEASE)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "无法连接 GitHub，请检查网络后重试。")?;

    match response.status() {
        StatusCode::NOT_FOUND => return Ok(Update::Unpublished),
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
            return Err("GitHub 暂时限制了访问，请稍后重试。".into());
        }
        StatusCode::OK => {}
        status => {
            return Err(format!(
                "GitHub 返回 HTTP {}，请稍后重试。",
                status.as_u16()
            ))
        }
    }
    let release: Release = response
        .json()
        .await
        .map_err(|_| "无法读取 GitHub 发布信息，请稍后重试。")?;
    compare_release(&app.package_info().version, &release.tag_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_numeric_versions_and_never_offers_a_downgrade() {
        let installed = Version::new(0, 9, 2);
        let result = compare_release(&installed, "v0.10.0").unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            serde_json::json!({"status":"available", "version":"0.10.0"})
        );
        for tag in ["v0.9.2", "v0.9.1", "v0.8.20"] {
            assert_eq!(compare_release(&installed, tag).unwrap(), Update::Current);
        }
    }

    #[test]
    fn only_offers_stable_tags_from_the_release_workflow() {
        let installed = Version::new(0, 1, 0);
        for tag in ["latest", "v1.2", "v1.2.3-rc.1", "v1.2.3+build", "v1.2.3/x"] {
            assert!(compare_release(&installed, tag).is_err());
        }
    }
}
