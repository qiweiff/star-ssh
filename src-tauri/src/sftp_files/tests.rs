use super::{check_disjoint_paths, copy_remote_dir, move_remote_entry, SftpSession};
use std::{fs, process::Stdio};

#[test]
fn overlap_uses_whole_remote_path_components() {
    for (source, target) in [
        ("/src", "/src"),
        ("/src", "/src/nested"),
        ("/src/a", "/src"),
        ("/", "/new"),
    ] {
        assert!(check_disjoint_paths(source, target).is_err());
    }
    assert!(check_disjoint_paths("/src", "/src-copy").is_ok());
    assert!(check_disjoint_paths("/a/src", "/b/src").is_ok());
}

#[test]
#[ignore = "set STAR_SSH_TEST_SFTP_SERVER to the path of an OpenSSH sftp-server executable"]
fn move_and_copy_against_openssh() {
    let server = std::env::var_os("STAR_SSH_TEST_SFTP_SERVER").expect("OpenSSH sftp-server path");
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    fs::create_dir_all(dir.join("source/child")).unwrap();
    fs::write(dir.join("source/child/note"), b"original").unwrap();
    fs::write(dir.join("replacement"), b"replacement").unwrap();
    fs::write(dir.join("target"), b"old").unwrap();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let mut server = tokio::process::Command::new(server);
        // Git for Windows otherwise implements a symlink request by copying the directory.
        #[cfg(windows)]
        server.env("MSYS", "winsymlinks:sys");
        let mut child = server
            .current_dir(dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let transport = tokio::io::join(child.stdout.take().unwrap(), child.stdin.take().unwrap());
        let sftp = SftpSession::new(transport)
            .await
            .expect("start OpenSSH sftp-server with its runtime libraries on PATH");

        assert!(move_remote_entry(&sftp, "replacement", "target", false)
            .await
            .is_err());
        assert_eq!(fs::read(dir.join("target")).unwrap(), b"old");
        assert_eq!(
            move_remote_entry(&sftp, "replacement", "target", true)
                .await
                .unwrap(),
            None
        );
        assert!(move_remote_entry(&sftp, "replacement", "target", true)
            .await
            .is_err());
        assert_eq!(fs::read(dir.join("target")).unwrap(), b"replacement");
        assert!(!dir.join("replacement").exists());

        copy_remote_dir(&sftp, "source", "source-copy", false)
            .await
            .unwrap();
        assert_eq!(
            fs::read(dir.join("source-copy/child/note")).unwrap(),
            b"original"
        );
        assert!(
            copy_remote_dir(&sftp, "source", "source/child/nested", false)
                .await
                .is_err()
        );
        assert!(!dir.join("source/child/nested").exists());
        // OpenSSH's SYMLINK packet takes the target followed by the link name.
        sftp.symlink("source/child", "alias").await.unwrap();
        assert!(sftp.symlink_metadata("alias").await.unwrap().is_symlink());
        assert!(copy_remote_dir(&sftp, "source", "alias/nested", false)
            .await
            .is_err());
        assert!(copy_remote_dir(&sftp, "source", "alias", true)
            .await
            .is_err());
        assert!(!dir.join("source/child/nested").exists());
        assert_eq!(fs::read_dir(dir.join("source/child")).unwrap().count(), 1);

        fs::create_dir(dir.join("merge")).unwrap();
        sftp.symlink("../source/child", "merge/child")
            .await
            .unwrap();
        assert!(copy_remote_dir(&sftp, "source", "merge", true)
            .await
            .is_err());
        assert_eq!(
            fs::read(dir.join("source/child/note")).unwrap(),
            b"original"
        );

        fs::write(dir.join("source-copy/extra"), b"displaced").unwrap();
        assert_eq!(
            move_remote_entry(&sftp, "source", "source-copy", true)
                .await
                .unwrap(),
            None
        );
        assert!(!dir.join("source").exists());
        assert!(!dir.join("source-copy/extra").exists());
        assert_eq!(
            fs::read(dir.join("source-copy/child/note")).unwrap(),
            b"original"
        );
        assert!(!fs::read_dir(dir).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".bak")));
        sftp.close().await.unwrap();
    });
}
