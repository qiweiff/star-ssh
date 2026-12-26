use super::{
    adapters::InstallRequest,
    cache_dir,
    package::{digest, PackageSource},
};
use crate::{
    helper_transfer::{
        chmod_remote_file, ensure_remote_dir, run_helper_json, write_remote_file_with_progress,
    },
    models::ConnectionConfig,
    pure_ssh::{
        connect_cached, invalidate_cached_session_if_closed, open_sftp, SshClient,
        SshConnectionParams,
    },
    remote_data::DATA_DIR_UPDATES,
};
use russh::client::Handle;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use serde_json::Value;
use std::{future::Future, path::Path};
use tauri::{ipc::Channel, AppHandle};

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub(crate) enum InstallProgress {
    Downloading {
        percent: Option<u8>,
    },
    Verifying,
    Custom {
        label: &'static str,
        percent: Option<u8>,
    },
    PreparingServer,
    Uploading {
        percent: u8,
    },
    Installing,
}

pub(crate) type ReportProgress<'a> = &'a (dyn Fn(InstallProgress) + Sync);

// Percentages belong to a single transfer. Its last write can still fail on flush.
pub(super) fn transfer_progress(
    total: Option<u64>,
    mut report: impl FnMut(u8),
) -> impl FnMut(usize) {
    let mut previous = 0;
    move |bytes| {
        if let Some(size) = total.filter(|size| *size > 0) {
            let percent = (bytes as u64 * 100 / size).min(99) as u8;
            if percent > previous {
                previous = percent;
                report(percent);
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn app_store_install(
    app: AppHandle,
    connection: ConnectionConfig,
    request: InstallRequest,
    progress: Channel<InstallProgress>,
) -> Result<Value, String> {
    let report = |event| {
        let _ = progress.send(event);
    };
    let dir = cache_dir(&app)?;
    let source = request.source(&app, &dir).await?;
    let data = prepare_package(source, &report).await?;
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let result = deploy(&session, &dir, request, &data, &report).await;
    invalidate_cached_session_if_closed(&params, &session).await;
    result
}

pub(super) async fn prepare_package(
    source: PackageSource,
    report: ReportProgress<'_>,
) -> Result<Vec<u8>, String> {
    let data = source.load(report).await?;
    report(InstallProgress::PreparingServer);
    Ok(data)
}

pub(super) async fn deploy(
    session: &Handle<SshClient>,
    dir: &Path,
    request: InstallRequest,
    data: &[u8],
    report: ReportProgress<'_>,
) -> Result<Value, String> {
    let hash = digest(data);
    let _guard = DATA_DIR_UPDATES.lock().await;
    let plan = request.prepare(session, dir, &hash).await?;
    let sftp = open_sftp(session).await?;
    if let Some(directory) = plan.ensure_dir {
        ensure_remote_dir(&sftp, directory).await;
    }
    transfer_and_install(&sftp, &plan.path, data, report, async {
        let value = run_helper_json(session, &plan.command, plan.timeout).await?;
        request.status(value)
    })
    .await
}

// The helper removes successful uploads. Also clean up partial writes and
// installation failures, preserving the original error if the session closed.
async fn transfer_and_install<T>(
    sftp: &SftpSession,
    path: &str,
    data: &[u8],
    report: ReportProgress<'_>,
    install: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let result = async {
        report(InstallProgress::Uploading { percent: 0 });
        let progress = transfer_progress(Some(data.len() as u64), |percent| {
            report(InstallProgress::Uploading { percent });
        });
        write_remote_file_with_progress(sftp, path, data, progress).await?;
        chmod_remote_file(sftp, path, 0o600).await?;
        report(InstallProgress::Installing);
        install.await
    }
    .await;
    if result.is_err() {
        let _ = sftp.remove_file(path.to_owned()).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // A third, test-only package source. The adapter only verifies its bytes.
    async fn demo_source(data: Vec<u8>, expected: String, known_length: bool) -> PackageSource {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}/demo", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            stream.read(&mut request).await.unwrap();
            let mut header = String::from("HTTP/1.1 200 OK\r\nConnection: close\r\n");
            if known_length {
                header.push_str(&format!("Content-Length: {}\r\n", data.len()));
            }
            stream
                .write_all(format!("{header}\r\n").as_bytes())
                .await
                .unwrap();
            stream.write_all(&data).await.unwrap();
            stream.shutdown().await.unwrap();
        });
        PackageSource::Remote {
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            url,
            limit: 1024 * 1024,
            check: Some(Box::new(move |data, _| {
                if digest(&data) != expected {
                    return Err("bad package".into());
                }
                Ok(data)
            })),
        }
    }

    #[tokio::test]
    async fn another_package_inherits_progress_and_stops_before_ssh_on_failure() {
        use InstallProgress::*;
        let events = Mutex::new(Vec::new());
        let report = |event| events.lock().unwrap().push(event);
        let data = b"demo".to_vec();
        let source = demo_source(data.clone(), digest(&data), true).await;
        assert_eq!(prepare_package(source, &report).await.unwrap(), data);
        {
            let mut steps = events.lock().unwrap();
            assert_eq!(steps.first(), Some(&Downloading { percent: None }));
            assert!(steps.ends_with(&[
                Downloading { percent: Some(99) },
                Verifying,
                PreparingServer
            ]));
            steps.clear();
        }
        let bad = demo_source(data, digest(b"other"), false).await;
        assert_eq!(
            prepare_package(bad, &report).await.unwrap_err(),
            "bad package"
        );
        assert_eq!(
            *events.lock().unwrap(),
            [Downloading { percent: None }, Verifying]
        );
    }

    #[tokio::test]
    async fn cached_and_bundled_packages_skip_the_download() {
        use InstallProgress::*;
        let events = Mutex::new(Vec::new());
        let report = |event| events.lock().unwrap().push(event);
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("package.zip");
        let data = b"cached".to_vec();
        std::fs::write(&cache, &data).unwrap();
        let source = PackageSource::Pinned {
            url: String::new(),
            sha256: digest(&data),
            cache,
        };
        assert_eq!(prepare_package(source, &report).await.unwrap(), data);
        assert_eq!(*events.lock().unwrap(), [Verifying, PreparingServer]);
        events.lock().unwrap().clear();
        prepare_package(PackageSource::Ready(data), &report)
            .await
            .unwrap();
        assert_eq!(*events.lock().unwrap(), [PreparingServer]);
    }

    #[test]
    fn reports_whole_percentages_only_when_a_length_is_known() {
        for total in [None, Some(0), Some(1_000)] {
            let mut values = Vec::new();
            [0, 9, 10, 18, 500, 501, 990, 1_000]
                .into_iter()
                .for_each(transfer_progress(total, |p| values.push(p)));
            if total == Some(1_000) {
                assert_eq!(values, [1, 50, 99]);
            } else {
                assert!(values.is_empty());
            }
        }
    }

    #[tokio::test]
    #[ignore = "set STAR_SSH_TEST_POSIX_SFTP_SERVER to an OpenSSH sftp-server executable"]
    async fn upload_reports_installing_only_after_a_successful_transfer() {
        use std::process::Stdio;

        let server = std::env::var_os("STAR_SSH_TEST_POSIX_SFTP_SERVER").unwrap();
        let mut child = tokio::process::Command::new(server)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let transport = tokio::io::join(child.stdout.take().unwrap(), child.stdin.take().unwrap());
        let sftp = SftpSession::new(transport).await.unwrap();
        let path = format!("/tmp/starssh-package-{}", uuid::Uuid::new_v4());
        let events = Mutex::new(Vec::new());
        let report = |event| events.lock().unwrap().push(event);
        let payload = vec![42; 1024 * 1024];
        let source = demo_source(payload.clone(), digest(&payload), true).await;
        let data = prepare_package(source, &report).await.unwrap();
        transfer_and_install(&sftp, &path, &data, &report, async { Ok(()) })
            .await
            .unwrap();
        let copy = sftp.read(&path).await.unwrap();
        sftp.remove_file(&path).await.unwrap();
        assert_eq!(copy, payload);
        {
            let mut steps = events.lock().unwrap();
            assert_eq!(
                steps.first(),
                Some(&InstallProgress::Downloading { percent: None })
            );
            assert!(steps.windows(3).any(|window| window
                == [
                    InstallProgress::Verifying,
                    InstallProgress::PreparingServer,
                    InstallProgress::Uploading { percent: 0 },
                ]));
            assert!(steps.contains(&InstallProgress::Uploading { percent: 50 }));
            assert_eq!(steps.last(), Some(&InstallProgress::Installing));
            steps.clear();
        }
        assert!(
            transfer_and_install(&sftp, &format!("{path}/missing"), &data, &report, async {
                Ok(())
            })
            .await
            .is_err()
        );
        assert!(!events
            .lock()
            .unwrap()
            .contains(&InstallProgress::Installing));
        let failed = transfer_and_install(&sftp, &path, &data, &report, async {
            Err::<(), _>("helper failed".to_string())
        })
        .await;
        assert_eq!(failed.unwrap_err(), "helper failed");
        assert!(!sftp.try_exists(&path).await.unwrap());
    }
}
