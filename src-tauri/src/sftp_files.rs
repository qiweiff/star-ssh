use crate::{
    models::{ConnectionConfig, RemoteFileEntry, RemoteFileList},
    pure_ssh::{
        connect_cached, invalidate_cached_session_if_closed, open_sftp, SshConnectionParams,
    },
};
use russh_sftp::{
    client::{error::Error as SftpError, fs::File as SftpFile, SftpSession},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Write},
    path::Path,
    sync::{Arc, Mutex, OnceLock},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    runtime::Runtime,
};

const TRANSFER_CHUNK_SIZE: usize = 512 * 1024;

mod permissions;
pub(crate) use permissions::{file_chmod, file_permissions};

#[cfg(test)]
mod tests;

type ProgressCallback = dyn Fn(u64, u64, &str) + Send + Sync + 'static;
type CancellationCallback = dyn Fn() -> bool + Send + Sync + 'static;

fn ensure_not_cancelled(cancelled: &CancellationCallback) -> Result<(), String> {
    if cancelled() {
        Err("Transfer cancelled".to_string())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod cancellation_tests {
    use super::ensure_not_cancelled;

    #[test]
    fn allows_active_transfer() {
        assert!(ensure_not_cancelled(&|| false).is_ok());
    }

    #[test]
    fn stops_cancelled_transfer() {
        assert_eq!(
            ensure_not_cancelled(&|| true),
            Err("Transfer cancelled".to_string())
        );
    }
}

#[cfg(test)]
mod remote_path_tests {
    use super::{
        file_kind_from_permissions, join_remote_path, normalize_remote_path, remote_parent_path,
        should_skip_dir_entry, upload_temp_path,
    };

    #[test]
    fn normalizes_trailing_and_duplicate_slashes() {
        assert_eq!(normalize_remote_path("/home/user/"), "/home/user");
        assert_eq!(normalize_remote_path("/home//user///"), "/home/user");
        assert_eq!(normalize_remote_path("/"), "/");
        assert_eq!(normalize_remote_path("///"), "/");
        assert_eq!(normalize_remote_path("."), ".");
    }

    #[test]
    fn joins_onto_normalized_bases() {
        assert_eq!(join_remote_path("/", "etc"), "/etc");
        assert_eq!(
            join_remote_path("/home/user/", "foo.txt"),
            "/home/user/foo.txt"
        );
        assert_eq!(join_remote_path("/home//user", "docs"), "/home/user/docs");
    }

    #[test]
    fn parent_path_keeps_nested_upload_targets() {
        assert_eq!(
            remote_parent_path("/home/user/photos/vacation/a.jpg"),
            "/home/user/photos/vacation"
        );
        assert_eq!(remote_parent_path("/a.jpg"), "/");
        assert_eq!(remote_parent_path("/"), "/");
    }

    #[test]
    fn skips_dot_entries() {
        assert!(should_skip_dir_entry("."));
        assert!(should_skip_dir_entry(".."));
        assert!(should_skip_dir_entry(""));
        assert!(!should_skip_dir_entry(".env"));
        assert!(!should_skip_dir_entry("src"));
    }

    #[test]
    fn classifies_unix_mode_bits() {
        assert_eq!(file_kind_from_permissions(0o040755), "directory");
        assert_eq!(file_kind_from_permissions(0o100644), "file");
        assert_eq!(file_kind_from_permissions(0o120777), "symlink");
        assert_eq!(file_kind_from_permissions(0o755), "other");
    }

    #[test]
    fn temp_upload_path_stays_in_the_same_directory() {
        let temp = upload_temp_path("/var/www/app");
        assert!(temp.starts_with("/var/www/app.starssh-"));
        assert!(temp.ends_with(".tmp"));
        assert_eq!(temp.rsplit_once('/').map(|(dir, _)| dir), Some("/var/www"));
    }
}

static SFTP_RUNTIME: OnceLock<Runtime> = OnceLock::new();
type SftpChannel = Arc<tokio::sync::OnceCell<Arc<SftpSession>>>;

struct CachedSftp {
    owner: std::sync::Weak<russh::client::Handle<crate::pure_ssh::SshClient>>,
    channel: SftpChannel,
}

static SFTP_SESSION_CACHE: OnceLock<Mutex<HashMap<String, CachedSftp>>> = OnceLock::new();

pub(crate) fn file_list(
    connection: &ConnectionConfig,
    path: &str,
) -> Result<RemoteFileList, String> {
    run_sftp(connection, |sftp| async move {
        let display_path = resolve_remote_dir_path(&sftp, path).await;
        let mut items = sftp
            .read_dir(display_path.clone())
            .await
            .map_err(|error| format!("Could not read remote folder: {error}"))?
            .filter(|entry| !should_skip_dir_entry(&entry.file_name()))
            .map(|entry| {
                let name = entry.file_name();
                remote_entry_from_sftp(
                    name.clone(),
                    join_remote_path(&display_path, &name),
                    entry.metadata(),
                )
            })
            .collect::<Vec<_>>();

        sort_remote_entries(&mut items);

        Ok(RemoteFileList {
            path: display_path,
            items,
        })
    })
}

pub(crate) fn file_read(connection: &ConnectionConfig, path: &str) -> Result<Vec<u8>, String> {
    run_sftp(connection, |sftp| async move {
        sftp.read(path.to_string())
            .await
            .map_err(|error| format!("Could not read remote file: {error}"))
    })
}

pub(crate) fn file_read_prefix(
    connection: &ConnectionConfig,
    path: &str,
    limit: usize,
) -> Result<Vec<u8>, String> {
    run_sftp(connection, |sftp| async move {
        let file = sftp
            .open(path.to_string())
            .await
            .map_err(|error| format!("Could not open remote file: {error}"))?;
        // An SFTP read can finish after one packet even when more data is available.
        let mut buffer = Vec::new();
        file.take(limit as u64)
            .read_to_end(&mut buffer)
            .await
            .map_err(|error| format!("Could not read remote file: {error}"))?;
        Ok(buffer)
    })
}

pub(crate) fn file_write(
    connection: &ConnectionConfig,
    path: &str,
    data: &[u8],
) -> Result<(), String> {
    let data = data.to_vec();
    run_sftp(connection, |sftp| async move {
        write_remote_bytes(&sftp, &path, &data).await
    })
}

pub(crate) fn file_create(
    connection: &ConnectionConfig,
    path: &str,
    is_directory: bool,
) -> Result<(), String> {
    if is_directory {
        return run_sftp(connection, |sftp| async move {
            sftp.create_dir(path.to_string())
                .await
                .map_err(|error| format!("Could not create remote folder: {error}"))
        });
    }

    run_sftp(connection, |sftp| async move {
        let mut file = sftp
            .open_with_flags(
                path.to_string(),
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| format!("Could not create file (the name may already exist): {e}"))?;
        close_remote_file(&mut file).await
    })
}

pub(crate) fn file_rename(
    connection: &ConnectionConfig,
    old_path: &str,
    new_path: &str,
    overwrite: bool,
) -> Result<Option<String>, String> {
    run_sftp(connection, |sftp| async move {
        move_remote_entry(&sftp, old_path, new_path, overwrite).await
    })
}

async fn move_remote_entry(
    sftp: &SftpSession,
    old_path: &str,
    new_path: &str,
    overwrite: bool,
) -> Result<Option<String>, String> {
    // Move the entry itself, including a symlink, while resolving aliases in its parents.
    let source = canonical_entry_path(sftp, old_path).await?;
    sftp.symlink_metadata(&source)
        .await
        .map_err(|e| e.to_string())?;
    let target = canonical_entry_path(sftp, new_path).await?;
    if source == target {
        return Ok(None);
    }
    check_disjoint_paths(&source, &target)?;
    if optional_link_metadata(sftp, &target).await?.is_none() {
        sftp.rename(source, target)
            .await
            .map_err(|e| e.to_string())?;
        return Ok(None);
    }
    if !overwrite {
        return Err(format!("目标已存在：{target}"));
    }
    let backup = crate::file_replace::replace_remote(&target, &source, |from, to| async move {
        sftp.rename(from, to).await.map_err(|e| e.to_string())
    })
    .await?;
    let Some(backup) = backup else {
        return Ok(None);
    };
    // The move has committed. Report any retained backup without retrying the move.
    let cleanup = match optional_link_metadata(sftp, &backup).await {
        Ok(Some(meta)) if meta.is_dir() => remove_remote_dir_recursive(sftp, &backup).await,
        Ok(Some(_)) => remove_remote_file_entry(sftp, &backup).await,
        Ok(None) => Ok(()),
        Err(error) => Err(error),
    };
    Ok(cleanup
        .err()
        .map(|error| format!("已移动，旧目标备份清理失败 {backup}：{error}")))
}

pub(crate) fn file_copy(
    connection: &ConnectionConfig,
    source_path: &str,
    target_path: &str,
    overwrite: bool,
) -> Result<(), String> {
    run_sftp(connection, |sftp| async move {
        let metadata = sftp
            .metadata(source_path.to_string())
            .await
            .map_err(|error| format!("Could not read remote metadata: {error}"))?;
        if metadata.is_dir() {
            copy_remote_dir(&sftp, source_path, target_path, overwrite).await
        } else {
            copy_remote_file(&sftp, source_path, target_path, overwrite, None).await
        }
    })
}

pub(crate) fn managed_delete_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/')
        || path.trim() != path
        || path.contains('\\')
        || path[1..]
            .split('/')
            .any(|item| matches!(item, "" | "." | ".."))
    {
        return Err("请指定规范的远端绝对路径，不能删除根目录".into());
    }
    Ok(())
}

pub(crate) fn file_delete(
    connection: &ConnectionConfig,
    path: &str,
    is_directory: bool,
) -> Result<(), String> {
    run_sftp(connection, |sftp| async move {
        if crate::management::in_managed_scope() {
            managed_delete_path(path)?;
            let meta = sftp
                .symlink_metadata(path)
                .await
                .map_err(|e| e.to_string())?;
            let canonical = sftp.canonicalize(path).await.map_err(|e| e.to_string())?;
            if meta.is_symlink() || meta.is_dir() != is_directory || canonical != path {
                return Err("目标类型或实际路径已变化，请在文件管理器核实".into());
            }
            return if is_directory {
                remove_remote_dir_recursive(&sftp, path).await
            } else {
                remove_remote_file_entry(&sftp, path).await
            };
        }
        let path = normalize_remote_path(path);
        if is_directory {
            match remove_remote_dir_recursive(&sftp, &path).await {
                Ok(()) => Ok(()),
                Err(error) => {
                    if remote_is_directory(&sftp, &path).await.unwrap_or(false) {
                        Err(error)
                    } else {
                        remove_remote_file_entry(&sftp, &path).await
                    }
                }
            }
        } else {
            match remove_remote_file_entry(&sftp, &path).await {
                Ok(()) => Ok(()),
                Err(error) => {
                    if remote_is_directory(&sftp, &path).await.unwrap_or(false) {
                        remove_remote_dir_recursive(&sftp, &path).await
                    } else {
                        Err(error)
                    }
                }
            }
        }
    })
}

pub(crate) fn file_download(
    connection: &ConnectionConfig,
    remote_path: &str,
    local_path: &str,
    progress: impl Fn(u64, u64, &str) + Send + Sync + 'static,
    cancelled: impl Fn() -> bool + Send + Sync + 'static,
) -> Result<(), String> {
    run_sftp(connection, |sftp| async move {
        let metadata = sftp
            .metadata(remote_path.to_string())
            .await
            .map_err(|error| format!("Could not read remote metadata: {error}"))?;
        let progress: Box<ProgressCallback> = Box::new(progress);
        let cancelled: Box<CancellationCallback> = Box::new(cancelled);
        let total_bytes = if metadata.is_dir() {
            progress(0, 0, "scanning");
            remote_total_size(&sftp, remote_path, cancelled.as_ref()).await?
        } else {
            metadata.size.unwrap_or(0)
        };
        progress(0, total_bytes, "transferring");

        if metadata.is_dir() {
            let mut transferred_bytes = 0;
            download_remote_dir(
                &sftp,
                remote_path,
                Path::new(local_path),
                total_bytes,
                &mut transferred_bytes,
                progress.as_ref(),
                cancelled.as_ref(),
            )
            .await
        } else {
            let mut transferred_bytes = 0;
            download_remote_file(
                &sftp,
                remote_path,
                Path::new(local_path),
                total_bytes,
                &mut transferred_bytes,
                progress.as_ref(),
                cancelled.as_ref(),
            )
            .await
        }
    })
}

pub(crate) fn file_upload(
    connection: &ConnectionConfig,
    local_path: &str,
    remote_path: &str,
    progress: impl Fn(u64, u64, &str) + Send + Sync + 'static,
    cancelled: impl Fn() -> bool + Send + Sync + 'static,
) -> Result<(), String> {
    let total_bytes = local_total_size(Path::new(local_path))?;
    let progress: Box<ProgressCallback> = Box::new(progress);
    let cancelled: Box<CancellationCallback> = Box::new(cancelled);
    progress(0, total_bytes, "transferring");

    if fs::symlink_metadata(local_path)
        .map_err(|error| format!("Could not read local metadata: {error}"))?
        .is_dir()
    {
        return run_sftp(connection, |sftp| async move {
            let mut transferred_bytes = 0;
            upload_local_dir(
                &sftp,
                Path::new(local_path),
                remote_path,
                total_bytes,
                &mut transferred_bytes,
                progress.as_ref(),
                cancelled.as_ref(),
            )
            .await
        });
    }

    run_sftp(connection, |sftp| async move {
        let mut transferred_bytes = 0;
        upload_local_file(
            &sftp,
            Path::new(local_path),
            remote_path,
            total_bytes,
            &mut transferred_bytes,
            progress.as_ref(),
            cancelled.as_ref(),
        )
        .await
    })
}

fn checked_child(name: &str) -> Result<&str, String> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem[3..].chars().count() == 1
        && stem[3..]
            .chars()
            .all(|c| c.is_ascii_digit() || "¹²³".contains(c));
    if reserved
        || name.is_empty()
        || name.ends_with([' ', '.'])
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err("目录包含不安全的本机文件名".into());
    }
    Ok(name)
}

#[test]
fn downloads_only_accept_one_local_component() {
    for name in [
        "",
        ".",
        "..",
        "../x",
        r"..\x",
        r"C:\x",
        "x:y",
        "path.",
        "/x",
        "NUL.txt",
        "COM1",
        "Lpt².doc",
    ] {
        assert!(checked_child(name).is_err());
    }
    assert_eq!(checked_child("我的文档.txt").unwrap(), "我的文档.txt");
}

async fn download_remote_dir(
    sftp: &SftpSession,
    remote_root: &str,
    local_root: &Path,
    total_bytes: u64,
    transferred_bytes: &mut u64,
    progress: &ProgressCallback,
    cancelled: &CancellationCallback,
) -> Result<(), String> {
    let managed = crate::management::in_managed_scope();

    let mut stack = vec![(remote_root.to_string(), local_root.to_path_buf())];
    let mut visited_dirs = HashSet::new();
    while let Some((remote_dir, local_dir)) = stack.pop() {
        ensure_not_cancelled(cancelled)?;
        if !visited_dirs.insert(remote_dir.clone()) {
            continue;
        }
        if managed {
            fs::create_dir(&local_dir)
        } else {
            fs::create_dir_all(&local_dir)
        }
        .map_err(|error| format!("Could not create local folder: {error}"))?;
        let entries = sftp
            .read_dir(remote_dir.clone())
            .await
            .map_err(|error| format!("Could not read remote folder: {error}"))?;

        for entry in entries {
            if should_skip_dir_entry(&entry.file_name()) {
                continue;
            }
            let remote_path = join_remote_path(&remote_dir, &entry.file_name());
            let name = entry.file_name();
            let local_path = local_dir.join(if managed || cfg!(windows) {
                checked_child(&name)?
            } else {
                &name
            });
            if entry_is_directory(&entry) {
                stack.push((remote_path, local_path));
            } else {
                download_remote_file(
                    sftp,
                    &remote_path,
                    &local_path,
                    total_bytes,
                    transferred_bytes,
                    progress,
                    cancelled,
                )
                .await?;
            }
        }
    }

    Ok(())
}

async fn upload_local_dir(
    sftp: &SftpSession,
    local_root: &Path,
    remote_root: &str,
    total_bytes: u64,
    transferred_bytes: &mut u64,
    progress: &ProgressCallback,
    cancelled: &CancellationCallback,
) -> Result<(), String> {
    create_remote_dir_if_missing(sftp, remote_root).await?;

    let mut stack = vec![(local_root.to_path_buf(), remote_root.to_string())];
    while let Some((local_dir, remote_dir)) = stack.pop() {
        ensure_not_cancelled(cancelled)?;
        create_remote_dir_if_missing(sftp, &remote_dir).await?;
        let entries = fs::read_dir(&local_dir)
            .map_err(|error| format!("Could not read local folder: {error}"))?;

        for entry in entries {
            let entry =
                entry.map_err(|error| format!("Could not read local folder entry: {error}"))?;
            let local_path = entry.path();
            let remote_path = join_remote_path(&remote_dir, &entry.file_name().to_string_lossy());
            let file_type = entry
                .file_type()
                .map_err(|error| format!("Could not read local file type: {error}"))?;
            if file_type.is_dir() {
                stack.push((local_path, remote_path));
            } else if file_type.is_symlink() {
                continue;
            } else {
                upload_local_file(
                    sftp,
                    &local_path,
                    &remote_path,
                    total_bytes,
                    transferred_bytes,
                    progress,
                    cancelled,
                )
                .await?;
            }
        }
    }

    Ok(())
}

async fn download_remote_file(
    sftp: &SftpSession,
    remote_path: &str,
    local_path: &Path,
    total_bytes: u64,
    transferred_bytes: &mut u64,
    progress: &ProgressCallback,
    cancelled: &CancellationCallback,
) -> Result<(), String> {
    ensure_not_cancelled(cancelled)?;
    let mut download = crate::file_replace::LocalDownload::new(local_path)
        .map_err(|e| format!("Could not create download: {e}"))?;
    let file = download.file.as_mut().expect("download file is open");
    read_remote_chunks(sftp, remote_path, cancelled, |bytes| {
        file.write_all(bytes)
            .map_err(|error| format!("Could not save file: {error}"))?;
        *transferred_bytes += bytes.len() as u64;
        progress(*transferred_bytes, total_bytes, "transferring");
        Ok(())
    })
    .await?;
    if crate::management::in_managed_scope() {
        download.commit_new()
    } else {
        download.commit()
    }
    .map_err(|e| format!("Could not replace local file; original preserved: {e}"))
}

#[cfg(windows)]
pub(crate) fn stream_file(
    connection: &ConnectionConfig,
    path: &str,
    on_chunk: impl FnMut(&[u8]) -> Result<(), String>,
    cancelled: impl Fn() -> bool + Send + Sync + 'static,
) -> Result<(), String> {
    run_sftp(connection, |sftp| async move {
        read_remote_chunks(&sftp, path, &cancelled, on_chunk).await
    })
}

async fn read_remote_chunks(
    sftp: &SftpSession,
    path: &str,
    cancelled: &CancellationCallback,
    mut on_chunk: impl FnMut(&[u8]) -> Result<(), String>,
) -> Result<(), String> {
    let mut remote_file = sftp
        .open(path)
        .await
        .map_err(|error| format!("Could not open remote file: {error}"))?;
    let mut buffer = vec![0; TRANSFER_CHUNK_SIZE];
    loop {
        ensure_not_cancelled(cancelled)?;
        let count = remote_file
            .read(&mut buffer)
            .await
            .map_err(|error| format!("Could not read remote file: {error}"))?;
        if count == 0 {
            return ensure_not_cancelled(cancelled);
        }
        on_chunk(&buffer[..count])?;
    }
}

async fn copy_remote_dir(
    sftp: &SftpSession,
    source_root: &str,
    target_root: &str,
    overwrite: bool,
) -> Result<(), String> {
    let source_root = sftp
        .canonicalize(source_root)
        .await
        .map_err(|e| e.to_string())?;
    let target_root = canonical_entry_path(sftp, target_root).await?;
    let mut stack = vec![(source_root.clone(), target_root)];
    let mut visited_dirs = HashSet::new();
    while let Some((source_dir, target_dir)) = stack.pop() {
        if !visited_dirs.insert(source_dir.clone()) {
            continue;
        }
        let target_dir = prepare_copy_directory(sftp, &source_root, target_dir, overwrite).await?;
        let entries = sftp
            .read_dir(source_dir.clone())
            .await
            .map_err(|error| format!("Could not read remote folder: {error}"))?;

        for entry in entries {
            if should_skip_dir_entry(&entry.file_name()) {
                continue;
            }
            let source_path = join_remote_path(&source_dir, &entry.file_name());
            let target_path = join_remote_path(&target_dir, &entry.file_name());
            if entry_is_directory(&entry) {
                stack.push((source_path, target_path));
            } else {
                copy_remote_file(
                    sftp,
                    &source_path,
                    &target_path,
                    overwrite,
                    Some(&source_root),
                )
                .await?;
            }
        }
    }

    Ok(())
}

async fn prepare_copy_directory(
    sftp: &SftpSession,
    source_root: &str,
    path: String,
    overwrite: bool,
) -> Result<String, String> {
    check_disjoint_paths(source_root, &path)?;
    let Some(metadata) = optional_link_metadata(sftp, &path).await? else {
        sftp.create_dir(&path).await.map_err(|e| e.to_string())?;
        return Ok(path);
    };
    if !overwrite {
        return Err(format!("目标已存在：{path}"));
    }
    // Existing directories can be symlinks at any depth in a merge.
    let (path, metadata) = if metadata.is_symlink() {
        let resolved = sftp.canonicalize(path).await.map_err(|e| e.to_string())?;
        check_disjoint_paths(source_root, &resolved)?;
        let metadata = sftp.metadata(&resolved).await.map_err(|e| e.to_string())?;
        (resolved, metadata)
    } else {
        (path, metadata)
    };
    if !metadata.is_dir() {
        return Err(format!("目标不是目录：{path}"));
    }
    Ok(path)
}

async fn copy_remote_file(
    sftp: &SftpSession,
    source_path: &str,
    target_path: &str,
    overwrite: bool,
    source_tree: Option<&str>,
) -> Result<(), String> {
    let target_path = if overwrite {
        writable_target(sftp, target_path).await?
    } else {
        if optional_link_metadata(sftp, target_path).await?.is_some() {
            return Err(format!("目标已存在：{target_path}"));
        }
        target_path.to_owned()
    };
    if let Some(root) = source_tree {
        check_disjoint_paths(root, &target_path)?;
    }

    let mut source_file = sftp
        .open(source_path.to_string())
        .await
        .map_err(|error| format!("Could not open remote source file: {error}"))?;
    let temp = upload_temp_path(&target_path);
    let result = async {
        let mut target_file = open_remote_writable(sftp, &temp).await?;
        copy_sftp_file(&mut source_file, &mut target_file).await
    }
    .await;
    if !overwrite {
        let install = match result {
            Ok(()) => sftp
                .rename(&temp, &target_path)
                .await
                .map_err(|e| e.to_string()),
            Err(error) => Err(error),
        };
        if install.is_err() {
            let _ = sftp.remove_file(temp).await;
        }
        return install;
    }
    finish_atomic_replace(sftp, &target_path, &temp, result).await
}

async fn upload_local_file(
    sftp: &SftpSession,
    local_path: &Path,
    remote_path: &str,
    total_bytes: u64,
    transferred_bytes: &mut u64,
    progress: &ProgressCallback,
    cancelled: &CancellationCallback,
) -> Result<(), String> {
    let mut local_file = fs::File::open(local_path)
        .map_err(|error| format!("Could not read local file: {error}"))?;
    create_remote_dir_recursive(sftp, &remote_parent_path(remote_path)).await?;
    ensure_not_cancelled(cancelled)?;
    let remote_path = writable_target(sftp, remote_path).await?;
    let temp = upload_temp_path(&remote_path);
    let result = async {
        let mut remote_file = open_remote_writable(sftp, &temp).await?;
        copy_local_to_remote(
            &mut local_file,
            &mut remote_file,
            total_bytes,
            transferred_bytes,
            progress,
            cancelled,
        )
        .await?;
        ensure_not_cancelled(cancelled)
    }
    .await;
    finish_atomic_replace(sftp, &remote_path, &temp, result).await
}

async fn remote_total_size(
    sftp: &SftpSession,
    remote_root: &str,
    cancelled: &CancellationCallback,
) -> Result<u64, String> {
    let mut total = 0;
    let mut stack = vec![remote_root.to_string()];
    let mut visited_dirs = HashSet::new();
    while let Some(remote_dir) = stack.pop() {
        ensure_not_cancelled(cancelled)?;
        if !visited_dirs.insert(remote_dir.clone()) {
            continue;
        }
        let entries = sftp
            .read_dir(remote_dir.clone())
            .await
            .map_err(|error| format!("Could not read remote folder: {error}"))?;
        for entry in entries {
            if should_skip_dir_entry(&entry.file_name()) {
                continue;
            }
            let metadata = entry.metadata();
            if entry_is_directory(&entry) {
                stack.push(join_remote_path(&remote_dir, &entry.file_name()));
            } else {
                total += metadata.size.unwrap_or(0);
            }
        }
    }
    Ok(total)
}

fn local_total_size(local_root: &Path) -> Result<u64, String> {
    let metadata = fs::symlink_metadata(local_root)
        .map_err(|error| format!("Could not read local metadata: {error}"))?;
    if !metadata.is_dir() {
        return Ok(metadata.len());
    }

    let mut total = 0;
    let mut stack = vec![local_root.to_path_buf()];
    while let Some(local_dir) = stack.pop() {
        let entries = fs::read_dir(local_dir)
            .map_err(|error| format!("Could not read local folder: {error}"))?;
        for entry in entries {
            let entry =
                entry.map_err(|error| format!("Could not read local folder entry: {error}"))?;
            let file_type = entry
                .file_type()
                .map_err(|error| format!("Could not read local file type: {error}"))?;
            if file_type.is_dir() {
                stack.push(entry.path());
            } else if file_type.is_symlink() {
                continue;
            } else {
                let metadata = entry
                    .metadata()
                    .map_err(|error| format!("Could not read local metadata: {error}"))?;
                total += metadata.len();
            }
        }
    }

    Ok(total)
}

async fn remove_remote_dir_recursive(sftp: &SftpSession, path: &str) -> Result<(), String> {
    let mut stack = vec![(path.to_string(), false)];
    let mut rmdir_attempts = HashMap::<String, u8>::new();
    while let Some((remote_path, visited)) = stack.pop() {
        if visited {
            match sftp.remove_dir(remote_path.clone()).await {
                Ok(()) => {}
                Err(error) if sftp_error_is_not_found(&error) => {}
                Err(error) => {
                    let attempts = rmdir_attempts.entry(remote_path.clone()).or_insert(0);
                    *attempts += 1;
                    if *attempts < 3 {
                        stack.push((remote_path, false));
                        continue;
                    }
                    return Err(format_delete_error("folder", &remote_path, &error));
                }
            }
            continue;
        }

        stack.push((remote_path.clone(), true));
        let entries = match sftp.read_dir(remote_path.clone()).await {
            Ok(entries) => entries,
            Err(error) if sftp_error_is_not_found(&error) => {
                stack.pop();
                continue;
            }
            Err(error) => {
                return Err(format!("Could not read remote folder: {error}"));
            }
        };
        for entry in entries {
            let name = entry.file_name();
            if should_skip_dir_entry(&name) {
                continue;
            }
            let child_path = join_remote_path(&remote_path, &name);
            if entry_is_directory(&entry) {
                stack.push((child_path, false));
                continue;
            }
            match sftp.remove_file(child_path.clone()).await {
                Ok(()) => {}
                Err(error) if sftp_error_is_not_found(&error) => {}
                Err(error) => {
                    if remote_is_directory(sftp, &child_path)
                        .await
                        .unwrap_or(false)
                    {
                        stack.push((child_path, false));
                    } else {
                        return Err(format_delete_error("file", &child_path, &error));
                    }
                }
            }
        }
    }

    Ok(())
}

async fn create_remote_dir_if_missing(sftp: &SftpSession, path: &str) -> Result<(), String> {
    match sftp.create_dir(path.to_string()).await {
        Ok(()) => Ok(()),
        Err(error) => match sftp.metadata(path.to_string()).await {
            Ok(metadata) if metadata.is_dir() => Ok(()),
            _ => Err(format!("Could not create remote folder: {error}")),
        },
    }
}

fn remote_parent_path(path: &str) -> String {
    let normalized = normalize_remote_path(path);
    if normalized == "/" || normalized == "." {
        return normalized;
    }
    match normalized.rsplit_once('/') {
        Some(("", _)) | None => "/".to_string(),
        Some((parent, _)) if parent.is_empty() => "/".to_string(),
        Some((parent, _)) => parent.to_string(),
    }
}

async fn optional_link_metadata(
    sftp: &SftpSession,
    path: &str,
) -> Result<Option<FileAttributes>, String> {
    match sftp.symlink_metadata(path).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if sftp_error_is_not_found(&error) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

async fn canonical_entry_path(sftp: &SftpSession, path: &str) -> Result<String, String> {
    let path = path.trim_end_matches('/');
    let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
    if should_skip_dir_entry(name) {
        return Err(format!("无效的目标名称：{path}"));
    }
    let parent = sftp
        .canonicalize(if parent.is_empty() { "/" } else { parent })
        .await
        .map_err(|e| e.to_string())?;
    Ok(format!("{}/{name}", parent.trim_end_matches('/')))
}

fn check_disjoint_paths(source: &str, target: &str) -> Result<(), String> {
    fn contains(parent: &str, child: &str) -> bool {
        child == parent
            || child
                .strip_prefix(parent.trim_end_matches('/'))
                .is_some_and(|rest| rest.starts_with('/'))
    }
    if contains(source, target) || contains(target, source) {
        Err(format!("源路径与目标路径重叠：{source} → {target}"))
    } else {
        Ok(())
    }
}

async fn create_remote_dir_recursive(sftp: &SftpSession, path: &str) -> Result<(), String> {
    let mut missing = Vec::new();
    let mut current = normalize_remote_path(path);
    while current != "/" && current != "." && !current.is_empty() {
        match sftp.metadata(current.clone()).await {
            Ok(metadata) if metadata.is_dir() => break,
            Ok(_) => {
                return Err(format!(
                    "Could not create remote folder {current}: a file already exists there"
                ));
            }
            Err(_) => {
                missing.push(current.clone());
                let parent = remote_parent_path(&current);
                if parent == current {
                    break;
                }
                current = parent;
            }
        }
    }
    for dir in missing.into_iter().rev() {
        create_remote_dir_if_missing(sftp, &dir).await?;
    }
    Ok(())
}

fn join_remote_path(path: &str, name: &str) -> String {
    let name = name.trim_matches('/');
    let path = normalize_remote_path(path);
    if path == "/" {
        format!("/{name}")
    } else {
        format!("{path}/{name}")
    }
}

fn normalize_remote_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return "/".to_string();
    }
    if trimmed == "." {
        return ".".to_string();
    }
    if trimmed.chars().all(|ch| ch == '/') {
        return "/".to_string();
    }

    let mut normalized = String::new();
    let mut last_slash = false;
    for ch in trimmed.chars() {
        if ch == '/' {
            if !last_slash {
                normalized.push('/');
            }
            last_slash = true;
        } else {
            normalized.push(ch);
            last_slash = false;
        }
    }
    if normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    if normalized.is_empty() {
        "/".to_string()
    } else {
        normalized
    }
}

fn should_skip_dir_entry(name: &str) -> bool {
    name.is_empty() || name == "." || name == ".."
}

async fn resolve_remote_dir_path(sftp: &SftpSession, path: &str) -> String {
    if path.starts_with('/') {
        return normalize_remote_path(path);
    }
    normalize_remote_path(
        &sftp
            .canonicalize(path.to_string())
            .await
            .unwrap_or_else(|_| path.to_string()),
    )
}

fn entry_is_directory(entry: &russh_sftp::client::fs::DirEntry) -> bool {
    entry.metadata().is_dir() || entry.file_type().is_dir()
}

async fn remote_is_directory(sftp: &SftpSession, path: &str) -> Result<bool, String> {
    match sftp.symlink_metadata(path.to_string()).await {
        Ok(metadata) => Ok(metadata.is_dir()),
        Err(error) if sftp_error_is_not_found(&error) => Ok(false),
        Err(_) => match sftp.metadata(path.to_string()).await {
            Ok(metadata) => Ok(metadata.is_dir()),
            Err(error) if sftp_error_is_not_found(&error) => Ok(false),
            Err(error) => Err(error.to_string()),
        },
    }
}

async fn remove_remote_file_entry(sftp: &SftpSession, path: &str) -> Result<(), String> {
    match sftp.remove_file(path.to_string()).await {
        Ok(()) => Ok(()),
        Err(error) if sftp_error_is_not_found(&error) => Ok(()),
        Err(error) => Err(format_delete_error("file", path, &error)),
    }
}

async fn writable_target(sftp: &SftpSession, path: &str) -> Result<String, String> {
    match sftp.symlink_metadata(path.to_string()).await {
        Ok(metadata) if metadata.is_symlink() => sftp
            .canonicalize(path.to_string())
            .await
            .map_err(|e| format!("Could not resolve symlink: {e}")),
        Ok(metadata) if metadata.is_dir() => Err(format!("Remote path is a directory: {path}")),
        Ok(_) => Ok(path.to_string()),
        Err(e) if sftp_error_is_not_found(&e) => Ok(path.to_string()),
        Err(e) => Err(format!("Could not inspect destination: {e}")),
    }
}

async fn write_remote_bytes(sftp: &SftpSession, path: &str, data: &[u8]) -> Result<(), String> {
    let path = writable_target(sftp, path).await?;
    let temp = upload_temp_path(&path);
    let result = async {
        let mut file = open_remote_writable(sftp, &temp).await?;
        write_bytes_and_close(&mut file, data).await
    }
    .await;
    finish_atomic_replace(sftp, &path, &temp, result).await
}

async fn open_remote_writable(sftp: &SftpSession, path: &str) -> Result<SftpFile, String> {
    let mut attrs = FileAttributes::empty();
    attrs.permissions = Some(0o600);
    sftp.open_with_flags_and_attributes(
        path.to_string(),
        OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
        attrs,
    )
    .await
    .map_err(|e| format!("Could not create temporary remote file: {e}"))
}

async fn write_bytes_and_close(file: &mut SftpFile, data: &[u8]) -> Result<(), String> {
    file.write_all(data)
        .await
        .map_err(|error| format!("Could not write remote file: {error}"))?;
    close_remote_file(file).await
}

async fn copy_sftp_file(source: &mut SftpFile, target: &mut SftpFile) -> Result<(), String> {
    let mut buffer = vec![0; TRANSFER_CHUNK_SIZE];
    loop {
        let read_bytes = source
            .read(&mut buffer)
            .await
            .map_err(|error| format!("Could not read remote source file: {error}"))?;
        if read_bytes == 0 {
            break;
        }
        target
            .write_all(&buffer[..read_bytes])
            .await
            .map_err(|error| format!("Could not write remote target file: {error}"))?;
    }
    close_remote_file(target).await
}

async fn copy_local_to_remote(
    local_file: &mut fs::File,
    remote_file: &mut SftpFile,
    total_bytes: u64,
    transferred_bytes: &mut u64,
    progress: &ProgressCallback,
    cancelled: &CancellationCallback,
) -> Result<(), String> {
    let mut buffer = vec![0; TRANSFER_CHUNK_SIZE];
    loop {
        ensure_not_cancelled(cancelled)?;
        let read_bytes = local_file
            .read(&mut buffer)
            .map_err(|error| format!("Could not read local file: {error}"))?;
        if read_bytes == 0 {
            break;
        }
        remote_file
            .write_all(&buffer[..read_bytes])
            .await
            .map_err(|error| format!("Could not write remote file: {error}"))?;
        *transferred_bytes += read_bytes as u64;
        progress(*transferred_bytes, total_bytes, "transferring");
    }
    close_remote_file(remote_file).await
}

async fn close_remote_file(file: &mut SftpFile) -> Result<(), String> {
    file.flush()
        .await
        .map_err(|error| format!("Could not flush remote file: {error}"))?;
    file.shutdown()
        .await
        .map_err(|error| format!("Could not close remote file: {error}"))
}

async fn finish_atomic_replace(
    sftp: &SftpSession,
    dest: &str,
    temp: &str,
    write_result: Result<(), String>,
) -> Result<(), String> {
    if let Err(error) = write_result {
        let _ = sftp.remove_file(temp.to_string()).await;
        return Err(error);
    }
    if let Ok(metadata) = sftp.metadata(dest.to_string()).await {
        let mut attrs = FileAttributes::empty();
        attrs.permissions = metadata.permissions;
        attrs.uid = metadata.uid;
        attrs.gid = metadata.gid;
        if let Err(error) = sftp.set_metadata(temp.to_string(), attrs).await {
            let _ = sftp.remove_file(temp.to_string()).await;
            return Err(format!(
                "Could not preserve file permissions/owner; original preserved: {error}"
            ));
        }
    }
    let backup = crate::file_replace::replace_remote(dest, temp, |from, to| async move {
        sftp.rename(from, to).await.map_err(|e| e.to_string())
    })
    .await?;
    if let Some(backup) = backup {
        let _ = sftp.remove_file(backup).await;
    }
    Ok(())
}

fn upload_temp_path(remote_path: &str) -> String {
    format!(
        "{}.starssh-{}.tmp",
        remote_path,
        uuid::Uuid::new_v4().as_simple()
    )
}

fn format_delete_error(kind: &str, path: &str, error: &impl ToString) -> String {
    let text = error.to_string();
    let lower = text.to_lowercase();
    if lower.contains("permission denied") {
        return format!("Could not delete remote {kind} {path}: Permission denied");
    }
    if lower.contains("failure") {
        return format!(
            "Could not delete remote {kind} {path}: Failure (the {kind} may be in use or not empty)"
        );
    }
    format!("Could not delete remote {kind} {path}: {text}")
}

fn sftp_error_is_not_found(error: &SftpError) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile)
}

fn run_sftp<T, Fut, F>(connection: &ConnectionConfig, operation: F) -> Result<T, String>
where
    F: FnOnce(Arc<SftpSession>) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let params = SshConnectionParams::from(connection);
    sftp_runtime()?.block_on(async move {
        let session = connect_cached(&params).await?;
        if crate::management::in_managed_scope() {
            return operation(Arc::new(open_sftp(&session).await?)).await;
        }
        let sftp = match open_cached_sftp(&params, &session).await {
            Ok(sftp) => sftp,
            Err(first_error) => {
                invalidate_sftp_cache(&params);
                invalidate_cached_session_if_closed(&params, &session).await;
                let session = connect_cached(&params).await?;
                match open_cached_sftp(&params, &session).await {
                    Ok(sftp) => sftp,
                    Err(second_error) => {
                        return Err(format!("{first_error}; retry failed: {second_error}"));
                    }
                }
            }
        };
        let result = operation(sftp).await;
        if result.is_err() {
            invalidate_sftp_cache(&params);
        }
        result
    })
}

pub(crate) async fn open_cached_sftp(
    params: &SshConnectionParams,
    session: &crate::pure_ssh::SharedSshSession,
) -> Result<Arc<SftpSession>, String> {
    // Reserve the channel for this exact SSH link before awaiting the open.
    // If a new handshake replaces the link, a late result can only fill its old cell.
    let owner = Arc::downgrade(session);
    let channel = {
        let mut cache = sftp_session_cache()
            .lock()
            .map_err(|_| "SFTP session cache is unavailable".to_string())?;
        let entry = cache
            .entry(params.cache_key())
            .or_insert_with(|| CachedSftp {
                owner: owner.clone(),
                channel: Arc::default(),
            });
        if !entry.owner.ptr_eq(&owner) {
            entry.owner = owner;
            entry.channel = Arc::default();
        }
        entry.channel.clone()
    };
    channel
        .get_or_try_init(|| async { open_sftp(session).await.map(Arc::new) })
        .await
        .cloned()
}

pub(crate) fn invalidate_sftp_cache(params: &SshConnectionParams) {
    invalidate_sftp_cache_key(&params.cache_key());
}

pub(crate) fn invalidate_sftp_cache_key(cache_key: &str) {
    let _ = sftp_session_cache()
        .lock()
        .ok()
        .and_then(|mut cache| cache.remove(cache_key));
}

fn sftp_session_cache() -> &'static Mutex<HashMap<String, CachedSftp>> {
    SFTP_SESSION_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sftp_runtime() -> Result<&'static Runtime, String> {
    if let Some(runtime) = SFTP_RUNTIME.get() {
        return Ok(runtime);
    }

    let runtime =
        Runtime::new().map_err(|error| format!("Could not start SSH runtime: {error}"))?;
    let _ = SFTP_RUNTIME.set(runtime);
    SFTP_RUNTIME
        .get()
        .ok_or_else(|| "Could not initialize SSH runtime".to_string())
}

fn sort_remote_entries(items: &mut [RemoteFileEntry]) {
    items.sort_by(|left, right| {
        let left_dir = left.kind == "directory";
        let right_dir = right.kind == "directory";
        right_dir
            .cmp(&left_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
}

fn remote_entry_from_sftp(name: String, path: String, metadata: FileAttributes) -> RemoteFileEntry {
    RemoteFileEntry {
        name,
        path,
        kind: file_kind_from_metadata(&metadata),
        size: metadata.size.unwrap_or(0),
        permissions: metadata
            .permissions
            .map(permissions::format_mode)
            .unwrap_or_else(|| "-".into()),
        modified_at: metadata.mtime.map(u64::from),
    }
}

fn file_kind_from_metadata(metadata: &FileAttributes) -> String {
    if metadata.is_dir() {
        return "directory".to_string();
    }
    if metadata.is_regular() {
        return "file".to_string();
    }
    file_kind_from_permissions(metadata.permissions.unwrap_or(0))
}

fn file_kind_from_permissions(permissions: u32) -> String {
    match permissions & 0o170000 {
        0o040000 => "directory",
        0o120000 => "symlink",
        0o100000 => "file",
        _ => "other",
    }
    .to_string()
}
