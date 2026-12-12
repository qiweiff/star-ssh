use crate::file_replace::LocalDownload;
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::Path,
};

const HEADER: &[u8] = b"STARSSH-CONNECTION\x01";

pub(crate) fn lock_writes(data_dir: &Path) -> Result<File, String> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data_dir.join("_connection_files.lock"))
        .map_err(|error| format!("Could not open connection file lock: {error}"))?;
    lock.lock()
        .map_err(|error| format!("Could not lock connection files: {error}"))?;
    Ok(lock)
}

pub(crate) fn is_encrypted(content: &[u8]) -> bool {
    content.starts_with(HEADER)
}

pub(crate) fn read(path: &Path) -> Result<Vec<u8>, String> {
    let content =
        fs::read(path).map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    decrypt(path, &content)
}

pub(crate) fn decrypt(path: &Path, content: &[u8]) -> Result<Vec<u8>, String> {
    let body = content.strip_prefix(HEADER).ok_or_else(|| {
        format!(
            "文件尚未加密，请重启 StarSSH 完成迁移（{}）",
            path.display()
        )
    })?;
    platform::decrypt(path, body)
        .map_err(|error| format!("Could not decrypt {}: {error}", path.display()))
}

pub(crate) fn stage(path: &Path, content: &[u8]) -> Result<LocalDownload, String> {
    stage_in(
        path.parent().ok_or("Missing data directory")?,
        path,
        content,
    )
}

fn stage_in(data_dir: &Path, path: &Path, content: &[u8]) -> Result<LocalDownload, String> {
    let mut data = HEADER.to_vec();
    data.extend(
        platform::encrypt(data_dir, content)
            .map_err(|error| format!("Could not encrypt {}: {error}", path.display()))?,
    );
    let mut staged = LocalDownload::new(path)
        .map_err(|error| format!("Could not stage {}: {error}", path.display()))?;
    let file = staged.file.as_mut().expect("staged file is open");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("Could not protect {}: {error}", path.display()))?;
    }
    file.write_all(&data)
        .map_err(|error| format!("Could not write {}: {error}", path.display()))?;
    Ok(staged)
}

pub(crate) fn write(path: &Path, content: &[u8]) -> Result<(), String> {
    write_in(
        path.parent().ok_or("Missing data directory")?,
        path,
        content,
    )
}

pub(crate) fn write_in(data_dir: &Path, path: &Path, content: &[u8]) -> Result<(), String> {
    stage_in(data_dir, path, content)?
        .commit()
        .map_err(|error| format!("Could not save {}: {error}", path.display()))
}

#[cfg(windows)]
#[path = "connection_file/windows.rs"]
mod platform;

#[cfg(not(windows))]
#[path = "connection_file/keychain.rs"]
mod platform;
