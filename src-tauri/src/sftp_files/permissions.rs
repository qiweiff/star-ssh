use super::{run_sftp, should_skip_dir_entry};
use crate::models::{ConnectionConfig, FileChmodRequest, RemoteFileOwner, RemoteFilePermissions};
use russh_sftp::{client::SftpSession, protocol::FileAttributes};
use std::collections::HashSet;

pub(super) fn format_mode(mode: u32) -> String {
    format!("{:03o}", mode & 0o7777)
}

fn parse_mode(value: &str) -> Result<u32, String> {
    if (1..=4).contains(&value.len()) && value.bytes().all(|digit| (b'0'..=b'7').contains(&digit)) {
        return u32::from_str_radix(value, 8).map_err(|error| error.to_string());
    }
    Err("请输入最多四位的八进制权限值".into())
}

fn passwd_owners(passwd: &[u8]) -> Vec<RemoteFileOwner> {
    let mut seen = HashSet::new();
    let mut owners = String::from_utf8_lossy(passwd)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split(':');
            let name = fields.next()?;
            let uid = fields.nth(1)?.parse().ok()?;
            (!name.is_empty() && seen.insert(uid)).then(|| RemoteFileOwner {
                uid,
                name: name.into(),
            })
        })
        .collect::<Vec<_>>();
    owners.sort_by(|a, b| a.name.cmp(&b.name));
    owners
}

pub(crate) fn file_permissions(
    connection: &ConnectionConfig,
    path: &str,
) -> Result<RemoteFilePermissions, String> {
    run_sftp(connection, |sftp| async move {
        let metadata = sftp
            .metadata(path)
            .await
            .map_err(|e| format!("无法读取 {path} 的权限：{e}"))?;
        let mode = metadata.permissions.ok_or("服务器未返回此文件的权限")?;
        // An SFTP-only account may see numeric ownership without access to the account list.
        let owners = match sftp.read("/etc/passwd").await {
            Ok(passwd) => passwd_owners(&passwd),
            Err(_) => Vec::new(),
        };
        Ok(RemoteFilePermissions {
            permissions: format_mode(mode),
            owner_uid: metadata.uid,
            owners,
        })
    })
}

pub(crate) fn file_chmod(request: &FileChmodRequest) -> Result<(), String> {
    let mode = parse_mode(request.permissions.trim())?;
    run_sftp(&request.connection, |sftp| async move {
        update_permissions(
            &sftp,
            &request.path,
            mode,
            request.owner_uid,
            request.recursive,
        )
        .await
    })
}

async fn set_entry_permissions(
    sftp: &SftpSession,
    path: &str,
    metadata: &FileAttributes,
    mode: u32,
    owner_uid: Option<u32>,
) -> Result<bool, String> {
    let new_owner = owner_uid.filter(|uid| Some(*uid) != metadata.uid);
    if let Some(uid) = new_owner {
        // SFTP v3 sends UID and GID together. Keep the entry's own group on recursive changes.
        let gid = metadata
            .gid
            .ok_or_else(|| format!("无法读取 {path} 的用户组"))?;
        let mut ownership = FileAttributes::empty();
        ownership.uid = Some(uid);
        ownership.gid = Some(gid);
        sftp.set_metadata(path, ownership)
            .await
            .map_err(|e| format!("无法更改 {path} 的所有者：{e}"))?;
    }
    if new_owner.is_none() && metadata.permissions.map(|bits| bits & 0o7777) == Some(mode) {
        return Ok(false);
    }
    // Changing the owner can clear setuid/setgid, so write the requested mode afterwards.
    let mut attrs = FileAttributes::empty();
    attrs.permissions = Some(mode);
    sftp.set_metadata(path, attrs).await.map_err(|e| {
        if new_owner.is_some() {
            format!("{path} 的所有者已更改，但权限更新失败：{e}")
        } else {
            format!("无法更改 {path} 的权限：{e}")
        }
    })?;
    Ok(true)
}

async fn update_permissions(
    sftp: &SftpSession,
    path: &str,
    mode: u32,
    owner_uid: Option<u32>,
    recursive: bool,
) -> Result<(), String> {
    if path.is_empty() {
        return Err("请选择要修改权限的文件或目录".into());
    }
    if !recursive {
        let metadata = sftp
            .metadata(path)
            .await
            .map_err(|e| format!("无法读取 {path}：{e}"))?;
        return set_entry_permissions(sftp, path, &metadata, mode, owner_uid)
            .await
            .map(|_| ());
    }

    let root = path.trim_end_matches('/');
    let root = if root.is_empty() { "/" } else { root };
    let mut stack = vec![(root.to_owned(), false)];
    let mut changed = 0;
    // Update directories after their contents so a restrictive mode cannot cut off traversal.
    let result: Result<(), String> = async {
        while let Some((path, visited)) = stack.pop() {
            let metadata = sftp
                .symlink_metadata(&path)
                .await
                .map_err(|e| format!("无法读取 {path}：{e}"))?;
            if path == root && !metadata.is_dir() {
                return Err("只有目录可以递归应用权限".into());
            }
            if metadata.permissions.is_none() {
                return Err(format!("服务器未返回 {path} 的文件类型和权限"));
            }
            if metadata.is_symlink() {
                continue;
            }
            if metadata.is_dir() && !visited {
                let entries = sftp
                    .read_dir(&path)
                    .await
                    .map_err(|e| format!("无法读取目录 {path}：{e}"))?;
                stack.push((path.clone(), true));
                for entry in entries {
                    let name = entry.file_name();
                    if !should_skip_dir_entry(&name) && !name.contains('/') {
                        stack.push((format!("{}/{name}", path.trim_end_matches('/')), false));
                    }
                }
            } else if set_entry_permissions(sftp, &path, &metadata, mode, owner_uid).await? {
                changed += 1;
            }
        }
        Ok(())
    }
    .await;
    result.map_err(|error| format!("已更改 {changed} 项。{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    #[test]
    fn modes_keep_special_bits_and_exclude_the_file_type() {
        for (bits, text) in [
            (0o100000, "000"),
            (0o100644, "644"),
            (0o041775, "1775"),
            (0o106755, "6755"),
        ] {
            assert_eq!(format_mode(bits), text);
            assert_eq!(parse_mode(text), Ok(bits & 0o7777));
        }
        assert_eq!(parse_mode("77"), Ok(0o77));
        for invalid in ["", "888", "+755", "100644"] {
            assert!(parse_mode(invalid).is_err());
        }
    }

    #[test]
    #[ignore = "set STAR_SSH_TEST_POSIX_SFTP_SERVER to an OpenSSH sftp-server executable"]
    fn changes_modes_and_owners_without_following_links_in_a_tree() {
        let executable = std::env::var_os("STAR_SSH_TEST_POSIX_SFTP_SERVER").unwrap();
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let mut child = tokio::process::Command::new(executable)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let transport =
                tokio::io::join(child.stdout.take().unwrap(), child.stdin.take().unwrap());
            let sftp = SftpSession::new(transport).await.unwrap();
            let temp = format!("/tmp/starssh-permissions-{}", uuid::Uuid::new_v4());
            let dir = format!("{temp}/dir");
            let nested = format!("{dir}/nested");
            let file = format!("{nested}/file");
            let outside = format!("{temp}/outside");
            let link = format!("{dir}/link");
            for path in [&temp, &dir, &nested] {
                sftp.create_dir(path).await.unwrap();
            }
            for path in [&file, &outside] {
                let mut handle = sftp.create(path).await.unwrap();
                super::super::close_remote_file(&mut handle).await.unwrap();
            }
            sftp.symlink(&outside, &link).await.unwrap();

            let original = sftp.metadata(&file).await.unwrap();
            update_permissions(&sftp, &outside, 0o600, None, false)
                .await
                .unwrap();
            update_permissions(&sftp, &dir, 0o700, None, false)
                .await
                .unwrap();
            assert_eq!(
                sftp.metadata(&file).await.unwrap().permissions,
                original.permissions
            );
            assert!(update_permissions(&sftp, &link, 0o777, None, true)
                .await
                .is_err());
            assert!(update_permissions(&sftp, &file, 0o777, None, true)
                .await
                .is_err());

            let new_owner = (original.uid == Some(0)).then_some(1000);
            update_permissions(&sftp, &dir, 0o2750, new_owner, true)
                .await
                .unwrap();
            for path in [&dir, &nested, &file] {
                let attrs = sftp.metadata(path).await.unwrap();
                assert_eq!(format_mode(attrs.permissions.unwrap()), "2750");
                assert_eq!(attrs.uid, new_owner.or(original.uid));
                assert_eq!(attrs.gid, original.gid);
            }
            let target = sftp.metadata(&outside).await.unwrap();
            assert_eq!(format_mode(target.permissions.unwrap()), "600");
            assert_eq!(target.uid, original.uid);
            super::super::remove_remote_dir_recursive(&sftp, &temp)
                .await
                .unwrap();
        });
    }
}
