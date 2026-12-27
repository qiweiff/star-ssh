use super::{fingerprint, KeyRecord, LocalKey};
use russh::keys::{PrivateKey, PublicKey};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Serialize)]
pub(crate) struct KeyLibrary {
    keys: Vec<LocalKey>,
    unreadable: usize,
}

// New keys live at the root. Read earlier per-account directories in place so
// existing keys keep their file permissions and never need a second copy.
fn paths(root: &Path) -> Result<HashMap<Uuid, Option<PathBuf>>, String> {
    let mut files = HashMap::new();
    let mut dirs = vec![root.to_owned()];
    while let Some(dir) = dirs.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("读取 SSH 密钥库失败：{error}")),
        };
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let kind = entry.file_type().map_err(|error| error.to_string())?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if dir == root
                && kind.is_dir()
                && name.len() == 64
                && name.bytes().all(|c| c.is_ascii_hexdigit())
            {
                dirs.push(entry.path());
            } else if kind.is_file() {
                if let Some(id) = name
                    .strip_suffix(".json")
                    .and_then(|stem| Uuid::parse_str(stem).ok())
                {
                    // Never select a private key by directory enumeration order.
                    files
                        .entry(id)
                        .and_modify(|path| *path = None)
                        .or_insert_with(|| Some(entry.path()));
                }
            }
        }
    }
    Ok(files)
}

fn read_record(path: &Path, id: Uuid) -> Result<KeyRecord, String> {
    let bytes = fs::read(path).map_err(|error| format!("读取本地 SSH 密钥失败：{error}"))?;
    let invalid = "本地 SSH 密钥记录无效";
    let record: KeyRecord = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
    let public = PublicKey::from_openssh(&record.public_key).map_err(|_| invalid)?;
    let private = PrivateKey::from_openssh(&record.private_key).map_err(|_| invalid)?;
    if record.info.id != id
        || record.public_key.contains(['\r', '\n'])
        || record.info.fingerprint != fingerprint(&public)
        || public.key_data() != private.public_key().key_data()
        || record.info.encrypted != private.is_encrypted()
    {
        return Err(invalid.to_string());
    }
    Ok(record)
}

fn locate(root: &Path, id: Uuid) -> Result<PathBuf, String> {
    paths(root)?
        .remove(&id)
        .ok_or("找不到本地 SSH 密钥，请刷新密钥库")?
        .ok_or_else(|| "本地 SSH 密钥 ID 冲突，无法确定使用哪把密钥".to_string())
}

pub(super) fn read(root: &Path, id: Uuid) -> Result<KeyRecord, String> {
    read_record(&locate(root, id)?, id)
}

pub(super) fn delete(root: &Path, id: Uuid) -> Result<(), String> {
    let path = locate(root, id)?;
    read_record(&path, id)?;
    fs::remove_file(path).map_err(|error| format!("删除本地 SSH 密钥失败：{error}"))
}

pub(super) fn list(root: &Path) -> Result<KeyLibrary, String> {
    let mut keys = Vec::new();
    let mut unreadable = 0;
    for (id, path) in paths(root)? {
        match path.and_then(|path| read_record(&path, id).ok()) {
            Some(record) => keys.push(record.info),
            None => unreadable += 1,
        }
    }
    keys.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    Ok(KeyLibrary { keys, unreadable })
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::keys::ssh_key::{private::Ed25519Keypair, Cipher, Kdf, LineEnding};
    use tempfile::tempdir;

    fn add_key(dir: &Path, seed: u8, encrypted: bool) -> Uuid {
        let id = Uuid::new_v4();
        let mut key = PrivateKey::from(Ed25519Keypair::from_seed(&[seed; 32]));
        key.set_comment("同名密钥");
        let public_key = key.public_key().to_openssh().unwrap();
        if encrypted {
            key = key
                .encrypt_with(
                    Cipher::Aes256Ctr,
                    Kdf::Bcrypt {
                        salt: vec![3; 16],
                        rounds: 1,
                    },
                    7,
                    b"test",
                )
                .unwrap();
        }
        let record = KeyRecord {
            info: LocalKey {
                id,
                name: "同名密钥".into(),
                fingerprint: fingerprint(key.public_key()),
                encrypted,
            },
            private_key: key.to_openssh(LineEnding::LF).unwrap().to_string(),
            public_key,
        };
        fs::create_dir_all(dir).unwrap();
        super::super::write_new_key_file(
            &dir.join(format!("{id}.json")),
            &serde_json::to_vec(&record).unwrap(),
            true,
        )
        .unwrap();
        id
    }

    #[test]
    fn one_library_for_new_and_per_account_keys_without_copying_secrets() {
        let root = tempdir().unwrap();
        let root = root.path();
        assert!(list(root).unwrap().keys.is_empty());
        let first = add_key(&root.join("a".repeat(64)), 1, true);
        let second = add_key(&root.join("b".repeat(64)), 2, false);
        let new = add_key(root, 3, false);
        add_key(&root.join("other"), 4, false);
        let library = list(root).unwrap();
        assert_eq!(library.keys.len(), 3);
        assert_eq!(library.unreadable, 0);
        let metadata = serde_json::to_string(&library).unwrap();
        assert!(!metadata.contains("PRIVATE KEY") && !metadata.contains("ssh-ed25519"));
        let record = read(root, first).unwrap();
        assert!(record.info.encrypted);
        assert!(!root.join(format!("{first}.json")).exists());
        assert_ne!(
            record.info.fingerprint,
            read(root, second).unwrap().info.fingerprint
        );
        delete(root, first).unwrap();
        assert!(read(root, first).is_err());
        assert!(read(root, second).is_ok() && read(root, new).is_ok());
    }

    #[test]
    fn malformed_or_ambiguous_ids_cannot_select_or_delete_another_key() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let id = add_key(root, 1, false);
        let healthy = add_key(root, 2, false);
        let path = root.join(format!("{id}.json"));
        let old = root.join("f".repeat(64));
        fs::create_dir(&old).unwrap();
        fs::copy(&path, old.join(format!("{id}.json"))).unwrap();
        let wrong_id = Uuid::new_v4();
        fs::copy(&path, root.join(format!("{wrong_id}.json"))).unwrap();
        fs::write(root.join(format!("{}.json", Uuid::new_v4())), b"partial").unwrap();
        for invalid in [id, wrong_id] {
            assert!(read(root, invalid).is_err());
            assert!(delete(root, invalid).is_err());
        }
        let library = list(root).unwrap();
        assert_eq!(library.unreadable, 3);
        assert_eq!(library.keys.len(), 1);
        assert_eq!(library.keys[0].id, healthy);
    }
}
