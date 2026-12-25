//! Optional loopback test. Requires an isolated, empty systemd Linux guest,
//! a one-use client key and a pinned host key. Never use a saved connection.
use super::*;
use crate::helper_transfer::{ensure_remote_dir, install_helper_with_session};
use crate::pure_ssh::exec_command;
use crate::site_certs::{
    nginx::{REMOTE_NGINX_UPLOAD_PATH, REMOTE_SITE_CERTS_DIR},
    nginx_sources::bundled_version,
};
use russh::{
    client,
    keys::{decode_secret_key, PrivateKeyWithHashAlg},
};
use std::{env, fs, sync::Arc};

#[tokio::test]
#[ignore = "requires an explicitly provisioned local disposable SSH server"]
async fn signed_catalog_to_linux() {
    let Ok(port) = env::var("STARSSH_STORE_TEST_PORT") else {
        return;
    };
    let pinned = env::var("STARSSH_STORE_TEST_HOST_KEY").unwrap();
    let key = fs::read_to_string(env::var("STARSSH_STORE_TEST_CLIENT_KEY").unwrap()).unwrap();
    let mut session = client::connect(
        Arc::new(client::Config::default()),
        ("127.0.0.1", port.parse::<u16>().unwrap()),
        SshClient::for_service(pinned),
    )
    .await
    .unwrap();
    let identity =
        PrivateKeyWithHashAlg::new(Arc::new(decode_secret_key(&key, None).unwrap()), None);
    assert!(session
        .authenticate_publickey("root", identity)
        .await
        .unwrap()
        .success());
    let guard=exec_command(&session,"test -f /run/starssh-store-disposable && test ! -e /var/lib/star-ssh && test ! -e /etc/systemd/system/star-ssh-xray.service && test ! -e /etc/systemd/system/star-ssh-nginx.service",TIMEOUT).await.unwrap();
    assert_eq!(
        guard.exit_status,
        Some(0),
        "fresh disposable guest required"
    );
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let listing = serde_json::to_value(catalog::listing(dir, true).await.unwrap()).unwrap();
    assert!(listing["warning"].is_null(), "{listing}");
    let releases = listing["apps"][1]["releases"].as_array().unwrap();
    assert!(releases.len() >= 2);
    install_helper_with_session(&session).await.unwrap();
    let state = execute(&session, dir, Action::Status).await.unwrap();
    assert!(state["blocked"].is_null(), "{state}");
    let arch = state["arch"].as_str().unwrap().to_string();
    let install = |index: usize, expected: &str| Action::Install {
        expected: expected.into(),
        version: releases[index]["version"].as_str().unwrap().into(),
        revision: listing["revision"].as_u64().unwrap(),
        arch: arch.clone(),
    };
    let run = |action| execute(&session, dir, action);
    run(install(1, "@stopped")).await.unwrap();
    assert!(run(Action::Start).await.is_err());
    let config = r#"{"inbounds":[],"outbounds":[{"protocol":"freedom"}]}"#;
    run(Action::Config {
        text: config.into(),
    })
    .await
    .unwrap();
    assert!(run(Action::Config {
        text: r#"{"outbounds":[{"protocol":"invalid-for-test"}]}"#.into()
    })
    .await
    .is_err());
    assert_eq!(run(Action::Read).await.unwrap()["text"], config);
    run(Action::Start).await.unwrap();
    run(Action::Enable).await.unwrap();
    let old = releases[1]["version"].as_str().unwrap();
    assert!(run(install(0, &format!("{old}@stopped"))).await.is_err());
    run(install(0, &format!("{old}@running"))).await.unwrap();
    let status = run(Action::Status).await.unwrap();
    assert_eq!(status["version"], releases[0]["version"]);
    assert_eq!(status["state"], "running");
    assert_eq!(status["boot"], true);
    assert!(run(Action::Logs).await.unwrap()["text"]
        .as_str()
        .is_some_and(|s| !s.is_empty()));
    assert!(run(Action::Uninstall).await.is_err());
    run(Action::Disable).await.unwrap();
    run(Action::Stop).await.unwrap();
    run(Action::Uninstall).await.unwrap();
    assert_eq!(run(Action::Status).await.unwrap()["configured"], true);
    run(install(0, "@stopped")).await.unwrap();
    assert_eq!(run(Action::Read).await.unwrap()["text"], config);
    run(Action::Uninstall).await.unwrap();
    eprintln!("Signed catalog, SFTP, Xray install, config validation, start, live upgrade, logs, boot, stop, uninstall and reinstall passed");
    let nginx = |cmd: &str| {
        let args = format!("site-certs nginx {cmd} --json");
        let handle = &session;
        async move { run_helper_json(handle, &args, TIMEOUT).await.unwrap() }
    };
    assert_eq!(nginx("status").await["installed"], false);
    let name = format!(
        "{REMOTE_NGINX_UPLOAD_PATH}-{}",
        uuid::Uuid::new_v4().simple()
    );
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("resources/nginx-linux-{arch}"));
    let data = fs::read(file).unwrap();
    let sftp = open_sftp(&session).await.unwrap();
    ensure_remote_dir(&sftp, REMOTE_SITE_CERTS_DIR).await;
    write_remote_file(&sftp, &name, &data).await.unwrap();
    let digest = hex::encode(ring::digest::digest(&ring::digest::SHA256, &data));
    let v = bundled_version().expect("test needs bundled Nginx");
    let status = nginx(&format!(
        "install --nginx-bin {name} --source bundled --version {v} --sha256 {digest}"
    ))
    .await;
    assert_eq!(status["installed"], true);
    assert_eq!(nginx("start").await["running"], true);
    assert_eq!(nginx("status").await["running"], true);
    assert_eq!(nginx("stop").await["running"], false);
    assert_eq!(nginx("uninstall").await["installed"], false);
    eprintln!("Nginx SFTP, install, start, status, stop and uninstall passed");
}
