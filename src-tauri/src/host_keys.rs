use crate::keyboard_interactive::{self, KeyboardInteractiveContext, KeyboardInteractiveRequest};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs, path::Path, sync::OnceLock};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostKeyPrompt {
    pub(crate) port: u16,
    pub(crate) fingerprint: String,
    pub(crate) previous_fingerprint: Option<String>,
}

// All desktop and worker checks go through the desktop bridge, so there is one
// writer and concurrent connections cannot silently replace a pending decision.
static TRUST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(crate) async fn verify(
    host: &str,
    port: u16,
    username: &str,
    fingerprint: String,
    context: &KeyboardInteractiveContext,
) -> Result<(), String> {
    // Workers can verify a previously trusted host without a running desktop.
    // Only a new/changed key needs the user's decision through the UI bridge.
    if is_trusted(&context.data_dir, host, port, &fingerprint)? {
        return Ok(());
    }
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
        }),
    };
    keyboard_interactive::request_via_bridge(&context.data_dir, request)
        .await
        .map(|_| ())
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
    let key = request.host_key.as_ref().ok_or("Missing host key")?;
    if is_trusted(data_dir, &request.host, key.port, &key.fingerprint)? {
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
    let path = data_dir.join("_known_hosts.json");
    let mut trusted = read_trusted(&path)?;
    let key = request.host_key.as_mut().ok_or("Missing host key")?;
    let identity = format!("[{}]:{}", request.host.to_lowercase(), key.port);
    if trusted.get(&identity) == Some(&key.fingerprint) {
        return Ok(Vec::new());
    }
    key.previous_fingerprint = trusted.get(&identity).cloned();
    let fingerprint = key.fingerprint.clone();
    // A changed fingerprint must always receive an explicit user decision.
    confirm(request).await?;
    trusted.insert(identity, fingerprint);
    let content = serde_json::to_vec_pretty(&trusted).map_err(|e| e.to_string())?;
    let temp = data_dir.join(format!("_known_hosts.{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, content).map_err(|e| format!("Could not save trusted host key: {e}"))?;
    if let Err(error) = fs::rename(&temp, &path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("Could not save trusted host key: {error}"));
    }
    Ok(Vec::new())
}

fn read_trusted(path: &Path) -> Result<HashMap<String, String>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("Could not read trusted host keys: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(e) => Err(format!("Could not read trusted host keys: {e}")),
    }
}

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
            }),
        }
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
        fs::remove_file(dir.join("_known_hosts.json")).unwrap();
        fs::remove_dir(dir).unwrap();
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
        fs::remove_file(dir.join("_known_hosts.json")).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
