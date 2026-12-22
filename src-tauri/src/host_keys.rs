use crate::keyboard_interactive::{self, KeyboardInteractiveContext, KeyboardInteractiveRequest};
use crate::preferences::{AppPreferences, PreferencesState};
use crate::{
    config_sync::configuration_dir, connection_file, saved_connections::read_connection_file,
};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, fs, path::Path, sync::OnceLock};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostKeyPrompt {
    pub(crate) port: u16,
    pub(crate) fingerprint: String,
    pub(crate) previous_fingerprint: Option<String>,
    #[serde(default)]
    pub(crate) connection_id: Option<String>,
    #[serde(default)]
    pub(crate) expected_fingerprint: Option<String>,
    #[serde(default)]
    pub(crate) unverified: bool,
}

pub(crate) const KNOWN_HOSTS: &str = "_known_hosts.json";

pub(crate) fn identity(host: &str, port: u16) -> String {
    format!("[{}]:{port}", host.to_lowercase())
}

pub(crate) fn validate_fingerprint(pin: &str) -> Result<(), String> {
    if pin.strip_prefix("SHA256:").is_some_and(|s| {
        s.len() == 43
            && STANDARD_NO_PAD
                .decode(s)
                .is_ok_and(|bytes| bytes.len() == 32)
    }) {
        Ok(())
    } else {
        Err("SSH 服务器指纹无效，应为 SHA256 格式".into())
    }
}

pub(crate) fn known_hosts(dir: &Path) -> Result<HashMap<String, String>, String> {
    read_trusted(&dir.join(KNOWN_HOSTS))
}

pub(crate) fn write_trusted(dir: &Path, trusted: &HashMap<String, String>) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(trusted).map_err(|e| e.to_string())?;
    crate::local_ipc::write_private_file(&dir.join(KNOWN_HOSTS), &content)
        .map_err(|e| format!("无法保存 SSH 主机指纹：{e}"))
}

// All desktop and worker checks go through the desktop bridge, so there is one
// writer and concurrent connections cannot silently replace a pending decision.
static TRUST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(crate) async fn verify(
    connection_id: Option<&str>,
    host: &str,
    port: u16,
    username: &str,
    fingerprint: String,
    context: &KeyboardInteractiveContext,
) -> Result<TrustedHost, String> {
    let request = KeyboardInteractiveRequest {
        request_id: uuid::Uuid::new_v4().to_string(),
        attempt_id: context.attempt_id.clone(),
        host: host.to_string(),
        port: Some(port),
        username: username.to_string(),
        name: "SSH 主机身份确认".to_string(),
        instructions: String::new(),
        prompts: Vec::new(),
        source: if context.from_ai { "mcp" } else { "app" }.to_string(),
        command: keyboard_interactive::summarize_prompt_command(context.command.as_deref()),
        host_key: Some(HostKeyPrompt {
            port,
            fingerprint,
            previous_fingerprint: None,
            connection_id: connection_id.map(str::to_owned),
            expected_fingerprint: None,
            unverified: false,
        }),
    };
    // Already trusted hosts can still be used by workers without a running UI.
    let seen = snapshot(&context.data_dir, &request)?;
    if !seen.matches(&request) {
        keyboard_interactive::request_via_bridge(context, request.clone()).await?;
        let checked = snapshot(&context.data_dir, &request)?;
        if seen.dir != checked.dir || !checked.matches(&request) {
            return Err("服务器身份或账号已变化，请重新连接".into());
        }
    }
    Ok(TrustedHost {
        profile: seen.dir,
        fingerprint: request.host_key.unwrap().fingerprint,
    })
}

pub(crate) async fn confirm_in_app(
    data_dir: &Path,
    request: KeyboardInteractiveRequest,
    preferences: &PreferencesState,
) -> Result<Vec<String>, String> {
    verify_in_store(
        data_dir,
        request,
        preferences,
        keyboard_interactive::enqueue_request,
    )
    .await
}

async fn verify_in_store<F, Fut>(
    data_dir: &Path,
    request: KeyboardInteractiveRequest,
    preferences: &PreferencesState,
    confirm: F,
) -> Result<Vec<String>, String>
where
    F: FnOnce(KeyboardInteractiveRequest) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<String>, String>>,
{
    // A confirmation for another server must not hold up already trusted hosts.
    if snapshot(data_dir, &request)?.matches(&request) {
        return Ok(Vec::new());
    }
    let _guard = TRUST_LOCK.get_or_init(|| Mutex::new(())).lock().await;
    confirm_with(data_dir, request, preferences.get(), confirm).await
}

async fn confirm_with<F, Fut>(
    data_dir: &Path,
    mut request: KeyboardInteractiveRequest,
    preferences: AppPreferences,
    confirm: F,
) -> Result<Vec<String>, String>
where
    F: FnOnce(KeyboardInteractiveRequest) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<String>, String>>,
{
    // Check the synced record and persist automatic trust in the same critical
    // section. Never hold a file lock while waiting for a human decision.
    let seen = {
        let _ids = crate::ai_ssh::lock_connection_id_updates()?;
        let key = request.host_key.as_ref().ok_or("Missing host key")?;
        let (seen, _files) = locked_snapshot(
            data_dir,
            key.connection_id.as_deref(),
            &request.host,
            key.port,
        )?;
        if seen.matches(&request) {
            return Ok(Vec::new());
        }
        if seen.can_auto_confirm(&request, preferences) {
            remember(&seen, &request)?;
            return Ok(Vec::new());
        }
        seen
    };
    let key = request.host_key.as_mut().ok_or("Missing host key")?;
    key.previous_fingerprint = seen.local.clone();
    key.expected_fingerprint = seen.expected.clone();
    key.unverified = seen.unverified;
    confirm(request.clone()).await?;

    let _ids = crate::ai_ssh::lock_connection_id_updates()?;
    let _files = crate::config_sync::lock_profile_writes(&seen.dir)?;
    let key = request.host_key.as_ref().unwrap();
    if seen
        != read_snapshot(
            data_dir,
            key.connection_id.as_deref(),
            &request.host,
            key.port,
        )?
    {
        return Err("账号、服务器或指纹已更新，请重新连接并核对".into());
    }
    remember(&seen, &request)?;
    Ok(Vec::new())
}

fn remember(seen: &Snapshot, request: &KeyboardInteractiveRequest) -> Result<(), String> {
    let key = request.host_key.as_ref().ok_or("Missing host key")?;
    let mut trusted = known_hosts(&seen.dir)?;
    trusted.insert(identity(&request.host, key.port), key.fingerprint.clone());
    if let Some(id) = &seen.saved_id {
        validate_fingerprint(&key.fingerprint)?;
        if !seen.unverified && seen.expected.as_ref() == Some(&key.fingerprint) {
            return write_trusted(&seen.dir, &trusted);
        }
        let path = seen.dir.join(format!("{id}.json"));
        let mut doc: Value =
            serde_json::from_slice(&connection_file::read(&path)?).map_err(|e| e.to_string())?;
        doc["hostKeyFingerprint"] = json!(key.fingerprint);
        doc.as_object_mut().unwrap().remove("hostKeyUnverified");
        connection_file::write(
            &path,
            &serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?,
        )?;
    }
    write_trusted(&seen.dir, &trusted)
}

#[derive(PartialEq)]
struct Snapshot {
    dir: std::path::PathBuf,
    saved_id: Option<String>,
    local: Option<String>,
    expected: Option<String>,
    unverified: bool,
}

impl Snapshot {
    fn can_auto_confirm(
        &self,
        request: &KeyboardInteractiveRequest,
        prefs: AppPreferences,
    ) -> bool {
        let key = request.host_key.as_ref().unwrap();
        if self.local.is_some()
            || self.unverified
            || self
                .expected
                .as_ref()
                .is_some_and(|pin| pin != &key.fingerprint)
            || validate_fingerprint(&key.fingerprint).is_err()
        {
            return false;
        }
        let synced_pin = prefs
            .auto_confirm_synced_host_keys
            .then_some(key.fingerprint.as_str());
        let allow_first_use = request.source == "mcp"
            && prefs.auto_confirm_new_ai_host_keys
            && self.saved_id.is_some()
            && self.expected.is_none();
        // Unreadable sync state must never turn a failed comparison into first use.
        (synced_pin.is_some() || allow_first_use)
            && crate::config_sync::can_confirm_host_key(
                &self.dir,
                &request.host,
                key.port,
                synced_pin,
                allow_first_use,
            )
            .unwrap_or(false)
    }

    fn matches(&self, request: &KeyboardInteractiveRequest) -> bool {
        let current = &request.host_key.as_ref().unwrap().fingerprint;
        !self.unverified
            && self.local.as_ref() == Some(current)
            && self.expected.as_ref().is_none_or(|pin| pin == current)
    }
}

fn snapshot(root: &Path, request: &KeyboardInteractiveRequest) -> Result<Snapshot, String> {
    let key = request.host_key.as_ref().ok_or("Missing host key")?;
    Ok(locked_snapshot(root, key.connection_id.as_deref(), &request.host, key.port)?.0)
}

#[derive(PartialEq, Eq, Clone, Serialize, Deserialize)]
pub(crate) struct TrustedHost {
    profile: std::path::PathBuf,
    fingerprint: String,
}

// Cached transports are usable only while both the local decision and
// the saved expectation still identify the host that authenticated them.
pub(crate) fn trusted_host(
    root: &Path,
    connection_id: Option<&str>,
    host: &str,
    port: u16,
) -> Result<Option<TrustedHost>, String> {
    let (seen, _) = locked_snapshot(root, connection_id, host, port)?;
    if seen.unverified || (seen.expected.is_some() && seen.local != seen.expected) {
        return Ok(None);
    }
    Ok(seen.local.map(|fingerprint| TrustedHost {
        profile: seen.dir,
        fingerprint,
    }))
}

fn locked_snapshot(
    root: &Path,
    connection_id: Option<&str>,
    host: &str,
    port: u16,
) -> Result<(Snapshot, fs::File), String> {
    let dir = configuration_dir(root)?;
    let files = crate::config_sync::lock_profile_writes(&dir)?;
    let state = read_snapshot(root, connection_id, host, port)?;
    if state.dir != dir {
        return Err("同步账号已切换，请重试".into());
    }
    Ok((state, files))
}

fn read_snapshot(
    root: &Path,
    connection_id: Option<&str>,
    host: &str,
    port: u16,
) -> Result<Snapshot, String> {
    let dir = configuration_dir(root)?;
    let local = known_hosts(&dir)?.get(&identity(host, port)).cloned();
    let saved = match connection_id {
        Some(id) => {
            if id.is_empty() || crate::paths::sanitize_file_segment(id) != id {
                return Err("保存的连接 ID 无效".into());
            }
            Some(
                read_connection_file(&dir, id)?
                    .filter(|c| c.id == id && c.host.eq_ignore_ascii_case(host) && c.port == port)
                    .ok_or("连接已删除、地址已更改或账号已切换，请重新打开连接")?,
            )
        }
        None => None,
    };
    Ok(Snapshot {
        dir,
        saved_id: saved.as_ref().map(|c| c.id.clone()),
        local,
        unverified: saved.as_ref().is_some_and(|c| c.host_key_unverified),
        expected: saved.and_then(|c| c.host_key_fingerprint),
    })
}

fn read_trusted(path: &Path) -> Result<HashMap<String, String>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("Could not read trusted host keys: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(e) => Err(format!("Could not read trusted host keys: {e}")),
    }
}

#[cfg(test)]
fn is_trusted(data_dir: &Path, host: &str, port: u16, fingerprint: &str) -> Result<bool, String> {
    let identity = format!("[{}]:{}", host.to_lowercase(), port);
    Ok(read_trusted(&data_dir.join("_known_hosts.json"))?
        .get(&identity)
        .map(String::as_str)
        == Some(fingerprint))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_store_is_empty_but_corrupt_store_is_not_trusted() {
        let path = std::env::temp_dir().join(format!("starssh-host-key-{}", uuid::Uuid::new_v4()));
        assert!(read_trusted(&path).unwrap().is_empty());
        fs::write(&path, "not json").unwrap();
        assert!(read_trusted(&path).is_err());
        fs::remove_file(path).unwrap();
    }
    fn request(fingerprint: &str) -> KeyboardInteractiveRequest {
        KeyboardInteractiveRequest {
            request_id: "test".into(),
            attempt_id: None,
            host: "server".into(),
            port: Some(22),
            username: "test".into(),
            name: String::new(),
            instructions: String::new(),
            prompts: vec![],
            source: "app".into(),
            command: None,
            host_key: Some(HostKeyPrompt {
                port: 22,
                fingerprint: fingerprint.into(),
                previous_fingerprint: None,
                connection_id: None,
                expected_fingerprint: None,
                unverified: false,
            }),
        }
    }

    const PIN: &str = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const OTHER: &str = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA";

    fn connection() -> Value {
        json!({
            "id":"conn-test","name":"Test","host":"server","port":22,"username":"test",
            "group":"","authType":"password","password":"","privateKey":"",
            "autoLoadFileManager":false,"installStarSshHelper":false,"enableX11Forwarding":false,
            "x11Display":"","order":1,"notes":"","createdAt":1,"updatedAt":1,"extra":true
        })
    }

    fn saved_request(source: &str, fingerprint: &str) -> KeyboardInteractiveRequest {
        let mut req = request(fingerprint);
        req.source = source.into();
        req.host_key.as_mut().unwrap().connection_id = Some("conn-test".into());
        req
    }

    fn write_doc(dir: &Path, name: &str, doc: &Value) {
        connection_file::write(&dir.join(name), &serde_json::to_vec(doc).unwrap()).unwrap();
    }

    async fn requires_prompt(dir: &Path, req: KeyboardInteractiveRequest, prefs: AppPreferences) {
        let result = confirm_with(dir, req, prefs, |_| async { Err("prompt".into()) }).await;
        assert_eq!(result.unwrap_err(), "prompt");
    }

    #[tokio::test]
    async fn only_matching_synced_pins_are_automatically_trusted_by_default() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let mut doc = connection();
        doc["hostKeyFingerprint"] = json!(PIN);
        write_doc(dir, "conn-test.json", &doc);
        let prefs = AppPreferences::default();
        let app = saved_request("app", PIN);
        let ai = saved_request("mcp", PIN);
        requires_prompt(dir, app.clone(), prefs).await;
        let mut sync = json!({"revision":1, "last_sync":1, "base":{"connection:conn-test":doc},
            "conflicts":{"1":{"item":"connection:conn-test","value":null}}});
        write_doc(dir, "_sync_v2_state", &sync);
        requires_prompt(dir, ai.clone(), prefs).await;
        sync["conflicts"] = json!({});
        write_doc(dir, "_sync_v2_state", &sync);
        let ai_only = AppPreferences {
            auto_confirm_synced_host_keys: false,
            auto_confirm_new_ai_host_keys: true,
            ..prefs
        };
        requires_prompt(dir, ai.clone(), ai_only).await;
        requires_prompt(dir, app.clone(), ai_only).await;
        requires_prompt(
            dir,
            saved_request("mcp", OTHER),
            AppPreferences {
                auto_confirm_new_ai_host_keys: true,
                ..prefs
            },
        )
        .await;
        assert!(known_hosts(dir).unwrap().is_empty());
        for req in [app, ai] {
            write_trusted(dir, &HashMap::new()).unwrap();
            confirm_with(dir, req.clone(), prefs, |_| async {
                panic!("matching sync pin")
            })
            .await
            .unwrap();
            assert!(snapshot(dir, &req).unwrap().matches(&req));
        }
        write_trusted(dir, &HashMap::from([("[server]:22".into(), OTHER.into())])).unwrap();
        requires_prompt(dir, saved_request("mcp", PIN), prefs).await;
        assert_eq!(known_hosts(dir).unwrap()["[server]:22"], OTHER);
    }

    #[tokio::test]
    async fn matching_sync_record_covers_the_same_host_and_port_but_not_unverified_imports() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write_doc(dir, "conn-test.json", &connection());
        let mut alias = connection();
        alias["id"] = json!("alias");
        alias["host"] = json!("SERVER");
        alias["hostKeyFingerprint"] = json!(PIN);
        let sync =
            json!({"revision":1,"last_sync":1,"base":{"connection:alias":alias},"conflicts":{}});
        write_doc(dir, "_sync_v2_state", &sync);
        let prefs = AppPreferences {
            auto_confirm_new_ai_host_keys: true,
            ..AppPreferences::default()
        };
        let ai = saved_request("mcp", PIN);
        // A deleted connection cannot grant trust or count as first use.
        requires_prompt(dir, ai.clone(), prefs).await;
        alias["hostKeyUnverified"] = json!(true);
        write_doc(dir, "alias.json", &alias);
        requires_prompt(dir, ai.clone(), prefs).await;
        alias.as_object_mut().unwrap().remove("hostKeyUnverified");
        write_doc(dir, "alias.json", &alias);
        requires_prompt(
            dir,
            ai.clone(),
            AppPreferences {
                auto_confirm_synced_host_keys: false,
                ..prefs
            },
        )
        .await;
        confirm_with(dir, ai.clone(), AppPreferences::default(), |_| async {
            panic!("same endpoint")
        })
        .await
        .unwrap();
        assert!(snapshot(dir, &ai).unwrap().matches(&ai));
    }

    #[tokio::test]
    async fn ai_first_use_is_opt_in_and_saves_the_pin_for_later_connections() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        write_doc(dir, "conn-test.json", &connection());
        let ai = saved_request("mcp", PIN);
        requires_prompt(dir, ai.clone(), AppPreferences::default()).await;
        let prefs = AppPreferences {
            auto_confirm_new_ai_host_keys: true,
            ..AppPreferences::default()
        };
        requires_prompt(dir, saved_request("app", PIN), prefs).await;
        let mut alias = connection();
        alias["id"] = json!("alias");
        alias["host"] = json!("SERVER");
        alias["hostKeyFingerprint"] = json!(OTHER);
        write_doc(dir, "alias.json", &alias);
        requires_prompt(dir, ai.clone(), prefs).await;
        alias["port"] = json!(2222);
        write_doc(dir, "alias.json", &alias);
        confirm_with(dir, ai, prefs, |_| async { panic!("AI first use") })
            .await
            .unwrap();
        let saved = snapshot(dir, &saved_request("app", PIN)).unwrap();
        assert_eq!(saved.expected.as_deref(), Some(PIN));
        assert_eq!(saved.local.as_deref(), Some(PIN));
        requires_prompt(dir, saved_request("mcp", OTHER), prefs).await;
        assert_eq!(known_hosts(dir).unwrap()["[server]:22"], PIN);
    }

    #[test]
    fn synced_or_imported_pin_never_replaces_local_trust_without_confirmation() {
        let dir = std::env::temp_dir().join(format!("starssh-pins-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let (pin, other) = (PIN, OTHER);
        let path = dir.join("conn-test.json");
        let prefs = AppPreferences::default();
        let mut doc = connection();
        doc["hostKeyFingerprint"] = json!(pin);
        doc["hostKeyUnverified"] = json!(true);
        let save =
            |doc: &Value| connection_file::write(&path, &serde_json::to_vec(doc).unwrap()).unwrap();
        save(&doc);
        let mut req = saved_request("app", pin);
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            assert!(!snapshot(&dir, &req).unwrap().matches(&req));
            confirm_with(&dir, req.clone(), prefs, |r| async move {
                let key = r.host_key.unwrap();
                assert_eq!(key.expected_fingerprint.as_deref(), Some(pin));
                assert!(key.unverified);
                Ok(vec![])
            })
            .await
            .unwrap();
            assert!(snapshot(&dir, &req).unwrap().matches(&req));
            doc = serde_json::from_slice(&connection_file::read(&path).unwrap()).unwrap();
            assert_eq!(doc["extra"], true);
            assert!(doc.get("hostKeyUnverified").is_none());
            doc["hostKeyFingerprint"] = json!(other);
            save(&doc);
            assert!(confirm_with(&dir, req.clone(), prefs, |r| async move {
                let key = r.host_key.unwrap();
                assert_eq!(key.expected_fingerprint.as_deref(), Some(other));
                assert_eq!(key.previous_fingerprint.as_deref(), Some(pin));
                Err("cancelled".into())
            })
            .await
            .is_err());
            assert_eq!(known_hosts(&dir).unwrap()["[server]:22"], pin);
            req.host_key.as_mut().unwrap().fingerprint = other.into();
            assert!(!snapshot(&dir, &req).unwrap().matches(&req));
            assert!(confirm_with(&dir, req.clone(), prefs, |_| async {
                doc["port"] = json!(2222);
                save(&doc);
                Ok(vec![])
            })
            .await
            .is_err());
            assert_eq!(known_hosts(&dir).unwrap()["[server]:22"], pin);
        });
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn changed_key_requires_confirmation_and_rejection_preserves_trust() {
        let prefs = AppPreferences::default();
        let dir = std::env::temp_dir().join(format!("starssh-trust-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            confirm_with(&dir, request("old"), prefs, |req| async move {
                assert!(req.host_key.unwrap().previous_fingerprint.is_none());
                Ok(vec![])
            })
            .await
            .unwrap();
            confirm_with(&dir, request("old"), prefs, |_| async {
                panic!("known key must not prompt")
            })
            .await
            .unwrap();
            assert!(confirm_with(&dir, request("new"), prefs, |req| async move {
                assert_eq!(
                    req.host_key.unwrap().previous_fingerprint.as_deref(),
                    Some("old")
                );
                Err("cancelled".into())
            })
            .await
            .is_err());
            assert_eq!(
                read_trusted(&dir.join("_known_hosts.json"))
                    .unwrap()
                    .get("[server]:22")
                    .unwrap(),
                "old"
            );
            confirm_with(&dir, request("new"), prefs, |req| async move {
                assert_eq!(
                    req.host_key.unwrap().previous_fingerprint.as_deref(),
                    Some("old")
                );
                Ok(vec![])
            })
            .await
            .unwrap();
            assert_eq!(
                read_trusted(&dir.join("_known_hosts.json"))
                    .unwrap()
                    .get("[server]:22")
                    .unwrap(),
                "new"
            );
        });
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn trusted_host_does_not_wait_for_an_unrelated_confirmation() {
        let dir = std::env::temp_dir().join(format!("starssh-trusted-{}", uuid::Uuid::new_v4()));
        let prefs = PreferencesState::new(dir.join("_preferences.json"));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("_known_hosts.json"), r#"{"[server]:22":"known"}"#).unwrap();
        assert!(is_trusted(&dir, "SERVER", 22, "known").unwrap());
        assert!(!is_trusted(&dir, "server", 2222, "known").unwrap());
        assert!(!is_trusted(&dir, "server", 22, "changed").unwrap());
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let _pending_decision = TRUST_LOCK.get_or_init(|| Mutex::new(())).lock().await;
            tokio::time::timeout(
                std::time::Duration::from_millis(100),
                verify_in_store(&dir, request("known"), &prefs, |_| async {
                    panic!("a known host must not request a UI decision")
                }),
            )
            .await
            .unwrap()
            .unwrap();
        });
        fs::remove_dir_all(dir).unwrap();
    }
}
