//! Opt-in download and loopback tests. CI runs with --include-ignored, so
//! external downloads and real installations also require explicit opt-in.
use super::*;
use super::{
    adapters::InstallRequest,
    install::{deploy, prepare_package, InstallProgress},
    package::PackageSource,
};
use crate::helper_transfer::install_helper_with_session;
use crate::pure_ssh::exec_command;
use crate::site_certs::nginx_sources::{bundled_version, Choice, Source};
use russh::{
    client,
    keys::{decode_secret_key, PrivateKeyWithHashAlg},
};
use std::{env, fs, path::Path, sync::Arc};

fn xray_releases(listing: &Value) -> &[Value] {
    listing["apps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|app| app["id"] == "xray")
        .unwrap()["releases"]
        .as_array()
        .unwrap()
}

#[tokio::test]
#[ignore = "downloads the signed catalog's pinned Xray package from GitHub without executing it"]
async fn signed_package_cache() {
    if env::var("STARSSH_STORE_TEST_DOWNLOAD").as_deref() != Ok("1") {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let doc = serde_json::to_value(catalog::local(dir).unwrap()).unwrap();
    let version = xray_releases(&doc)[0]["version"].as_str().unwrap();
    let source = || {
        catalog::package(
            dir,
            "xray",
            doc["revision"].as_u64().unwrap(),
            version,
            "amd64",
        )
        .unwrap()
    };
    let events = std::sync::Mutex::new(Vec::new());
    let report = |event| events.lock().unwrap().push(event);
    let package = prepare_package(source(), &report).await.unwrap();
    {
        let mut steps = events.lock().unwrap();
        assert_eq!(
            steps.first(),
            Some(&InstallProgress::Downloading { percent: None })
        );
        assert!(steps.ends_with(&[InstallProgress::Verifying, InstallProgress::PreparingServer]));
        steps.clear();
    }
    let cached = prepare_package(source(), &report).await.unwrap();
    assert!(package == cached);
    assert_eq!(
        *events.lock().unwrap(),
        [InstallProgress::Verifying, InstallProgress::PreparingServer]
    );
}

// Requires a disposable systemd Linux guest, one-use client key and pinned host key.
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
    let releases = xray_releases(&listing);
    assert!(releases.len() >= 2);
    install_helper_with_session(&session).await.unwrap();
    let events = std::sync::Mutex::new(Vec::new());
    let report = |event| events.lock().unwrap().push(event);
    let run = |action| {
        let target = match action {
            Action::Status | Action::Uninstall => "xray",
            _ => "xray xray",
        };
        execute(&session, target, action)
    };
    let state = run(Action::Status).await.unwrap();
    assert!(state["blocked"].is_null(), "{state}");
    let arch = state["arch"].as_str().unwrap().to_string();
    let install = |index: usize, expected: &str| {
        let version = releases[index]["version"].as_str().unwrap();
        let revision = listing["revision"].as_u64().unwrap();
        let source = catalog::package(dir, "xray", revision, version, &arch).unwrap();
        let request = InstallRequest::Catalog {
            id: "xray".into(),
            expected: expected.into(),
            version: version.into(),
            revision,
            arch: arch.clone(),
        };
        let session = &session;
        let report = &report;
        async move {
            let data = prepare_package(source, report).await?;
            deploy(session, dir, request, &data, report).await
        }
    };
    install(1, "@stopped").await.unwrap();
    {
        let steps = events.lock().unwrap();
        assert!(steps.contains(&InstallProgress::Downloading { percent: None }));
        assert!(steps.contains(&InstallProgress::Verifying));
        assert!(steps.contains(&InstallProgress::Uploading { percent: 99 }));
        assert_eq!(steps.last(), Some(&InstallProgress::Installing));
    }
    assert!(run(Action::Start).await.is_err());
    let config = r#"{"inbounds":[],"outbounds":[{"protocol":"freedom"}]}"#;
    let expected = run(Action::Read).await.unwrap()["revision"]
        .as_str()
        .unwrap()
        .to_owned();
    run(Action::Apply {
        expected: expected.clone(),
        text: config.into(),
    })
    .await
    .unwrap();
    assert!(run(Action::Apply {
        expected,
        text: config.into()
    })
    .await
    .is_err());
    let expected = run(Action::Read).await.unwrap()["revision"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(run(Action::Apply {
        expected,
        text: r#"{"outbounds":[{"protocol":"invalid-for-test"}]}"#.into()
    })
    .await
    .is_err());
    assert_eq!(run(Action::Read).await.unwrap()["text"], config);
    run(Action::Start).await.unwrap();
    let before = run(Action::Read).await.unwrap();
    let expected = before["revision"].as_str().unwrap().to_owned();
    run(Action::Validate {
        expected: expected.clone(),
        text: config.into(),
    })
    .await
    .unwrap();
    run(Action::Apply {
        expected,
        text: config.into(),
    })
    .await
    .unwrap();
    assert_eq!(run(Action::Status).await.unwrap()["state"], "running");
    run(Action::Enable).await.unwrap();
    let old = releases[1]["version"].as_str().unwrap();
    assert!(install(0, &format!("{old}@stopped")).await.is_err());
    install(0, &format!("{old}@running")).await.unwrap();
    let status = run(Action::Status).await.unwrap();
    assert_eq!(status["version"], releases[0]["version"]);
    assert_eq!(status["state"], "running");
    assert_eq!(status["services"]["xray"]["boot"], true);
    assert!(run(Action::Logs).await.unwrap()["text"]
        .as_str()
        .is_some_and(|s| !s.is_empty()));
    assert!(run(Action::Uninstall).await.is_err());
    run(Action::Disable).await.unwrap();
    run(Action::Stop).await.unwrap();
    run(Action::Uninstall).await.unwrap();
    assert_eq!(
        run(Action::Status).await.unwrap()["services"]["xray"]["configured"],
        true
    );
    events.lock().unwrap().clear();
    install(0, "@stopped").await.unwrap();
    assert_eq!(
        events.lock().unwrap().first(),
        Some(&InstallProgress::Verifying)
    );
    assert_eq!(run(Action::Read).await.unwrap()["text"], config);
    run(Action::Uninstall).await.unwrap();
    eprintln!("Signed catalog, SFTP, Xray install, config validation, start, live upgrade, logs, boot, stop, uninstall and reinstall passed");
    let nginx = |cmd: &str| {
        let args = format!("site-certs nginx {cmd} --json");
        let handle = &session;
        async move { run_helper_json(handle, &args, TIMEOUT).await.unwrap() }
    };
    let before = nginx("status").await;
    assert_eq!(before["installed"], false);
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("resources/nginx-linux-{arch}"));
    let request = InstallRequest::Nginx {
        target: serde_json::from_value(before["target"].clone()).unwrap(),
        choice: Choice {
            source: Source::Bundled,
            version: bundled_version().expect("test needs bundled Nginx"),
            id: String::new(),
        },
    };
    events.lock().unwrap().clear();
    let data = prepare_package(PackageSource::Ready(fs::read(file).unwrap()), &report)
        .await
        .unwrap();
    let status = deploy(&session, dir, request, &data, &report)
        .await
        .unwrap();
    assert_eq!(
        events.lock().unwrap().first(),
        Some(&InstallProgress::PreparingServer)
    );
    assert_eq!(
        events.lock().unwrap().last(),
        Some(&InstallProgress::Installing)
    );
    assert_eq!(status["installed"], true);
    assert_eq!(nginx("start").await["running"], true);
    assert_eq!(nginx("status").await["running"], true);
    assert_eq!(nginx("stop").await["running"], false);
    assert_eq!(nginx("uninstall").await["installed"], false);
    eprintln!("Nginx SFTP, install, start, status, stop and uninstall passed");
}
