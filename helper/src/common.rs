use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions, Permissions},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::LazyLock,
};

pub const VERSION: &str = env!("STAR_SSH_VERSION");
pub const HELPER_PATH: &str = "/var/lib/star-ssh/star-ssh-helper";
pub const DEFAULT_ROOT: &str = "/var/lib/star-ssh";

pub fn version() -> Value {
    let schema = include_str!("../schema-version.txt")
        .trim()
        .parse::<u32>()
        .expect("schema-version.txt");
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    };
    json!({"version":VERSION,"name":"star-ssh-helper","schemaVersion":schema,"goos":"linux","goarch":arch})
}

pub fn layout(key: &str) -> &'static str {
    static LAYOUT: LazyLock<Value> =
        LazyLock::new(|| serde_json::from_str(include_str!("../data-layout.json")).unwrap());
    LAYOUT["persistent"]
        .get(key)
        .or_else(|| LAYOUT["runtime"].get(key))
        .and_then(Value::as_str)
        .expect("unknown data layout entry")
}
fn configured(root: &Path) -> PathBuf {
    let pointer = fs::read(root.join("_data_location.json"))
        .ok()
        .and_then(|p| serde_json::from_slice::<Value>(&p).ok());
    if let Some(s) = pointer
        .as_ref()
        .and_then(|v| v.get("path").or_else(|| v.get("Path")))
        .and_then(Value::as_str)
    {
        let path = Path::new(s.trim());
        if path.is_absolute() && path.is_dir() {
            return path.into();
        }
    }
    root.into()
}

pub fn remote_data_dir() -> PathBuf {
    configured(Path::new(DEFAULT_ROOT))
}

pub fn trusted(meta: &fs::Metadata) -> bool {
    meta.uid() == 0 || meta.uid() == unsafe { libc::geteuid() }
}

pub fn private_program_directory(dir: impl AsRef<Path>, create: bool) -> Result<()> {
    let dir = dir.as_ref();
    if create
        && let Err(e) = fs::DirBuilder::new().mode(0o700).create(dir)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e.into());
    }
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && trusted(&meta) && meta.mode() & 0o022 == 0,
        "需要由 root 管理且其他用户不可写的目录 {}",
        dir.display()
    );
    Ok(())
}

// Boot services execute definitions as root. Validate each resolved ancestor as
// well as the final private directory before accessing any managed records.
pub fn managed_data_directory(
    root: impl AsRef<Path>,
    entry: &str,
    create: bool,
) -> Result<PathBuf> {
    let root = root.as_ref().canonicalize()?;
    ensure!(
        !entry.is_empty() && !entry.contains('/') && !matches!(entry, "." | ".."),
        "invalid data directory"
    );
    for path in root.ancestors() {
        let m = path.symlink_metadata()?;
        ensure!(
            m.is_dir() && trusted(&m) && (m.mode() & 0o022 == 0 || m.mode() & 0o1000 != 0),
            "程序配置路径 {} 需要由 root 管理，并防止其他用户替换目录内容",
            path.display()
        );
    }
    let dir = root.join(entry);
    private_program_directory(&dir, create)?;
    Ok(dir)
}
pub fn atomic_write(path: impl AsRef<Path>, data: &[u8], mode: u32) -> Result<()> {
    let path = path.as_ref();
    let mut tmp = tempfile::Builder::new()
        .prefix(".star-ssh-")
        .tempfile_in(path.parent().context("missing parent directory")?)?;
    tmp.write_all(data)?;
    tmp.as_file()
        .set_permissions(Permissions::from_mode(mode))?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}
pub fn lock_config_file(path: impl AsRef<Path>) -> Result<File> {
    let path = path.as_ref();
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .with_context(|| format!("open config lock {}", path.display()))?;
    ensure!(file.metadata()?.is_file(), "invalid lock file");
    loop {
        match file.lock() {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            r => {
                r?;
                return Ok(file);
            }
        }
    }
}

pub fn missing(e: &anyhow::Error) -> bool {
    e.downcast_ref::<io::Error>()
        .is_some_and(|e| e.kind() == io::ErrorKind::NotFound)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    #[test]
    fn check_pointer_and_modes() -> Result<()> {
        let d = tempfile::tempdir()?;
        let root = d.path();
        let pointer = root.join("_data_location.json");
        for input in [
            "invalid",
            r#"{"path":"../wrong"}"#,
            r#"{"path":"/nonexistent-starssh-test"}"#,
        ] {
            atomic_write(&pointer, input.as_bytes(), 0o600)?;
            assert_eq!(configured(root), root);
        }
        let dir = managed_data_directory(root, layout("apps"), true)?;
        atomic_write(&pointer, &serde_json::to_vec(&json!({"path":dir}))?, 0o600)?;
        assert_eq!(configured(root), dir);
        assert_eq!(pointer.metadata()?.mode() & 0o777, 0o600);
        fs::set_permissions(&dir, Permissions::from_mode(0o777))?;
        assert!(managed_data_directory(&dir, "entry", true).is_err());
        symlink(&dir, root.join("programs"))?;
        assert!(managed_data_directory(root, "programs", true).is_err());
        assert!(lock_config_file(root.join("programs")).is_err());
        assert!(managed_data_directory(root, "..", true).is_err());
        Ok(())
    }
}
