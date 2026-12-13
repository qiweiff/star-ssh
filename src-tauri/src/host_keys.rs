use crate::keyboard_interactive::{self, KeyboardInteractiveContext, KeyboardInteractiveRequest};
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
        keyboard_interactive::request_via_bridge(&context.data_dir, request.clone()).await?;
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
) -> Result<Vec<String>, String> {
    verify_in_store(data_dir, request, keyboard_interactive::enqueue_request).await
}

async fn verify_in_store<F, Fut>(
    data_dir: &Path,
    request: KeyboardInteractiveRequest,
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
    confirm_with(data_dir, request, confirm).await
}

async fn confirm_with<F, Fut>(
    data_dir: &Path,
    mut request: KeyboardInteractiveRequest,
    confirm: F,
) -> Result<Vec<String>, String>
where
    F: FnOnce(KeyboardInteractiveRequest) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<String>, String>>,
{
    let seen = snapshot(data_dir, &request)?;
    if seen.matches(&request) {
        return Ok(Vec::new());
    }
    let key = request.host_key.as_mut().ok_or("Missing host key")?;
    key.previous_fingerprint = seen.local.clone();
    key.expected_fingerprint = seen.expected.clone();
    key.unverified = seen.unverified;
    confirm(request.clone()).await?;

    // Do not hold file locks while the user is reading the prompt.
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
    let mut trusted = known_hosts(&seen.dir)?;
    trusted.insert(identity(&request.host, key.port), key.fingerprint.clone());
    if let Some(id) = &seen.saved_id {
        validate_fingerprint(&key.fingerprint)?;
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
    write_trusted(&seen.dir, &trusted)?;
    Ok(Vec::new())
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
    fn matches(&self, request: &KeyboardInteractiveRequest) -> bool {
        let current = &request.host_key.as_ref().unwrap().fingerprint;
        !self.unverified
            && self.local.as_ref() == Some(current)
            && self.expected.as_ref().is_none_or(|pin| pin == current)
    }
}

fn snapshot(root: &Path, request: &KeyboardInteractiveRequest) -> Result<Snapshot, String> {
    let key = request.host_key.as_ref().ok_or("Missing host key")?;
    locked_snapshot(root, key.connection_id.as_deref(), &request.host, key.port)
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
    let seen = locked_snapshot(root, connection_id, host, port)?;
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
) -> Result<Snapshot, String> {
    let dir = configuration_dir(root)?;
    let _files = crate::config_sync::lock_profile_writes(&dir)?;
    let state = read_snapshot(root, connection_id, host, port)?;
    if state.dir != dir {
        return Err("同步账号已切换，请重试".into());
    }
    Ok(state)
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
    #[test]
    fn synced_or_imported_pin_never_replaces_local_trust_without_confirmation() {
        let dir = std::env::temp_dir().join(format!("starssh-pins-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let pin = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let other = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA";
        let path = dir.join("conn-test.json");
        let mut doc = json!({
            "id":"conn-test","name":"Test","host":"server","port":22,"username":"test",
            "group":"","authType":"password","password":"","privateKey":"",
            "autoLoadFileManager":false,"installStarSshHelper":false,"enableX11Forwarding":false,
            "x11Display":"","order":1,"notes":"","createdAt":1,"updatedAt":1,
            "hostKeyFingerprint":pin, "hostKeyUnverified":true, "extra":true
        });
        let save =
            |doc: &Value| connection_file::write(&path, &serde_json::to_vec(doc).unwrap()).unwrap();
        save(&doc);
        let mut req = request(pin);
        req.host_key.as_mut().unwrap().connection_id = Some("conn-test".into());
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            assert!(!snapshot(&dir, &req).unwrap().matches(&req));
            confirm_with(&dir, req.clone(), |r| async move {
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
            assert!(confirm_with(&dir, req.clone(), |r| async move {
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
            assert!(confirm_with(&dir, req.clone(), |_| async {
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
        let dir = std::env::temp_dir().join(format!("starssh-trust-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            confirm_with(&dir, request("old"), |req| async move {
                assert!(req.host_key.unwrap().previous_fingerprint.is_none());
                Ok(vec![])
            })
            .await
            .unwrap();
            confirm_with(&dir, request("old"), |_| async {
                panic!("known key must not prompt")
            })
            .await
            .unwrap();
            assert!(confirm_with(&dir, request("new"), |req| async move {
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
            confirm_with(&dir, request("new"), |req| async move {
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
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("_known_hosts.json"), r#"{"[server]:22":"known"}"#).unwrap();
        assert!(is_trusted(&dir, "SERVER", 22, "known").unwrap());
        assert!(!is_trusted(&dir, "server", 2222, "known").unwrap());
        assert!(!is_trusted(&dir, "server", 22, "changed").unwrap());
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let _pending_decision = TRUST_LOCK.get_or_init(|| Mutex::new(())).lock().await;
            tokio::time::timeout(
                std::time::Duration::from_millis(100),
                verify_in_store(&dir, request("known"), |_| async {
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
