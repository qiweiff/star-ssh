use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use rand_core::{OsRng, RngCore};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;
mod environment;

pub struct Config {
    pub addr: String,
    pub database: PathBuf,
    pub log_dir: Option<PathBuf>,
    pub master: Zeroizing<[u8; 32]>,
}

fn directory(path: &Path, _mode: u32) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(_mode);
    }
    builder.recursive(true).create(path)
}

fn decode(value: &str) -> Result<Zeroizing<[u8; 32]>> {
    let text = Zeroizing::new(value.trim().replace(['\r', '\n'], ""));
    let bytes = Zeroizing::new(
        STANDARD
            .decode(text.as_bytes())
            .context("invalid base64 master key")?,
    );
    Ok(Zeroizing::new(
        bytes
            .as_slice()
            .try_into()
            .context("sync master key must decode to 32 bytes")?,
    ))
}

fn master_key(root: &Path, external: Option<&str>) -> Result<Zeroizing<[u8; 32]>> {
    if let Some(value) = external.filter(|v| !v.is_empty()) {
        return decode(value);
    }
    let path = root.join("v2_master_key");
    match fs::read_to_string(&path) {
        Ok(text) => return decode(&Zeroizing::new(text)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    // Do not silently replace a missing externally supplied key on restart.
    if root.join("v2/sync.sqlite").try_exists()? && !path.try_exists()? {
        bail!(
            "existing sync database needs its original v2_master_key or STAR_SSH_SYNC_MASTER_KEY"
        );
    }
    let mut key = Zeroizing::new([0; 32]);
    OsRng
        .try_fill_bytes(&mut *key)
        .context("generate master key")?;
    let mut temp = tempfile::Builder::new()
        .prefix(".sync-key-")
        .tempfile_in(root)?;
    temp.write_all(Zeroizing::new(STANDARD.encode(*key)).as_bytes())?;
    temp.as_file().sync_all()?;
    // A second process can win first-use initialization. Only publish complete keys.
    match fs::hard_link(temp.path(), &path) {
        Ok(()) => Ok(key),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            decode(&Zeroizing::new(fs::read_to_string(path)?))
        }
        Err(e) => Err(e.into()),
    }
}

impl Config {
    pub fn load() -> Result<Self> {
        let env = environment::Environment::read()?;
        let root = env
            .value("STAR_SSH_SYNC_DATA_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| "data".into());
        directory(&root, 0o700)?;
        let external = env
            .value("STAR_SSH_SYNC_MASTER_KEY")
            .map(|s| {
                s.into_string()
                    .map(Zeroizing::new)
                    .map_err(|_| anyhow::anyhow!("invalid sync master key"))
            })
            .transpose()?;
        let master = master_key(&root, external.as_ref().map(|v| v.as_str()))?;
        directory(&root.join("v2"), 0o700)?;
        let addr = env
            .value("STAR_SSH_SYNC_ADDR")
            .map(|v| {
                v.into_string()
                    .map_err(|_| anyhow::anyhow!("invalid sync address"))
            })
            .transpose()?
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "127.0.0.1:14403".into());
        Ok(Self {
            addr,
            log_dir: env
                .value("STAR_SSH_SYNC_LOG_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from),
            database: root.join("v2/sync.sqlite"),
            master,
        })
    }
}

pub fn open_log(path: Option<&Path>) -> Result<Option<fs::File>> {
    let Some(dir) = path else {
        return Ok(None);
    };
    directory(dir, 0o750)?;
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o640);
    }
    Ok(Some(
        options
            .create(true)
            .append(true)
            .open(dir.join("star-ssh-sync.log"))?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stable_key_and_env_precedence() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path();
        let external = STANDARD.encode([7; 32]);
        let multiline = format!("{}\r\n{}\n", &external[..20], &external[20..]);
        assert_eq!(*decode(&multiline).unwrap(), [7; 32]);
        assert_eq!(*master_key(root, Some(&external)).unwrap(), [7; 32]);
        assert!(!root.join("v2_master_key").exists());
        let a = master_key(root, None).unwrap();
        assert_eq!(a, master_key(root, Some("")).unwrap());
        assert!(master_key(root, Some("not-base64")).is_err());
        assert!(master_key(root, Some(&STANDARD.encode([4; 31]))).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(root.join("v2_master_key"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o077,
                0
            );
        }
        fs::create_dir(root.join("v2")).unwrap();
        fs::write(root.join("v2/sync.sqlite"), []).unwrap();
        fs::remove_file(root.join("v2_master_key")).unwrap();
        assert!(master_key(root, None).is_err());
        assert!(!root.join("v2_master_key").exists());
    }
    #[test]
    fn concurrent_first_start() {
        let d = tempfile::tempdir().unwrap();
        std::thread::scope(|s| {
            let workers: Vec<_> = (0..8)
                .map(|_| s.spawn(|| master_key(d.path(), None).unwrap()))
                .collect();
            let keys: Vec<_> = workers.into_iter().map(|w| w.join().unwrap()).collect();
            assert!(keys.iter().all(|v| v == &keys[0]));
        });
    }
}
