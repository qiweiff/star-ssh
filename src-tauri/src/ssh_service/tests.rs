use super::*;
use crate::{
    ai_ssh::{
        create_connection_id, create_group_id, list_group_servers, set_connection_id_enabled,
        ssh_target_id,
    },
    mcp_ssh_gateway::AiSshGatewayInfo,
    models::{ConnectionConfig, SavedConnection},
};
use russh::{keys::PrivateKeyWithHashAlg, server::Server, ChannelId};
use russh_sftp::protocol::{File, Name, StatusCode};
use std::{collections::HashMap, sync::atomic::AtomicUsize};
use tokio::io::{copy, AsyncWriteExt};

struct Remote {
    connections: Arc<AtomicUsize>,
    channels: HashMap<ChannelId, Channel<Msg>>,
    listeners: HashMap<u32, tokio::task::JoinHandle<()>>,
}

impl Drop for Remote {
    fn drop(&mut self) {
        for listener in self.listeners.values() {
            listener.abort();
        }
    }
}

impl Server for Remote {
    type Handler = Self;

    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        self.connections.fetch_add(1, Ordering::Relaxed);
        Self {
            connections: self.connections.clone(),
            channels: HashMap::new(),
            listeners: HashMap::new(),
        }
    }
}

impl server::Handler for Remote {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        Ok(if user == "tester" && password == "password" {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        self.channels.insert(channel.id(), channel);
        Ok(true)
    }

    async fn channel_close(&mut self, id: ChannelId, _: &mut Session) -> Result<(), Self::Error> {
        self.channels.remove(&id);
        Ok(())
    }

    async fn pty_request(
        &mut self,
        id: ChannelId,
        term: &str,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        assert_eq!((term, cols, rows), ("xterm-256color", 80, 24));
        session.channel_success(id)
    }

    async fn shell_request(
        &mut self,
        id: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(id)?;
        session.data(id, b"shell\n".to_vec())
    }

    async fn exec_request(
        &mut self,
        id: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(id)?;
        session.data(id, data.to_vec())?;
        session.exit_status_request(id, 7)?;
        session.eof(id)?;
        session.close(id)
    }

    async fn subsystem_request(
        &mut self,
        id: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(name, "sftp");
        let channel = self.channels.remove(&id).unwrap();
        session.channel_success(id)?;
        russh_sftp::server::run(channel.into_stream(), Sftp).await;
        Ok(())
    }

    async fn x11_request(
        &mut self,
        id: ChannelId,
        _: bool,
        protocol: &str,
        _: &str,
        _: u32,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(protocol, "MIT-MAGIC-COOKIE-1");
        session.channel_success(id)?;
        let link = session.handle();
        tokio::spawn(async move {
            let channel = link.channel_open_x11("127.0.0.1", 8000).await.unwrap();
            channel.data(&b"X11"[..]).await.unwrap();
            channel.eof().await.unwrap();
            channel.close().await.unwrap();
        });
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _: &str,
        _: u32,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        assert_eq!((host, port), ("10.0.0.1", 2017));
        tokio::spawn(async move {
            let (mut read, mut write) = tokio::io::split(channel.into_stream());
            copy(&mut read, &mut write).await.unwrap();
            // The forwarding client may already have closed both directions.
            let _ = write.shutdown().await;
        });
        Ok(true)
    }

    async fn tcpip_forward(
        &mut self,
        host: &str,
        port: &mut u32,
        session: &mut Session,
    ) -> Result<bool, Self::Error> {
        let Ok(listener) = TcpListener::bind((host, u16::try_from(*port).unwrap())).await else {
            return Ok(false);
        };
        *port = u32::from(listener.local_addr()?.port());
        let host = host.to_string();
        let connected_port = *port;
        let link = session.handle();
        let task = tokio::spawn(async move {
            while let Ok((mut tcp, peer)) = listener.accept().await {
                let link = link.clone();
                let host = host.clone();
                tokio::spawn(async move {
                    let mut channel = link
                        .channel_open_forwarded_tcpip(
                            host,
                            connected_port,
                            peer.ip().to_string(),
                            u32::from(peer.port()),
                        )
                        .await
                        .unwrap()
                        .into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut channel).await;
                });
            }
        });
        self.listeners.insert(*port, task);
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        _: &str,
        port: u32,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        let Some(listener) = self.listeners.remove(&port) else {
            return Ok(false);
        };
        listener.abort();
        let _ = listener.await;
        Ok(true)
    }
}

struct Sftp;

impl russh_sftp::server::Handler for Sftp {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
        Ok(Name {
            id,
            files: vec![File::dummy(format!("/mock/{path}"))],
        })
    }
}

async fn assert_exec(link: &client::Handle<SshClient>, input: &str) {
    let output = crate::pure_ssh::exec_command(link, input, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(output.stdout, input);
    assert_eq!(output.exit_status, Some(7));
}

async fn check_local_forward(desktop: SharedSshSession) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let local_addr = listener.local_addr().unwrap();
    let target = ForwardAddr {
        host: "10.0.0.1".to_string(),
        port: 2017,
    };
    let (stop, stop_rx) = tokio::sync::oneshot::channel();
    let forward = tokio::spawn(crate::port_forward::run_local_forward(
        desktop, listener, target, stop_rx,
    ));
    let mut tcp = TcpStream::connect(local_addr).await.unwrap();
    tcp.write_all(b"forwarded").await.unwrap();
    let mut data = [0; 9];
    tcp.read_exact(&mut data).await.unwrap();
    assert_eq!(&data, b"forwarded");

    let (ack, confirmed) = tokio::sync::oneshot::channel();
    stop.send(ack).unwrap();
    confirmed.await.unwrap().unwrap();
    assert_eq!(tcp.read(&mut data).await.unwrap(), 0);
    assert!(TcpStream::connect(local_addr).await.is_err());
    forward.await.unwrap();
}

async fn check_remote_forward(
    desktop: &client::Handle<SshClient>,
) -> (u16, ChannelStream<client::Msg>) {
    let local = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let mut listen = ForwardAddr {
        host: Ipv4Addr::LOCALHOST.to_string(),
        port: 0,
    };
    let target = ForwardAddr {
        host: Ipv4Addr::LOCALHOST.to_string(),
        port: local.local_addr().unwrap().port(),
    };
    let (port, mut control) = open_remote_forward(desktop, &listen, &target)
        .await
        .unwrap();
    assert_ne!(port, 0);
    listen.port = port;
    assert!(matches!(
        open_remote_forward(desktop, &listen, &target).await,
        Err(error) if error.contains("already forwarded")
    ));

    let client = async {
        let mut tcp = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        tcp.write_all(b"request").await.unwrap();
        tcp.shutdown().await.unwrap();
        let mut response = Vec::new();
        tcp.read_to_end(&mut response).await.unwrap();
        assert_eq!(response, b"response");
    };
    let target_service = async {
        let (mut tcp, _) = local.accept().await.unwrap();
        let mut request = Vec::new();
        tcp.read_to_end(&mut request).await.unwrap();
        assert_eq!(request, b"request");
        tcp.write_all(b"response").await.unwrap();
        tcp.shutdown().await.unwrap();
    };
    tokio::join!(client, target_service);

    crate::port_forward::stop_remote_forward(&mut control)
        .await
        .unwrap();
    assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port))
        .await
        .is_err());
    open_remote_forward(desktop, &listen, &target)
        .await
        .unwrap()
}

#[test]
fn desktop_and_ai_share_the_remote_transport_and_keep_independent_channels() {
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        timeout(Duration::from_secs(45), check_shared_transport())
            .await
            .unwrap();
    });
}

async fn connect_to_gateway(
    data_dir: &Path,
    gateway: &AiSshGatewayInfo,
) -> client::Handle<SshClient> {
    let gateway_key = PrivateKey::from_openssh(
        fs::read_to_string(data_dir.join("ai-gateway/host_ed25519")).unwrap(),
    )
    .unwrap();
    let identity =
        PrivateKey::from_openssh(fs::read_to_string(&gateway.identity_file).unwrap()).unwrap();
    let mut client = client::connect(
        Arc::default(),
        (Ipv4Addr::LOCALHOST, gateway.port),
        SshClient::for_service(
            gateway_key
                .public_key()
                .fingerprint(HashAlg::Sha256)
                .to_string(),
        ),
    )
    .await
    .unwrap();
    assert!(client
        .authenticate_publickey(
            &gateway.user,
            PrivateKeyWithHashAlg::new(Arc::new(identity), None)
        )
        .await
        .unwrap()
        .success());
    client
}

pub(crate) async fn start_remote(
    connections: Arc<AtomicUsize>,
) -> (
    u16,
    String,
    server::RunningServerHandle,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let key = PrivateKey::from(Ed25519Keypair::from_seed(&[19; 32]));
    let fingerprint = key.public_key().fingerprint(HashAlg::Sha256).to_string();
    let mut remote = Remote {
        connections,
        channels: HashMap::new(),
        listeners: HashMap::new(),
    };
    let (shutdown_tx, remote_shutdown) = tokio::sync::oneshot::channel();
    let remote_task = tokio::spawn(async move {
        let config = Arc::new(server::Config {
            keys: vec![key],
            ..Default::default()
        });
        let server = remote.run_on_socket(config, &listener);
        let _ = shutdown_tx.send(server.handle());
        server.await.unwrap();
    });
    (
        port,
        fingerprint,
        remote_shutdown.await.unwrap(),
        remote_task,
    )
}

pub(crate) async fn start_service(root: &Path) -> tokio::task::JoinHandle<Result<(), String>> {
    let service = tokio::spawn(serve(root.to_owned()));
    while !root.join(ENDPOINT_FILE).exists() {
        assert!(!service.is_finished());
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    service
}

#[test]
fn desktop_confirms_a_synced_key_after_mcp_cannot_reach_the_shared_bridge() {
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        timeout(Duration::from_secs(15), check_desktop_prompt())
            .await
            .unwrap();
    });
}

pub(crate) fn write_test_server(root: &Path, port: u16, fingerprint: &str) -> ConnectionConfig {
    let doc = serde_json::json!({
        "id":"server", "name":"Server", "host":"127.0.0.1", "port":port,
        "username":"tester", "authType":"password", "password":"password", "privateKey":"",
        "autoLoadFileManager":false, "installStarSshHelper":false, "enableX11Forwarding":false,
        "x11Display":"", "group":"", "order":0, "notes":"", "createdAt":0, "updatedAt":0,
        "hostKeyFingerprint":fingerprint
    });
    crate::connection_file::write(
        &root.join("server.json"),
        &serde_json::to_vec(&doc).unwrap(),
    )
    .unwrap();
    serde_json::from_value(doc).unwrap()
}

async fn check_desktop_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (port, fingerprint, shutdown, remote) = start_remote(Arc::default()).await;
    let mut connection = write_test_server(root, port, &fingerprint);
    let params = SshConnectionParams::from(&connection);
    let access = create_connection_id(root, "server".into(), String::new()).unwrap();
    // A pre-update worker might still be keeping an MCP connection alive.
    let old_lock = fs::File::create(root.join("_ssh_service_v4.lock")).unwrap();
    old_lock.try_lock().unwrap();
    let service = start_service(root).await;
    assert!(!root.join("_ssh_service_v4.json").exists());

    // A worker has no desktop to ask. Failure must not mutate the trust store
    // or prevent the next desktop attempt from reaching its own UI.
    let error = McpClient::default()
        .status(root, access.id, true)
        .await
        .err()
        .unwrap();
    assert!(
        error.contains("SSH host key confirmation unavailable"),
        "{error}"
    );
    assert!(crate::host_keys::known_hosts(root).unwrap().is_empty());

    let ui = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    // The shared file can still refer to an exited instance, even when its
    // port has been reused. Only the originating desktop has the right token.
    fs::write(
        root.join("_keyboard_interactive_bridge_v2.json"),
        serde_json::to_vec(&serde_json::json!({
            "port":ui.local_addr().unwrap().port(), "token":"stale-desktop"
        }))
        .unwrap(),
    )
    .unwrap();
    let bridge: BridgeConfig = serde_json::from_value(serde_json::json!({
        "port":ui.local_addr().unwrap().port(), "token":"test-desktop"
    }))
    .unwrap();
    for approve in [false, true] {
        let request = Request::Desktop {
            params: params.clone(),
            attempt_id: Some("retry".into()),
            bridge: Some(bridge.clone()),
        };
        let confirm = async {
            let (mut socket, _) = ui.accept().await.unwrap();
            let prompt: serde_json::Value = read_json_frame(&mut socket).await.unwrap();
            assert_eq!(prompt["token"], "test-desktop");
            assert_eq!(prompt["request"]["attemptId"], "retry");
            assert_eq!(prompt["request"]["source"], "app");
            assert_eq!(prompt["request"]["hostKey"]["fingerprint"], fingerprint);
            if approve {
                let endpoint = crate::host_keys::identity("127.0.0.1", port);
                crate::host_keys::write_trusted(root, &[(endpoint, fingerprint.clone())].into())
                    .unwrap();
            }
            // Even a successful IPC response cannot stand in for local trust.
            write_json_frame(&mut socket, &serde_json::json!({"responses":[]}))
                .await
                .unwrap();
        };
        let (result, ()) = tokio::join!(connect_session(root, request), confirm);
        if approve {
            let (client, _) = result.unwrap();
            assert_exec(&client, "connected after confirmation").await;
        } else {
            assert!(result.err().unwrap().contains("服务器身份或账号已变化"));
            assert!(crate::host_keys::known_hosts(root).unwrap().is_empty());
        }
    }
    // With local trust in place, a genuine login rejection must remain distinct.
    connection.password = "wrong-password".into();
    let rejected = Request::Desktop {
        params: SshConnectionParams::from(&connection),
        attempt_id: None,
        bridge: Some(bridge),
    };
    assert_eq!(
        connect_session(root, rejected).await.err().unwrap(),
        "SSH authentication failed"
    );
    shutdown.shutdown("server stopped".into());
    remote.await.unwrap();
    service.abort();
    let _ = service.await;
}

#[test]
fn legacy_managed_sessions_keep_their_command_channels() {
    let request = serde_json::json!({
        "ManagedSession": {"target": "server", "key": "key", "action": "query"}
    });
    let decoded: Request = serde_json::from_value(request.clone()).unwrap();
    assert!(matches!(
        decoded,
        Request::ManagedSession {
            forward_only: false,
            ..
        }
    ));
    assert_eq!(serde_json::to_value(decoded).unwrap(), request);
}

#[test]
fn background_forwards_are_isolated_and_leave_command_slots_available() {
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        timeout(Duration::from_secs(30), check_managed_forwards())
            .await
            .unwrap();
    });
}

async fn check_managed_forwards() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let count = Arc::new(AtomicUsize::new(0));
    let (port, fingerprint, shutdown, remote) = start_remote(count.clone()).await;
    let connection = write_test_server(root, port, &fingerprint);
    crate::host_keys::write_trusted(
        root,
        &[(crate::host_keys::identity("127.0.0.1", port), fingerprint)].into(),
    )
    .unwrap();
    let access = create_connection_id(root, "server".into(), String::new()).unwrap();
    let mut records = crate::ai_ssh::list_connection_ids(root).unwrap();
    records[0].management =
        Some(serde_json::from_value(serde_json::json!({"mode":"full","raw":false})).unwrap());
    crate::ai_ssh::write_connection_ids(root, &records).unwrap();
    let service = start_service(root).await;
    let params = SshConnectionParams::from(&connection);
    let key = params.cache_key();
    let pin = params.trusted_host(root).unwrap().unwrap();
    let forward =
        |pin| managed_forward_link(root, access.id.clone(), key.clone(), "forward".into(), pin);

    // Keep more links open than the eight AI command slots, with no desktop
    // terminal and no permission to open the raw SSH gateway.
    let mut links = Vec::new();
    for _ in 0..10 {
        links.push(forward(&pin).await.unwrap());
    }
    let mcp = McpClient::default();
    assert!(mcp.status(root, access.id.clone(), true).await.is_err());
    let command = managed_link(root, access.id.clone(), key.clone(), "query".into())
        .await
        .unwrap();
    assert_exec(&command.0, "management command").await;
    drop(command);

    let first = &links[0].0;
    assert!(first.channel_open_session().await.is_err());
    assert!(crate::pure_ssh::open_sftp(first).await.is_err());
    check_local_forward(first.clone()).await;
    let (port, mut control) = check_remote_forward(&links[1].0).await;
    crate::port_forward::stop_remote_forward(&mut control)
        .await
        .unwrap();
    assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port))
        .await
        .is_err());
    assert_eq!(count.load(Ordering::Relaxed), 1);

    // A stale approval cannot attach a forward to a different trusted host.
    let mut changed = serde_json::to_value(&pin).unwrap();
    changed["fingerprint"] = "different".into();
    let mismatch = serde_json::from_value(changed).unwrap();
    assert!(forward(&mismatch).await.err().unwrap().contains("指纹"));
    assert!(!first.is_closed());
    drop(links);
    shutdown.shutdown("server stopped".into());
    remote.await.unwrap();
    service.abort();
    let _ = service.await;
}

async fn check_shared_transport() {
    let data_dir =
        std::env::temp_dir().join(format!("star-ssh-service-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&data_dir).unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let (port, fingerprint, remote_shutdown, remote_task) = start_remote(count.clone()).await;
    let display = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let display_number = display.local_addr().unwrap().port() - 6000;
    let mut saved_json = serde_json::json!({
        "id": "server", "name": "Server", "host": "127.0.0.1", "port": port,
        "username": "tester", "authType": "password", "password": "password", "privateKey": "",
        "autoLoadFileManager": false, "installStarSshHelper": false, "enableX11Forwarding": true,
        "x11Display": format!("127.0.0.1:{display_number}"), "group": "team", "order": 0,
        "defaultGroupOrder": 0,
        "notes": "mock notes", "createdAt": 0, "updatedAt": 0
    });
    let saved: SavedConnection = serde_json::from_value(saved_json.clone()).unwrap();
    let params = SshConnectionParams::from(
        &serde_json::from_value::<ConnectionConfig>(saved_json.clone()).unwrap(),
    );
    let pool_key = params.cache_key();
    assert_eq!(
        desktop_pool_status(&data_dir, pool_key.clone())
            .await
            .unwrap(),
        PoolStatus::Disconnected
    );
    assert!(!data_dir.join(ENDPOINT_FILE).exists());
    crate::connection_file::write(
        &data_dir.join("server.json"),
        &serde_json::to_vec(&saved).unwrap(),
    )
    .unwrap();
    fs::write(
        data_dir.join("_known_hosts.json"),
        serde_json::to_vec(&serde_json::json!({ format!("[127.0.0.1]:{port}"): fingerprint }))
            .unwrap(),
    )
    .unwrap();
    let access = create_connection_id(&data_dir, saved.id.clone(), String::new()).unwrap();
    let group_access = create_group_id(&data_dir, "team".into(), String::new()).unwrap();
    let service_task = start_service(&data_dir).await;
    // Another process starting for the same profile cannot replace the owner.
    serve(data_dir.clone()).await.unwrap();

    let mcp = McpClient::default();
    assert_eq!(
        desktop_pool_status(&data_dir, pool_key.clone())
            .await
            .unwrap(),
        PoolStatus::Disconnected
    );
    let status = mcp
        .status(&data_dir, access.id.clone(), false)
        .await
        .unwrap();
    assert!(!status.connected);
    // Local gateway availability is independent of an authenticated remote session.
    assert_eq!(status.gateway.unwrap().user, access.id);
    // A management-only grant uses the same IPC service but cannot open a gateway.
    {
        use crate::{ai_ssh, management::Request as M};
        use serde_json::{from_value, json};
        let before = ai_ssh::list_connection_ids(&data_dir).unwrap();
        let mut records = before.clone();
        let i = records.iter().position(|r| r.id == access.id).unwrap();
        let version =
            || M::Query(from_value(json!({"id":access.id,"action":"desktop.version"})).unwrap());
        let change = || {
            M::Plan(
                from_value(json!({"id":access.id,"action":"preferences.set",
            "args":{"name":"notifyAppUpdates","enabled":false}}))
                .unwrap(),
            )
        };
        assert!(mcp.manage(&data_dir, version()).await.is_err());
        records[i].management = Some(from_value(json!({"mode":"inspect","raw":false})).unwrap());
        ai_ssh::write_connection_ids(&data_dir, &records).unwrap();
        assert!(mcp
            .status(&data_dir, access.id.clone(), true)
            .await
            .is_err());
        assert!(mcp.manage(&data_dir, version()).await.is_err());
        assert!(mcp.manage(&data_dir, change()).await.is_err());
        records[i].management = Some(from_value(json!({"mode":"full","raw":false})).unwrap());
        ai_ssh::write_connection_ids(&data_dir, &records).unwrap();
        assert!(mcp.manage(&data_dir, change()).await.is_err());
        records[i].management =
            Some(from_value(json!({"mode":"full","raw":false,"device":true})).unwrap());
        ai_ssh::write_connection_ids(&data_dir, &records).unwrap();
        assert!(mcp.manage(&data_dir, change()).await.is_err());
        let local = crate::management::local_id::save(
            &data_dir,
            None,
            Some(from_value(json!({"enabled":true,"scopes":["preferences"]})).unwrap()),
        )
        .unwrap()
        .unwrap();
        let id = json!(local)["id"].clone();
        let change = || {
            M::Plan(from_value(json!({"id":id,"action":"preferences.set","args":{"name":"notifyAppUpdates","enabled":false}})).unwrap())
        };
        let plan = mcp.manage(&data_dir, change()).await.unwrap();
        assert_eq!(plan["requiresApproval"], true);
        let task = || from_value(json!({"id":id,"taskId":plan["planId"]})).unwrap();
        for (request, state) in [
            (M::Apply(task()), "waiting"),
            (M::Apply(task()), "waiting"),
            (M::Status(task()), "waiting"),
            (M::Cancel(task()), "cancelled"),
            (M::Apply(task()), "cancelled"),
        ] {
            assert_eq!(
                mcp.manage(&data_dir, request).await.unwrap()["state"],
                state
            );
        }
        ai_ssh::write_connection_ids(&data_dir, &before).unwrap();
        assert!(mcp.manage(&data_dir, M::Status(task())).await.is_ok());
        crate::management::local_id::save(&data_dir, Some(local), None).unwrap();
        assert!(mcp.manage(&data_dir, M::Status(task())).await.is_err());
    }
    assert_eq!(count.load(Ordering::Relaxed), 0);
    let desktop = Arc::new(
        connect_session(
            &data_dir,
            Request::Desktop {
                params: params.clone(),
                attempt_id: Some("first-terminal".into()),
                bridge: None,
            },
        )
        .await
        .unwrap()
        .0,
    );
    // Each IPC session must release its AI slot without retiring the shared
    // transport. More than eight sequential requests used to block forever.
    for _ in 0..12 {
        let managed = managed_link(
            &data_dir,
            access.id.clone(),
            pool_key.clone(),
            "test".into(),
        )
        .await
        .unwrap();
        assert_exec(&managed.0, "managed command").await;
    }
    let mut shell = desktop.channel_open_session().await.unwrap();
    shell
        .request_pty(true, "xterm-256color", 80, 24, 0, 0, &[])
        .await
        .unwrap();
    assert!(matches!(shell.wait().await, Some(ChannelMsg::Success)));
    shell
        .request_x11(true, false, "MIT-MAGIC-COOKIE-1", "cookie", 0)
        .await
        .unwrap();
    assert!(matches!(shell.wait().await, Some(ChannelMsg::Success)));
    let (mut x11, _) = display.accept().await.unwrap();
    let mut display_data = [0; 3];
    x11.read_exact(&mut display_data).await.unwrap();
    assert_eq!(&display_data, b"X11");
    shell.request_shell(true).await.unwrap();
    assert!(matches!(shell.wait().await, Some(ChannelMsg::Success)));
    assert!(
        matches!(shell.wait().await, Some(ChannelMsg::Data { data }) if data == b"shell\n"[..])
    );

    assert!(
        mcp.status(&data_dir, access.id.clone(), false)
            .await
            .unwrap()
            .connected
    );
    let gateway = mcp
        .status(&data_dir, access.id.clone(), true)
        .await
        .unwrap()
        .gateway
        .unwrap();
    assert_eq!(gateway.user, access.id);
    let ai = connect_to_gateway(&data_dir, &gateway).await;

    check_local_forward(desktop.clone()).await;
    let (reverse_port, _reverse_control) = check_remote_forward(&desktop).await;

    for link in [desktop.as_ref(), &ai] {
        let sftp = crate::pure_ssh::open_sftp(link).await.unwrap();
        assert_eq!(sftp.canonicalize("file").await.unwrap(), "/mock/file");
        sftp.close().await.unwrap();
    }

    let first_sftp = crate::sftp_files::open_cached_sftp(&params, &desktop)
        .await
        .unwrap();
    shell.close().await.unwrap();
    crate::pure_ssh::disconnect(&desktop).await;
    while TcpStream::connect((Ipv4Addr::LOCALHOST, reverse_port))
        .await
        .is_ok()
    {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_exec(&ai, "AI command").await;
    assert_eq!(
        desktop_pool_status(&data_dir, pool_key.clone())
            .await
            .unwrap(),
        PoolStatus::Connected
    );
    let (reopened, _) = connect_session(
        &data_dir,
        Request::Desktop {
            params: params.clone(),
            attempt_id: Some("another-terminal".into()),
            bridge: None,
        },
    )
    .await
    .unwrap();
    let reopened = Arc::new(reopened);
    let next_sftp = crate::sftp_files::open_cached_sftp(&params, &reopened)
        .await
        .unwrap();
    let reused_sftp = crate::sftp_files::open_cached_sftp(&params, &reopened)
        .await
        .unwrap();
    assert!(!Arc::ptr_eq(&first_sftp, &next_sftp));
    assert!(Arc::ptr_eq(&next_sftp, &reused_sftp));
    crate::sftp_files::invalidate_sftp_cache(&params);
    assert_exec(&reopened, "desktop command").await;
    assert_eq!(count.load(Ordering::Relaxed), 1);

    set_connection_id_enabled(&data_dir, &access.id, false, None).unwrap();
    assert!(mcp
        .status(&data_dir, access.id.clone(), true)
        .await
        .unwrap_err()
        .contains("disabled"));
    let denied = crate::pure_ssh::exec_command(&ai, "must be rejected", Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(denied.exit_status, Some(1));
    assert!(denied.stdout.contains("disabled"));
    assert_exec(&reopened, "desktop still connected").await;
    assert_eq!(count.load(Ordering::Relaxed), 1);

    let listed = list_group_servers(&data_dir, &group_access.id).unwrap();
    let member = &listed.servers[0];
    assert_eq!(member.name, "Server");
    assert_eq!(member.notes, "mock notes");
    let target = ssh_target_id(group_access.id.clone(), Some(&member.server_id)).unwrap();
    let status = mcp.status(&data_dir, target.clone(), true).await.unwrap();
    assert_eq!(status.id, group_access.id);
    assert_eq!(status.connection_id, member.server_id);
    let gateway = status.gateway.unwrap();
    let grouped_ai = connect_to_gateway(&data_dir, &gateway).await;
    assert_exec(&grouped_ai, "group member command").await;
    assert_eq!(count.load(Ordering::Relaxed), 1);

    saved_json["group"] = "other-team".into();
    crate::connection_file::write(
        &data_dir.join("server.json"),
        &serde_json::to_vec(&saved_json).unwrap(),
    )
    .unwrap();
    assert!(mcp.status(&data_dir, target, false).await.is_err());
    let denied =
        crate::pure_ssh::exec_command(&grouped_ai, "must be rejected", Duration::from_secs(5))
            .await
            .unwrap();
    assert_eq!(denied.exit_status, Some(1));
    assert!(denied.stdout.contains("not in this AI connection group"));

    // The second membership grants access independently, even on a reused transport.
    let default = create_group_id(&data_dir, String::new(), String::new()).unwrap();
    let target = ssh_target_id(default.id, Some(&member.server_id)).unwrap();
    let status = mcp.status(&data_dir, target.clone(), true).await.unwrap();
    let default_ai = connect_to_gateway(&data_dir, &status.gateway.unwrap()).await;
    assert_exec(&default_ai, "default group command").await;
    saved_json
        .as_object_mut()
        .unwrap()
        .remove("defaultGroupOrder");
    crate::connection_file::write(
        &data_dir.join("server.json"),
        &serde_json::to_vec(&saved_json).unwrap(),
    )
    .unwrap();
    assert!(mcp.status(&data_dir, target, false).await.is_err());
    let denied =
        crate::pure_ssh::exec_command(&default_ai, "must be rejected", Duration::from_secs(5))
            .await
            .unwrap();
    assert_eq!(denied.exit_status, Some(1));
    assert!(denied.stdout.contains("not in this AI connection group"));
    crate::pure_ssh::disconnect(&default_ai).await;

    // The same endpoint and password under a different saved ID have their own transport.
    saved_json["id"] = "other".into();
    crate::connection_file::write(
        &data_dir.join("other.json"),
        &serde_json::to_vec(&saved_json).unwrap(),
    )
    .unwrap();
    let other = create_connection_id(&data_dir, "other".to_string(), String::new()).unwrap();
    let other_params =
        SshConnectionParams::from(&serde_json::from_value::<ConnectionConfig>(saved_json).unwrap());
    assert_eq!(
        desktop_pool_status(&data_dir, other_params.cache_key())
            .await
            .unwrap(),
        PoolStatus::Disconnected
    );
    let second_mcp = McpClient::default();
    let (open, parallel) = tokio::join!(
        mcp.status(&data_dir, other.id.clone(), true),
        second_mcp.status(&data_dir, other.id.clone(), true),
    );
    assert_eq!(
        open.unwrap().gateway.unwrap().port,
        parallel.unwrap().gateway.unwrap().port
    );
    let (desktop_after_ai, _) = connect_session(
        &data_dir,
        Request::Desktop {
            params: other_params,
            attempt_id: None,
            bridge: None,
        },
    )
    .await
    .unwrap();
    assert_exec(&desktop_after_ai, "AI connected first").await;
    assert_eq!(count.load(Ordering::Relaxed), 2);

    // A new MCP request cannot silently reuse an authenticated connection
    // after a different server fingerprint arrives through synchronization.
    let mut changed = crate::saved_connections::read_connection_file(&data_dir, "other")
        .unwrap()
        .unwrap();
    changed.host_key_fingerprint =
        Some("SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into());
    crate::connection_file::write(
        &data_dir.join("other.json"),
        &serde_json::to_vec(&changed).unwrap(),
    )
    .unwrap();
    assert!(
        !mcp.status(&data_dir, other.id.clone(), false)
            .await
            .unwrap()
            .connected
    );
    assert!(mcp.status(&data_dir, other.id, true).await.is_err());
    assert_exec(&desktop_after_ai, "existing channel unaffected").await;

    remote_shutdown.shutdown("server stopped".into());
    remote_task.await.unwrap();
    while desktop_pool_status(&data_dir, pool_key.clone())
        .await
        .unwrap()
        != PoolStatus::Disconnected
    {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    service_task.abort();
    let _ = service_task.await;
    let _ = fs::remove_dir_all(&data_dir);
}
