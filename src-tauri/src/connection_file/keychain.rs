use ring::{
    aead::{self, Aad, LessSafeKey, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
use std::path::Path;
use uuid::Uuid;

const KEY_ID_LEN: usize = 16;

pub(super) fn encrypt(directory: &Path, content: &[u8]) -> Result<Vec<u8>, String> {
    let (id, secret) = encryption_key(directory)?;
    let key = key(&secret)?;
    let mut nonce = [0; aead::NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| "Could not generate connection encryption nonce")?;
    let mut encrypted = content.to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(super::HEADER),
        &mut encrypted,
    )
    .map_err(|_| "Could not encrypt connection")?;
    let mut data = id.as_bytes().to_vec();
    data.extend(nonce);
    data.append(&mut encrypted);
    Ok(data)
}

pub(super) fn decrypt(_: &Path, content: &[u8]) -> Result<Vec<u8>, String> {
    let (id, content) = content
        .split_at_checked(KEY_ID_LEN)
        .ok_or("Missing connection key ID")?;
    let id = Uuid::from_slice(id).map_err(|_| "Invalid connection key ID")?;
    let (nonce, encrypted) = content
        .split_at_checked(aead::NONCE_LEN)
        .ok_or("Invalid encrypted connection format")?;
    let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| "Invalid connection nonce")?;
    let mut data = encrypted.to_vec();
    let length = key(&stored_key(id)?)?
        .open_in_place(nonce, Aad::from(super::HEADER), &mut data)
        .map_err(|_| "Connection ciphertext authentication failed")?
        .len();
    data.truncate(length);
    Ok(data)
}

fn key(secret: &[u8]) -> Result<LessSafeKey, String> {
    let key = UnboundKey::new(&aead::AES_256_GCM, secret)
        .map_err(|_| "Invalid connection key in the system keychain")?;
    Ok(LessSafeKey::new(key))
}

#[cfg(all(not(test), any(target_os = "linux", target_os = "macos")))]
fn encryption_key(directory: &Path) -> Result<(Uuid, Vec<u8>), String> {
    use std::{fs, io};

    let key_id_path = directory.join("_connection_key_id");
    match fs::read_to_string(&key_id_path) {
        Ok(id) => {
            let id = Uuid::parse_str(&id).map_err(|_| "Invalid connection key ID")?;
            Ok((id, stored_key(id)?))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // Writers hold the connection file lock. Publish the ID after the key is stored.
            let id = Uuid::new_v4();
            let entry = keyring_entry(id)?;
            let mut secret = vec![0; 32];
            SystemRandom::new()
                .fill(&mut secret)
                .map_err(|_| "Could not generate connection encryption key")?;
            entry.set_secret(&secret).map_err(keychain_error)?;
            if let Err(error) =
                crate::local_ipc::write_private_file(&key_id_path, id.to_string().as_bytes())
            {
                let _ = entry.delete_credential();
                return Err(format!("Could not save connection key ID: {error}"));
            }
            Ok((id, secret))
        }
        Err(error) => Err(format!("Could not read connection key ID: {error}")),
    }
}

#[cfg(all(not(test), any(target_os = "linux", target_os = "macos")))]
fn stored_key(id: Uuid) -> Result<Vec<u8>, String> {
    keyring_entry(id)?.get_secret().map_err(keychain_error)
}

#[cfg(all(not(test), any(target_os = "linux", target_os = "macos")))]
fn keyring_entry(id: Uuid) -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.starssh.app.connection-files", &id.to_string()).map_err(keychain_error)
}

#[cfg(all(not(test), any(target_os = "linux", target_os = "macos")))]
fn keychain_error(error: keyring::Error) -> String {
    format!("无法访问系统钥匙串中的连接文件密钥：{error}")
}

#[cfg(test)]
fn encryption_key(_: &Path) -> Result<(Uuid, Vec<u8>), String> {
    let id = Uuid::nil();
    Ok((id, stored_key(id)?))
}

#[cfg(test)]
fn stored_key(_: Uuid) -> Result<Vec<u8>, String> {
    Ok(vec![42; 32])
}

#[cfg(all(not(test), not(any(target_os = "linux", target_os = "macos"))))]
fn encryption_key(_: &Path) -> Result<(Uuid, Vec<u8>), String> {
    Err("System keychain support is unavailable on this platform".into())
}

#[cfg(all(not(test), not(any(target_os = "linux", target_os = "macos"))))]
fn stored_key(_: Uuid) -> Result<Vec<u8>, String> {
    Err("System keychain support is unavailable on this platform".into())
}
