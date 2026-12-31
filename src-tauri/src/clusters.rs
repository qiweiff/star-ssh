use crate::{
    config_sync::ensure_configuration_dir,
    connection_file,
    helper_transfer::run_helper_json_streaming,
    models::ConnectionConfig,
    pure_ssh::{connect_cached, invalidate_cached_session_if_closed, SshConnectionParams},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{
    rand::SystemRandom,
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use tauri::AppHandle;

// Deliberately outside synced items and the export format. Enrol each
// profile on each device separately. Only the public key crosses IPC.
const IDENTITY: &str = "_cluster_identity";
fn identity(dir: &Path) -> Result<Ed25519KeyPair, String> {
    let _guard = connection_file::lock_writes(dir)?;
    let path = dir.join(IDENTITY);
    let bytes = if path.try_exists().map_err(|e| e.to_string())? {
        connection_file::read(&path)?
    } else {
        let secret =
            Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).map_err(|_| "无法创建集群身份")?;
        connection_file::write(&path, secret.as_ref())?;
        secret.as_ref().to_vec()
    };
    Ed25519KeyPair::from_pkcs8(&bytes).map_err(|_| "本机集群身份损坏，未自动替换".into())
}

fn envelope(key: &Ed25519KeyPair, request: &Value) -> Result<String, String> {
    let body = serde_json::to_vec(&json!({
        "time": time::OffsetDateTime::now_utc().unix_timestamp(),
        "request": request,
    }))
    .map_err(|e| e.to_string())?;
    if body.len() > 40 * 1024 {
        return Err("集群请求过大".into());
    }
    let signature = key.sign(&[b"StarSSH cluster v1\n".as_slice(), &body].concat());
    Ok(json!({
        "actor": STANDARD.encode(key.public_key().as_ref()),
        "body": STANDARD.encode(body),
        "signature": STANDARD.encode(signature.as_ref()),
    })
    .to_string())
}

#[tauri::command]
pub(crate) async fn cluster_action(
    app: AppHandle,
    connection: ConnectionConfig,
    mut request: Value,
    actor: Option<String>,
) -> Result<Value, String> {
    let dir = ensure_configuration_dir(&app)?;
    let key = tauri::async_runtime::spawn_blocking(move || identity(&dir))
        .await
        .map_err(|e| e.to_string())??;
    let public_key = STANDARD.encode(key.public_key().as_ref());
    let list = request["action"] == "list";
    if !list && actor.as_deref() != Some(&public_key) {
        return Err("当前 StarSSH 身份已切换，请刷新集群页面".into());
    }
    if request["action"] == "create" {
        request["id"] = Value::String(uuid::Uuid::new_v4().simple().to_string());
    }
    let payload = envelope(&key, &request)?;
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let result = run_helper_json_streaming(
        &session,
        "cluster",
        Some(&payload),
        Duration::from_secs(if list { 30 } else { 900 }),
        || false,
        |_| {},
    )
    .await;
    invalidate_cached_session_if_closed(&params, &session).await;
    let result = result?;
    if list {
        Ok(json!({"actor":public_key,"items":result["items"],"unreadable":result["unreadable"]}))
    } else {
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{UnparsedPublicKey, ED25519};
    #[test]
    fn signed_cluster_action_binds_exact_bytes_and_purpose() {
        let key = Ed25519KeyPair::from_seed_unchecked(&[13; 32]).unwrap();
        let value: Value = serde_json::from_str(
            &envelope(&key, &json!({"name":"生产集群","revision":7})).unwrap(),
        )
        .unwrap();
        let decode = |k: &str| STANDARD.decode(value[k].as_str().unwrap()).unwrap();
        let pk = UnparsedPublicKey::new(&ED25519, decode("actor"));
        let body = decode("body");
        let signature = decode("signature");
        assert!(pk.verify(&body, &signature).is_err());
        let mut msg = [b"StarSSH cluster v1\n".as_slice(), &body].concat();
        pk.verify(&msg, &signature).unwrap();
        msg.push(0);
        assert!(pk.verify(&msg, &signature).is_err());
    }
}
