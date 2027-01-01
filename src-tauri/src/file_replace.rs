use std::{
    fs,
    future::Future,
    io,
    path::{Path, PathBuf},
};

/// SFTP v3 servers often cannot overwrite with RENAME. Keep a backup until
/// installation succeeds; on an uncertain failure retain every recovery copy.
pub(crate) async fn replace_remote<R, F>(
    dest: &str,
    source: &str,
    mut rename: R,
) -> Result<Option<String>, String>
where
    R: FnMut(String, String) -> F,
    F: Future<Output = Result<(), String>>,
{
    if rename(source.into(), dest.into()).await.is_ok() {
        return Ok(None);
    }
    let backup = format!("{dest}.starssh-{}.bak", uuid::Uuid::new_v4().as_simple());
    rename(dest.into(), backup.clone()).await.map_err(|e| {
        format!("Could not back up {dest}: {e}. Check {source} and {dest} before retrying.")
    })?;
    match rename(source.into(), dest.into()).await {
        Ok(()) => Ok(Some(backup)),
        Err(error) => {
            let recovery = match rename(backup.clone(), dest.into()).await {
                Ok(()) => "Original restored".to_string(),
                Err(e) => format!("Original retained at {backup}; restore failed: {e}"),
            };
            Err(format!(
                "Could not install {dest}: {error}. {recovery}. Check source at {source}"
            ))
        }
    }
}

pub(crate) struct LocalDownload {
    pub(crate) file: Option<fs::File>,
    temp: PathBuf,
    dest: PathBuf,
}

impl LocalDownload {
    pub(crate) fn new(dest: &Path) -> io::Result<Self> {
        let mut name = dest
            .file_name()
            .ok_or_else(|| io::Error::other("Missing destination filename"))?
            .to_os_string();
        name.push(format!(".starssh-{}.tmp", uuid::Uuid::new_v4().as_simple()));
        let temp = dest.with_file_name(name);
        let file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        Ok(Self {
            file: Some(file),
            temp,
            dest: dest.into(),
        })
    }
    pub(crate) fn commit_new(mut self) -> io::Result<()> {
        if let Some(file) = self.file.take() {
            file.sync_all()?;
        }
        // Install in the same directory without replacing an existing destination.
        // Drop unlinks the temporary name even when the new link failed.
        fs::hard_link(&self.temp, &self.dest)
    }
    pub(crate) fn commit(mut self) -> io::Result<()> {
        if let Some(file) = self.file.take() {
            file.sync_all()?;
            drop(file);
        }
        fs::rename(&self.temp, &self.dest)
    }
}
impl Drop for LocalDownload {
    fn drop(&mut self) {
        self.file.take();
        let _ = fs::remove_file(&self.temp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::HashMap, io::Write};
    #[test]
    fn managed_download_does_not_replace_a_racing_destination() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample");
        let incoming = LocalDownload::new(&path).unwrap();
        fs::write(&path, b"original").unwrap();
        assert!(incoming.commit_new().is_err());
        assert_eq!(fs::read(&path).unwrap(), b"original");
    }
    #[test]
    fn interrupted_download_preserves_original_and_cleans_temp() {
        let dir = std::env::temp_dir().join(format!("starssh-replace-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let dest = dir.join("file");
        fs::write(&dest, "original").unwrap();
        {
            let mut download = LocalDownload::new(&dest).unwrap();
            download
                .file
                .as_mut()
                .unwrap()
                .write_all(b"partial")
                .unwrap();
        }
        assert_eq!(fs::read(&dest).unwrap(), b"original");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let mut download = LocalDownload::new(&dest).unwrap();
        download
            .file
            .as_mut()
            .unwrap()
            .write_all(b"complete")
            .unwrap();
        download.commit().unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"complete");
        fs::remove_file(dest).unwrap();
        fs::remove_dir(dir).unwrap();
    }
    #[test]
    fn failed_install_restores_old_file_and_retains_new_file() {
        let files = RefCell::new(HashMap::from([
            ("dest".to_string(), "old"),
            ("temp".to_string(), "new"),
        ]));
        let result = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(replace_remote("dest", "temp", |from, to| {
                let mut files = files.borrow_mut();
                let result = if from == "temp" || files.contains_key(&to) {
                    Err("injected failure".into())
                } else {
                    let value = files.remove(&from).unwrap();
                    files.insert(to, value);
                    Ok(())
                };
                std::future::ready(result)
            }));
        assert!(result.is_err());
        assert_eq!(files.borrow().get("dest"), Some(&"old"));
        assert_eq!(files.borrow().get("temp"), Some(&"new"));
    }

    #[test]
    fn failed_rollback_keeps_backup_instead_of_deleting_both_versions() {
        let files = RefCell::new(HashMap::from([
            ("dest".to_string(), "old"),
            ("temp".to_string(), "new"),
        ]));
        let result = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(replace_remote("dest", "temp", |from, to| {
                let mut files = files.borrow_mut();
                let result = if from == "dest" {
                    let original = files.remove(&from).unwrap();
                    files.insert(to, original);
                    Ok(())
                } else {
                    Err("connection lost".into())
                };
                std::future::ready(result)
            }));
        assert!(result.unwrap_err().contains("Original retained at"));
        assert_eq!(files.borrow().get("temp"), Some(&"new"));
        assert!(files
            .borrow()
            .iter()
            .any(|(name, content)| name.ends_with(".bak") && *content == "old"));
    }
}
