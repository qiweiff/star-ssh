use super::*;
use crate::{
    host_keys,
    session::SshState,
    ssh_service::{
        tests::{start_remote, start_service, write_test_server},
        McpClient,
    },
};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{sleep, timeout},
};

async fn call(state: &SshState, t: &Target, name: &str, args: Value) -> Result<Value, String> {
    let expected = if let Some(id) = args.get("id") {
        let rows = operations::forward_with_state(
            t,
            catalog::get("forward.list")?,
            &json!({}),
            state,
            None,
        )
        .await?;
        Some(parse(
            rows.as_array()
                .unwrap()
                .iter()
                .find(|row| row["id"] == *id)
                .unwrap()
                .clone(),
        )?)
    } else {
        None
    };
    operations::forward_with_state(t, catalog::get(name)?, &args, state, expected.as_ref()).await
}

async fn echo(addr: &str) -> TcpStream {
    let mut tcp = TcpStream::connect(addr).await.unwrap();
    tcp.write_all(b"hello").await.unwrap();
    let mut echoed = [0; 5];
    tcp.read_exact(&mut echoed).await.unwrap();
    assert_eq!(&echoed, b"hello");
    tcp
}

async fn stopped(state: &SshState, t: &Target, addr: &str) {
    timeout(Duration::from_secs(9), async {
        while call(state, t, "forward.list", json!({}))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["enabled"] == true && r["listenAddr"] == addr)
        {
            sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .expect("listener still open");
    assert!(TcpStream::connect(addr).await.is_err());
}

#[test]
fn background_forward_lifetime_and_grant_isolation() {
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        timeout(Duration::from_secs(40), check_forward_lifetime())
            .await
            .unwrap();
    });
}

async fn check_forward_lifetime() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (port, fingerprint, shutdown, remote) = start_remote(Arc::default()).await;
    write_test_server(root, port, &fingerprint);
    host_keys::write_trusted(
        root,
        &[(host_keys::identity("127.0.0.1", port), fingerprint)].into(),
    )
    .unwrap();
    let id = ai_ssh::create_connection_id(root, "server".into(), String::new())
        .unwrap()
        .id;
    let group = ai_ssh::create_group_id(root, String::new(), String::new())
        .unwrap()
        .id;
    let mut records = ai_ssh::list_connection_ids(root).unwrap();
    for r in &mut records {
        r.management = Some(serde_json::from_value(json!({"mode":"full","raw":false})).unwrap());
    }
    ai_ssh::write_connection_ids(root, &records).unwrap();
    let mut restricted = records.clone();
    restricted
        .iter_mut()
        .find(|r| r.id == id)
        .unwrap()
        .management = Some(
        serde_json::from_value(json!({"mode":"custom","actions":["forward.create"],"raw":false}))
            .unwrap(),
    );
    ai_ssh::write_connection_ids(root, &restricted).unwrap();
    assert!(resolve(root, &id, catalog::get("forward.create").unwrap())
        .err()
        .unwrap()
        .contains("forward.list"));
    ai_ssh::write_connection_ids(root, &records).unwrap();
    let service = start_service(root).await;
    let state = SshState::default(); // No desktop sessions, not even a terminal tab.
    let create = catalog::get("forward.create").unwrap();
    let t = resolve(root, &id, create).unwrap();
    let other = resolve(
        root,
        &ai_ssh::ssh_target_id(group, Some("server")).unwrap(),
        create,
    )
    .unwrap();
    let rule =
        json!({"forwardType":"local","listenAddr":"127.0.0.1:0","targetAddr":"10.0.0.1:2017"});
    let mcp = McpClient::default();
    let plan = mcp
        .manage(
            root,
            Request::Plan(
                serde_json::from_value(json!({
                    "id":id,"action":"forward.create","args":rule
                }))
                .unwrap(),
            ),
        )
        .await
        .unwrap();
    assert_eq!(plan["requiresApproval"], true);
    let task = || serde_json::from_value(json!({"id":id,"taskId":plan["planId"]})).unwrap();
    let pending = mcp.manage(root, Request::Apply(task())).await.unwrap();
    assert_eq!(pending["state"], "waiting");
    assert_eq!(
        call(&state, &t, "forward.list", json!({})).await.unwrap(),
        json!([])
    );
    mcp.manage(root, Request::Cancel(task())).await.unwrap();

    // Exercise the executor used after desktop approval.
    let rows = call(&state, &t, "forward.create", rule.clone())
        .await
        .unwrap();
    let row = &rows[0];
    assert_eq!(row["mcpManaged"], true);
    assert_eq!(row["inThisSession"], true);
    let addr = row["listenAddr"].as_str().unwrap();
    let args = json!({"id":row["id"]});
    state.port_forward_state.abort_all_for_session("0");
    let mut stream = echo(addr).await;
    assert!(call(&state, &t, "forward.create", rule).await.is_err());
    let other_rows = call(&state, &other, "forward.list", json!({}))
        .await
        .unwrap();
    assert_eq!(other_rows[0]["inThisSession"], false);
    for action in ["forward.disable", "forward.delete", "forward.enable"] {
        assert!(call(&state, &other, action, args.clone())
            .await
            .unwrap_err()
            .contains("其他会话"));
    }
    let rows = call(&state, &t, "forward.disable", args.clone())
        .await
        .unwrap();
    assert_eq!(rows[0]["enabled"], false);
    assert_eq!(rows[0]["mcpManaged"], false);
    let stopped_snapshot = parse(rows[0].clone()).unwrap();
    assert!(TcpStream::connect(addr).await.is_err());
    assert_eq!(stream.read(&mut [0]).await.unwrap_or(0), 0);

    // Revoking the group must close its active relay, not delete the rule.
    let rows = call(&state, &other, "forward.enable", args.clone())
        .await
        .unwrap();
    let addr = rows[0]["listenAddr"].as_str().unwrap();
    let mut stream = echo(addr).await;
    ai_ssh::set_connection_id_enabled(root, other.selector.split_once('.').unwrap().0, false, None)
        .unwrap();
    stopped(&state, &t, addr).await;
    assert_eq!(stream.read(&mut [0]).await.unwrap_or(0), 0);
    assert!(call(&state, &other, "forward.enable", args.clone())
        .await
        .is_err());

    let rows = call(&state, &t, "forward.enable", args.clone())
        .await
        .unwrap();
    let addr = rows[0]["listenAddr"].as_str().unwrap();
    let stale = operations::forward_with_state(
        &t,
        catalog::get("forward.delete").unwrap(),
        &args,
        &state,
        Some(&stopped_snapshot),
    )
    .await;
    assert!(stale.unwrap_err().contains("规则已变化"));
    drop(echo(addr).await);
    let reverse =
        json!({"forwardType":"remote","listenAddr":"127.0.0.1:0","targetAddr":"127.0.0.1:6543"});
    let rows = call(&state, &t, "forward.create", reverse).await.unwrap();
    let reverse_addr = rows[1]["listenAddr"].as_str().unwrap();
    let reverse_id = json!({"id":rows[1]["id"]});
    assert!(TcpStream::connect(reverse_addr).await.is_ok());
    call(&state, &t, "forward.delete", reverse_id)
        .await
        .unwrap();
    stopped(&state, &t, reverse_addr).await;
    drop(echo(addr).await);

    shutdown.shutdown("server stopped".into());
    remote.await.unwrap();
    stopped(&state, &t, addr).await;
    // Disconnect leaves a saved, stopped rule that can be removed offline.
    let rows = call(&state, &t, "forward.list", json!({})).await.unwrap();
    assert_eq!(rows[0]["enabled"], false);
    assert_eq!(
        call(&state, &t, "forward.delete", args).await.unwrap(),
        json!([])
    );
    service.abort();
    let _ = service.await;
}
