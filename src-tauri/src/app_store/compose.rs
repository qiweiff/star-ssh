use super::{
    cache_dir, catalog, connect_cached, invalidate_cached_session_if_closed,
    run_helper_json_streaming, AppHandle, ConnectionConfig, Duration, SshConnectionParams, Value,
    DATA_DIR_UPDATES,
};
use crate::{docker::EngineProgress, helper_transfer::drain_helper_progress};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Template {
    image: String,
    tag: String,
    digest: String,
    port: u16,
    data_path: String,
    environment: BTreeMap<String, String>,
    health_path: String,
}

impl Template {
    pub(super) fn valid(&self, id: &str) -> bool {
        let matches = |s: &str, pattern| Regex::new(pattern).unwrap().is_match(s);
        let path = |p: &str| p.len() <= 150 && matches(p, r"^(/[a-zA-Z0-9_-]+)+$");
        matches(id, r"^compose-[a-z0-9][a-z0-9-]{0,39}$")
            && self.image.len() <= 150
            && matches(
                &self.image,
                r"^(ghcr\.io|docker\.io)/[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9_.-]*$",
            )
            && matches(&self.tag, r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$")
            && self.tag != "latest"
            && matches(&self.digest, r"^sha256:[0-9a-f]{64}$")
            && self.port > 0
            && path(&self.data_path)
            && path(&self.health_path)
            && self.environment.len() <= 32
            && self.environment.iter().all(|(k, v)| {
                matches(k, r"^[A-Z][A-Z0-9_]{0,63}$")
                    && matches(v, r"^[A-Za-z0-9_./:@,+ -]{1,200}$")
            })
            && (id != "compose-star-ssh-sync"
                || (self.image == "ghcr.io/qiweiff/star-ssh-sync"
                    && self.port == 14403
                    && self.data_path == "/app/data"
                    && self.health_path == "/health"
                    && self.environment
                        == BTreeMap::from([
                            ("STAR_SSH_SYNC_ADDR".into(), ":14403".into()),
                            ("STAR_SSH_SYNC_DATA_DIR".into(), "/app/data".into()),
                        ])))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Binding {
    Local {
        port: std::num::NonZeroU16,
    },
    All {
        port: std::num::NonZeroU16,
    },
    Ip {
        ip: std::net::IpAddr,
        port: std::num::NonZeroU16,
    },
    None {},
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Rollback {
    binding: Binding,
    attempt: Binding,
    running: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Request {
    Status,
    Install {
        binding: Binding,
    },
    Rebind {
        instance: String,
        previous: Binding,
        binding: Binding,
    },
    Recover {
        instance: String,
        rollback: Rollback,
    },
    Start {
        instance: String,
        previous: Binding,
    },
    Stop {
        instance: String,
    },
    Restart {
        instance: String,
        previous: Binding,
    },
    Uninstall {
        instance: String,
    },
    Logs {
        instance: String,
    },
}

// Resolve the recipe from verified bytes on disk. No image or YAML from the webview.
#[tauri::command]
pub(crate) async fn app_store_compose(
    app: AppHandle,
    connection: ConnectionConfig,
    id: String,
    revision: u64,
    request: Request,
    progress: tauri::ipc::Channel<EngineProgress>,
) -> Result<Value, String> {
    let catalog = catalog::local(&cache_dir(&app)?)?;
    let template = catalog.template(&id, revision)?;
    let input = serde_json::json!({"id":id, "template":template, "request":request}).to_string();
    let read = matches!(request, Request::Status | Request::Logs { .. });
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let _guard = if read {
        None
    } else {
        Some(DATA_DIR_UPDATES.lock().await)
    };
    let mut pending = Vec::new();
    let result = run_helper_json_streaming(
        &session,
        "app-store compose",
        Some(&input),
        Duration::from_secs(if read { 45 } else { 660 }),
        || false,
        |chunk| {
            if !read {
                pending.extend_from_slice(chunk);
                for event in drain_helper_progress::<EngineProgress>(&mut pending) {
                    let _ = progress.send(event);
                }
                if pending.len() > 8192 {
                    pending.clear();
                }
            }
        },
    )
    .await;
    invalidate_cached_session_if_closed(&params, &session).await;
    result
}
