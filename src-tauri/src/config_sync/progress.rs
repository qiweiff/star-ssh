use super::local::{read_optional, GROUP_IDS};
use crate::{
    local_ipc::write_private_file,
    paths::current_timestamp,
    saved_connections::connection_paths,
    site_certs::ca::{CA_LIBRARY_PATH, LEGACY_CA_CERT_PATH, LEGACY_CA_KEY_PATH},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, path::Path, time::UNIX_EPOCH};

const FILE: &str = "_sync_v2_progress";

#[derive(Serialize, Deserialize)]
pub(super) struct Progress {
    pub revision: u64,
    pub last_sync: u64,
    pub has_conflicts: bool,
    fingerprint: String,
}
// A clean poll reads file metadata only. Include the checkpoint so any durable
// outbox, conflict resolution or interrupted apply invalidates this optimization.
fn fingerprint(dir: &Path) -> Result<String, String> {
    let mut paths = connection_paths(dir)?;
    for file in [
        super::STATE,
        "_sync_v2_apply",
        GROUP_IDS,
        "_groups.json",
        "_scripts.json",
        "_recent_connections.json",
        CA_LIBRARY_PATH,
        LEGACY_CA_KEY_PATH,
        LEGACY_CA_CERT_PATH,
    ] {
        paths.push(dir.join(file));
    }
    paths.sort();
    let mut digest = Sha256::new();
    for path in paths {
        match fs::metadata(&path) {
            Ok(meta) => {
                let time = meta
                    .modified()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).map_err(std::io::Error::other))
                    .map_err(|e| e.to_string())?;
                digest.update(path.as_os_str().as_encoded_bytes());
                digest.update(meta.len().to_le_bytes());
                digest.update(time.as_nanos().to_le_bytes());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(hex::encode(digest.finalize()))
}
impl Progress {
    pub fn clean(dir: &Path) -> Result<Option<Self>, String> {
        let entry: Option<Self> = read_optional(&dir.join(FILE))?;
        if let Some(p) = entry {
            if p.fingerprint == fingerprint(dir)? {
                return Ok(Some(p));
            }
        }
        Ok(None)
    }
    pub fn record(dir: &Path, revision: u64, has_conflicts: bool) -> Result<(), String> {
        let p = Self {
            revision,
            last_sync: current_timestamp()?,
            has_conflicts,
            fingerprint: fingerprint(dir)?,
        };
        write_private_file(
            &dir.join(FILE),
            &serde_json::to_vec(&p).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())
    }
    pub fn invalidate(dir: &Path) {
        let _ = fs::remove_file(dir.join(FILE));
    }
}
