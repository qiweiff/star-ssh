use super::*;
use std::cell::RefCell;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

#[tokio::test]
#[ignore = "downloads both public installers when STARSSH_TEST_UPDATER_PUBLIC_KEY is set"]
async fn resume_signed_release_from_github() {
    use crate::app_update::{fetch_manifest, github_client, parse_update};
    use std::io::Write;
    use tauri_plugin_updater::UpdaterExt;

    let Ok(key) = std::env::var("STARSSH_TEST_UPDATER_PUBLIC_KEY") else {
        return;
    };
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../../tauri.conf.json")).unwrap();
    context.config_mut().plugins = serde_json::from_value(config["plugins"].clone()).unwrap();
    context.package_info_mut().version = semver::Version::new(0, 0, 0);
    let app = tauri::test::mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)
        .unwrap();
    let client = github_client().unwrap();
    let manifest = fetch_manifest(&client).await.unwrap().unwrap();
    let version = manifest["version"].as_str().unwrap();
    for (target, suffix) in [
        ("windows-x86_64", "x64-setup.exe"),
        ("linux-x86_64", "amd64.deb"),
    ] {
        let update = parse_update(
            app.updater_builder().target(target),
            manifest.clone(),
            key.trim(),
            version,
            suffix,
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("update.bin");
        let url = update.download_url.as_str();
        let mut partial = Partial::open(&cache, url, &update.signature);
        let mut response = client
            .get(url)
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|err| err.without_url())
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let size = response.content_length().unwrap();
        let mut file = partial.output(&response).ok().unwrap();
        let mut remaining = (size * 76).div_ceil(100) as usize;
        while remaining > 0 {
            let chunk = response
                .chunk()
                .await
                .map_err(|err| err.without_url())
                .unwrap()
                .unwrap();
            let n = remaining.min(chunk.len());
            file.write_all(&chunk[..n]).unwrap();
            remaining -= n;
        }
        drop((file, response, partial));
        let events = RefCell::new(Vec::new());
        let path = installer(&client, &update, &cache, &|e| events.borrow_mut().push(e))
            .await
            .unwrap();
        let events = events.into_inner();
        assert_eq!(events[0].percent, 76);
        assert!(events.iter().all(|e| e.percent >= 76));
        assert!(events.iter().any(|e| e.percent > 76 && e.resumed));
        let bytes = fs::read(path).unwrap();
        assert_eq!(bytes.len() as u64, size);
        update.verify(&bytes).unwrap();
        println!("{target} v{version} resumed at 76%, verified {size} bytes");
    }
}

fn local_client() -> Client {
    Client::builder().no_proxy().build().unwrap()
}

async fn request(listener: &TcpListener) -> (TcpStream, String) {
    let (mut socket, _) = tokio::time::timeout(Duration::from_secs(12), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let mut reader = BufReader::new(&mut socket);
    let mut headers = String::new();
    while !headers.ends_with("\r\n\r\n") {
        assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
    }
    (socket, headers.to_ascii_lowercase())
}

async fn server(responses: Vec<String>) -> (String, JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/package", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let mut requests = vec![];
        for response in responses {
            let (mut socket, headers) = request(&listener).await;
            requests.push(headers);
            socket.write_all(response.as_bytes()).await.unwrap();
            socket.shutdown().await.unwrap();
        }
        requests
    });
    (url, task)
}

fn reply(code: u16, headers: &str, body: &str) -> String {
    format!("HTTP/1.1 {code} Test\r\nConnection: close\r\n{headers}\r\n\r\n{body}")
}

fn first() -> String {
    reply(
        200,
        "Content-Length: 100\r\nETag: \"package\"",
        &"A".repeat(76),
    )
}

fn suffix() -> String {
    reply(
        206,
        "Content-Range: bytes 76-99/100\r\nContent-Length: 24\r\nETag: \"package\"",
        &"B".repeat(24),
    )
}

fn check_range(request: &str) {
    assert!(request.contains("\r\nrange: bytes=76-\r\n"), "{request}");
    assert!(request.contains("\r\nif-range: \"package\"\r\n"));
    assert!(request.contains("\r\naccept-encoding: identity\r\n"));
}

#[tokio::test]
async fn retries_truncated_manifest_bodies_but_not_missing_or_oversized_ones() {
    let (url, server) = server(vec![
        reply(200, "Content-Length: 2", "{"),
        reply(200, "Content-Length: 2", "{}"),
        reply(404, "Content-Length: 0", ""),
        reply(200, &format!("Content-Length: {}", MAX_MANIFEST + 1), ""),
    ])
    .await;
    let client = local_client();
    assert_eq!(manifest(&client, &url).await.unwrap(), Some(b"{}".to_vec()));
    assert_eq!(manifest(&client, &url).await.unwrap(), None);
    assert_eq!(manifest(&client, &url).await.unwrap_err(), OVERSIZED);
    assert_eq!(server.await.unwrap().len(), 4);
}

#[tokio::test]
async fn retries_at_76_percent_and_keeps_the_deferred_installer() {
    let (url, server) = server(vec![first(), suffix()]).await;
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("update.bin");
    cache_package(&cache, b"deferred").unwrap();
    let events = RefCell::new(Vec::new());
    let part = Partial::open(&cache, &url, "signature");
    let path = fetch(
        &local_client(),
        part,
        &|e| events.borrow_mut().push(e),
        WINDOW,
        RETRIES,
    )
    .await
    .unwrap();
    let requests = server.await.unwrap();
    assert!(!requests[0].contains("range:"));
    check_range(&requests[1]);
    let events = events.into_inner();
    let waiting = events.iter().position(|e| e.retry.is_some()).unwrap();
    assert_eq!(events[waiting].percent, 76);
    assert_eq!(events[waiting].retry.as_ref().unwrap().attempt, 1);
    assert!(events[waiting + 1].retry.is_none() && events[waiting + 1].resumed);
    assert!(events.iter().any(|e| e.resumed && e.percent == 76));
    assert!(events.iter().all(|e| e.percent < 100));
    assert_eq!(
        fs::read(path).unwrap(),
        [vec![b'A'; 76], vec![b'B'; 24]].concat()
    );
    assert_eq!(fs::read(&cache).unwrap(), b"deferred");
}

#[tokio::test]
async fn stalled_and_trickling_connections_time_out_and_resume_after_reopening() {
    for trickle in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/file", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut socket, _) = request(&listener).await;
            socket.write_all(first().as_bytes()).await.unwrap();
            if trickle {
                tokio::spawn(async move {
                    for _ in 0..20 {
                        sleep(Duration::from_millis(50)).await;
                        if socket.write_all(b"x").await.is_err() {
                            break;
                        }
                    }
                });
            }
            let (mut next, headers) = request(&listener).await;
            let offset: usize = headers
                .split("range: bytes=")
                .nth(1)
                .unwrap()
                .split('-')
                .next()
                .unwrap()
                .parse()
                .unwrap();
            assert!((76..100).contains(&offset));
            let rest = reply(
                206,
                &format!("Content-Range: bytes {offset}-99/100\r\nETag: \"package\""),
                &"B".repeat(100 - offset),
            );
            next.write_all(rest.as_bytes()).await.unwrap();
            offset
        });
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("update.bin");
        let open = || Partial::open(&cache, &url, "signature");
        let err = fetch(
            &local_client(),
            open(),
            &|_| {},
            Duration::from_millis(300),
            0,
        )
        .await
        .unwrap_err();
        assert!(
            err.contains("下载速度过慢") && err.contains("已保留进度"),
            "{err}"
        );
        let saved = fs::read(cache.with_extension("part")).unwrap();
        assert_eq!(saved.len() > 76, trickle);
        let path = fetch(&local_client(), open(), &|_| {}, WINDOW, 0)
            .await
            .unwrap();
        let offset = task.await.unwrap();
        assert_eq!(saved.len(), offset);
        assert_eq!(
            fs::read(path).unwrap(),
            [saved, vec![b'B'; 100 - offset]].concat()
        );
    }
}

#[tokio::test]
async fn ignored_range_replaces_instead_of_appending() {
    let full = reply(200, "Content-Length: 4\r\nETag: \"changed\"", "full");
    let (url, server) = server(vec![first(), full]).await;
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("update.bin");
    let mut part = Partial::open(&cache, &url, "signature");
    assert!(part
        .attempt(&local_client(), &|_| {}, WINDOW)
        .await
        .is_err());
    let path = fetch(&local_client(), part, &|_| {}, WINDOW, 0)
        .await
        .unwrap();
    check_range(&server.await.unwrap()[1]);
    assert_eq!(fs::read(path).unwrap(), b"full");
}

#[tokio::test]
async fn inconsistent_suffix_is_never_appended_and_next_attempt_starts_fresh() {
    let invalid = [
        suffix().replace("76-", "17-"),
        suffix().replace("/100", "/101"),
        suffix().replace("Length: 24", "Length: 25"),
        suffix().replace("\"package\"", "\"other\""),
        reply(416, "Content-Range: bytes */20", ""),
    ];
    let mut script = Vec::new();
    for bad in invalid {
        script.extend([first(), bad]);
    }
    script.push(reply(200, "Content-Length: 2", "OK"));
    let (url, server) = server(script).await;
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("update.bin");
    for i in 0..5 {
        let mut part = Partial::open(&cache, &url, "signature");
        assert!(part
            .attempt(&local_client(), &|_| {}, WINDOW)
            .await
            .is_err());
        let result = fetch(&local_client(), part, &|_| {}, WINDOW, u8::from(i == 4)).await;
        if i == 4 {
            assert_eq!(fs::read(result.unwrap()).unwrap(), b"OK");
        } else {
            assert!(result.is_err());
            assert!(!cache.with_extension("part").exists());
        }
    }
    let requests = server.await.unwrap();
    for (i, request) in requests.iter().enumerate() {
        if i % 2 == 0 {
            assert!(!request.contains("range:"));
        } else {
            check_range(request);
        }
    }
}

#[tokio::test]
async fn transient_failures_are_bounded_and_permanent_errors_stop_immediately() {
    let (url, server) = server(vec![
        reply(503, "Content-Length: 0", ""),
        reply(429, "Retry-After: 2", ""),
        reply(404, "Content-Length: 0", ""),
        reply(200, &format!("Content-Length: {}", MAX_PACKAGE + 1), ""),
    ])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("update.bin");
    let open = || Partial::open(&cache, &url, "signature");
    let result = fetch(&local_client(), open(), &|_| {}, WINDOW, 1).await;
    assert!(result.unwrap_err().contains("429"));
    let no_retries = |_| {};
    assert!(fetch(&local_client(), open(), &no_retries, WINDOW, RETRIES)
        .await
        .is_err());
    assert_eq!(
        fetch(&local_client(), open(), &no_retries, WINDOW, RETRIES)
            .await
            .unwrap_err(),
        OVERSIZED
    );
    assert_eq!(server.await.unwrap().len(), 4);
    assert!(!cache.with_extension("part").exists());
}

#[test]
fn cache_is_exclusive_and_bound_to_the_signed_asset() {
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("update.bin");
    let held = lock(&cache).unwrap();
    assert_eq!(lock(&cache).unwrap_err(), BUSY);
    drop(held);
    let _held = lock(&cache).unwrap();
    for (url, sig) in [("next", "same"), ("old", "changed")] {
        let part = Partial::open(&cache, "old", "same");
        let info = cache.with_extension("part.json");
        fs::write(&info, serde_json::to_vec(&part.meta).unwrap()).unwrap();
        fs::write(cache.with_extension("part"), b"prefix").unwrap();
        assert_eq!(Partial::open(&cache, "old", "same").offset, 6);
        assert_eq!(Partial::open(&cache, url, sig).offset, 0);
        assert!(!info.exists());
        assert!(!cache.with_extension("part").exists());
    }
}
