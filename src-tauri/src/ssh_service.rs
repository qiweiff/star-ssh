use crate::{
    ai_ssh::AiSshSessionStatus,
    keyboard_interactive::{desktop_bridge, BridgeConfig, KeyboardInteractiveContext},
    local_ipc::{read_json_frame, write_json_frame, write_private_file},
    mcp_ssh_gateway::{self, GatewayState},
    models::ConnectionConfig,
    port_forward::ForwardAddr,
    pure_ssh::{SharedSshSession, SshClient, SshConnectionParams},
    ssh_pool::{DesktopChannelLease, PoolStatus, PooledSession, SshPool},
};
use russh::{
    client,
    keys::{ssh_key::private::Ed25519Keypair, HashAlg, PrivateKey},
    server::{self, Auth, Msg, Session},
    Channel, ChannelMsg, ChannelStream, Disconnect, MethodKind, MethodSet, Pty,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    fs::{self, OpenOptions, TryLockError},
    io,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{atomic::Ordering, Arc, Mutex as StdMutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::{
    io::AsyncReadExt,
    net::{TcpListener, TcpStream},
    sync::{Mutex, OnceCell},
    time::timeout,
};

#[cfg(test)]
pub(crate) mod tests;

// A v4 service would silently treat a forward-only request as a full command
// link. Let existing sessions finish while new processes use isolated bindings.
const ENDPOINT_FILE: &str = "_ssh_service_v5.json";
const LOCK_FILE: &str = "_ssh_service_v5.lock";
const SESSION_USER: &str = "star-ssh-session";
const MCP_USER: &str = "star-ssh-mcp";
const SERVICE_IDLE: Duration = Duration::from_secs(60);
// Internal control channel name carried on the local SSH link.
const REMOTE_FORWARD_CONTROL: &str = "star-ssh:remote-port-forward";

static DESKTOP_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static START_LOCK: Mutex<()> = Mutex::const_new(());

#[derive(Serialize, Deserialize)]
struct Endpoint {
    port: u16,
    token: String,
    fingerprint: String,
}

#[derive(Serialize, Deserialize)]
enum Request {
    Desktop {
        #[serde(flatten)]
        params: SshConnectionParams,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bridge: Option<BridgeConfig>,
    },
    DesktopStatus {
        key: String,
    },
    Management(crate::management::Request),
    ManagedSession {
        target: String,
        key: String,
        action: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        forward_only: bool,
    },
    AiStatus {
        id: String,
        open: bool,
    },
}

#[derive(Serialize, Deserialize)]
enum Response {
    Ready(crate::host_keys::TrustedHost),
    DesktopStatus(PoolStatus),
    AiStatus(AiSshSessionStatus),
    Management(serde_json::Value),
}

pub(crate) fn set_desktop_data_dir(data_dir: PathBuf) -> Result<(), String> {
    DESKTOP_DATA_DIR
        .set(data_dir)
        .map_err(|_| "SSH desktop client is already initialized".to_string())
}

pub(crate) fn desktop_data_dir() -> Result<&'static Path, String> {
    DESKTOP_DATA_DIR
        .get()
        .map(PathBuf::as_path)
        .ok_or_else(|| "SSH desktop client is unavailable".into())
}

pub(crate) async fn connect_desktop(
    params: &SshConnectionParams,
    attempt_id: Option<&str>,
) -> Result<(client::Handle<SshClient>, crate::host_keys::TrustedHost), String> {
    let data_dir = desktop_data_dir()?;
    let request = Request::Desktop {
        params: params.clone(),
        attempt_id: attempt_id.map(str::to_owned),
        bridge: desktop_bridge(),
    };
    connect_session(data_dir, request).await
}

#[tauri::command]
pub(crate) async fn ssh_pool_status(connection: ConnectionConfig) -> Result<PoolStatus, String> {
    let data_dir = desktop_data_dir()?;
    desktop_pool_status(data_dir, SshConnectionParams::from(&connection).cache_key()).await
}

async fn desktop_pool_status(data_dir: &Path, key: String) -> Result<PoolStatus, String> {
    // A status read must not start the service, open a remote transport, or extend its idle lease.
    let link = match try_connect_link(data_dir, SESSION_USER).await {
        Ok(link) => link,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            return Ok(PoolStatus::Disconnected);
        }
        Err(error) => return Err(error.to_string()),
    };
    match exchange(&link, Request::DesktopStatus { key }).await?.0 {
        Response::DesktopStatus(status) => Ok(status),
        _ => Err("SSH service returned an unexpected response".to_string()),
    }
}

pub(crate) async fn open_remote_forward(
    link: &client::Handle<SshClient>,
    listen: &ForwardAddr,
    target: &ForwardAddr,
) -> Result<(u16, ChannelStream<client::Msg>), String> {
    let channel = link
        .channel_open_direct_streamlocal(REMOTE_FORWARD_CONTROL)
        .await
        .map_err(|error| {
            format!("Could not open SSH service remote forwarding channel: {error}")
        })?;
    let mut control = channel.into_stream();
    write_json_frame(&mut control, &(listen, target)).await?;
    let port = read_json_frame::<Result<u16, String>>(&mut control).await??;
    Ok((port, control))
}

async fn connect_session(
    data_dir: &Path,
    request: Request,
) -> Result<(client::Handle<SshClient>, crate::host_keys::TrustedHost), String> {
    let client = connect_link(data_dir, SESSION_USER).await?;
    let (response, mut stream) = exchange(&client, request).await?;
    match response {
        Response::Ready(trusted) => {
            // Keep the control channel open until the service retires this remote connection.
            tokio::spawn(async move {
                let _ = stream.read(&mut [0]).await;
            });
            Ok((client, trusted))
        }
        _ => Err("SSH service returned an unexpected response".to_string()),
    }
}

#[derive(Default)]
pub(crate) struct McpClient(Mutex<Option<SharedSshSession>>);

impl McpClient {
    pub(crate) async fn manage(
        &self,
        root: &Path,
        request: crate::management::Request,
    ) -> Result<serde_json::Value, String> {
        let link = connect_link(root, MCP_USER).await?;
        match exchange(&link, Request::Management(request)).await?.0 {
            Response::Management(result) => Ok(result),
            _ => Err("请更新 StarSSH 本机 SSH 服务".into()),
        }
    }

    pub(crate) async fn status(
        &self,
        data_dir: &Path,
        id: String,
        open: bool,
    ) -> Result<AiSshSessionStatus, String> {
        let client = {
            let mut link = self.0.lock().await;
            if link.as_ref().is_none_or(|client| client.is_closed()) {
                *link = Some(Arc::new(connect_link(data_dir, MCP_USER).await?));
            }
            link.as_ref()
                .expect("SSH service client initialized")
                .clone()
        };
        match exchange(&client, Request::AiStatus { id, open }).await?.0 {
            Response::AiStatus(status) => Ok(status),
            _ => Err("SSH service returned an unexpected response".to_string()),
        }
    }
}

// The owner keeps the IPC link alive for the operation or running forward.
pub(crate) struct ManagedLink(pub(crate) SharedSshSession);

impl Drop for ManagedLink {
    fn drop(&mut self) {
        let link = self.0.clone();
        tokio::spawn(async move {
            crate::pure_ssh::disconnect(&link).await;
        });
    }
}

pub(crate) async fn managed_link(
    root: &Path,
    target: String,
    key: String,
    action: String,
) -> Result<ManagedLink, String> {
    managed_session(root, target, key, action, None).await
}

pub(crate) async fn managed_forward_link(
    root: &Path,
    target: String,
    key: String,
    action: String,
    pin: &crate::host_keys::TrustedHost,
) -> Result<ManagedLink, String> {
    managed_session(root, target, key, action, Some(pin)).await
}

async fn managed_session(
    root: &Path,
    target: String,
    key: String,
    action: String,
    forward_pin: Option<&crate::host_keys::TrustedHost>,
) -> Result<ManagedLink, String> {
    let (link, trusted) = connect_session(
        root,
        Request::ManagedSession {
            target,
            key,
            action,
            forward_only: forward_pin.is_some(),
        },
    )
    .await?;
    let link = ManagedLink(Arc::new(link));
    if forward_pin.is_some_and(|pin| pin != &trusted) {
        return Err("SSH 服务器指纹已变化，请重新生成计划".into());
    }
    Ok(link)
}

async fn exchange(
    client: &client::Handle<SshClient>,
    request: Request,
) -> Result<(Response, russh::ChannelStream<client::Msg>), String> {
    let channel = client
        .channel_open_session()
        .await
        .map_err(|error| format!("Could not open SSH service control channel: {error}"))?;
    let mut stream = channel.into_stream();
    write_json_frame(&mut stream, &request).await?;
    let response = timeout(
        Duration::from_secs(480),
        read_json_frame::<Result<Response, String>>(&mut stream),
    )
    .await
    .map_err(|_| "SSH service request timed out".to_string())???;
    Ok((response, stream))
}

async fn connect_link(data_dir: &Path, user: &str) -> Result<client::Handle<SshClient>, String> {
    if let Ok(link) = try_connect_link(data_dir, user).await {
        return Ok(link);
    }
    let _start = START_LOCK.lock().await;
    if let Ok(link) = try_connect_link(data_dir, user).await {
        return Ok(link);
    }
    spawn_service(data_dir)?;
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        match try_connect_link(data_dir, user).await {
            Ok(link) => return Ok(link),
            Err(error) if Instant::now() >= deadline => {
                return Err(format!("Could not connect to the StarSSH service: {error}"));
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
}

async fn try_connect_link(data_dir: &Path, user: &str) -> io::Result<client::Handle<SshClient>> {
    let endpoint: Endpoint = serde_json::from_slice(&fs::read(data_dir.join(ENDPOINT_FILE))?)?;
    timeout(Duration::from_secs(2), async {
        let socket = TcpStream::connect((Ipv4Addr::LOCALHOST, endpoint.port)).await?;
        let _ = socket.set_nodelay(true);
        let config = client::Config {
            nodelay: true,
            ..client::Config::default()
        };
        let mut client = client::connect_stream(
            Arc::new(config),
            socket,
            SshClient::for_service(endpoint.fingerprint),
        )
        .await
        .map_err(io::Error::other)?;
        let auth = client
            .authenticate_password(user, endpoint.token)
            .await
            .map_err(io::Error::other)?;
        if !auth.success() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "SSH service rejected local authentication",
            ));
        }
        Ok(client)
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "SSH service handshake timed out"))?
}

fn spawn_service(data_dir: &Path) -> Result<(), String> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut command = Command::new(executable);
    command
        .arg("ssh-service")
        .arg("--data-dir")
        .arg(data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not launch SSH service: {error}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

struct Service {
    data_dir: PathBuf,
    pool: Arc<SshPool>,
    gateway: OnceCell<Arc<GatewayState>>,
}

pub(crate) async fn serve(data_dir: PathBuf) -> Result<(), String> {
    fs::create_dir_all(&data_dir).map_err(|error| error.to_string())?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data_dir.join(LOCK_FILE))
        .map_err(|error| error.to_string())?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Ok(()),
        Err(error) => return Err(format!("Could not lock SSH service: {error}")),
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|error| error.to_string())?;
    let mut seed = [0; 32];
    use ring::rand::SecureRandom;
    ring::rand::SystemRandom::new()
        .fill(&mut seed)
        .map_err(|_| "Could not generate SSH service host key")?;
    let key = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
    let endpoint = Endpoint {
        port: listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port(),
        token: uuid::Uuid::new_v4().to_string(),
        fingerprint: key.public_key().fingerprint(HashAlg::Sha256).to_string(),
    };
    let config = Arc::new(server::Config {
        keys: vec![key],
        methods: MethodSet::from(&[MethodKind::Password][..]),
        nodelay: true,
        inactivity_timeout: None,
        ..server::Config::default()
    });
    let endpoint_data = serde_json::to_vec(&endpoint).map_err(|error| error.to_string())?;
    write_private_file(&data_dir.join(ENDPOINT_FILE), &endpoint_data)
        .map_err(|error| format!("Could not publish SSH service endpoint: {error}"))?;
    let service = Arc::new(Service {
        data_dir,
        pool: Arc::default(),
        gateway: OnceCell::new(),
    });
    let result = serve_links(&service, listener, config, endpoint.token).await;
    let _ = fs::remove_file(service.data_dir.join(ENDPOINT_FILE));
    drop(lock);
    result
}

async fn serve_links(
    service: &Arc<Service>,
    listener: TcpListener,
    config: Arc<server::Config>,
    token: String,
) -> Result<(), String> {
    let mut idle_since = Instant::now();
    let mut reap = tokio::time::interval(Duration::from_secs(2));
    loop {
        tokio::select! {
            result = listener.accept() => {
                let (socket, _) = result.map_err(|error| error.to_string())?;
                let _ = socket.set_nodelay(true);
                let handler = Handler { service: service.clone(), token: token.clone(), scope: None, session: None };
                let config = config.clone();
                tokio::spawn(async move {
                    if let Ok(link) = server::run_stream(config, socket, handler).await {
                        let _ = link.await;
                    }
                });
            }
            _ = reap.tick() => {
                let pool_empty = service.pool.reap();
                if Arc::strong_count(service) > 1 || !pool_empty {
                    idle_since = Instant::now();
                } else if idle_since.elapsed() >= SERVICE_IDLE {
                    return Ok(());
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Scope {
    Session,
    Mcp,
}

struct Binding {
    _managed: Option<crate::ssh_pool::AiChannelLease>,
    forward_only: bool,
    session: Arc<PooledSession>,
    x11: bool,
}

struct Handler {
    service: Arc<Service>,
    token: String,
    scope: Option<Scope>,
    session: Option<Arc<OnceLock<Binding>>>,
}

impl server::Handler for Handler {
    type Error = russh::Error;

    async fn auth_none(&mut self, _: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::reject())
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if password != self.token {
            return Ok(Auth::reject());
        }
        self.scope = match user {
            SESSION_USER => Some(Scope::Session),
            MCP_USER => Some(Scope::Mcp),
            _ => return Ok(Auth::reject()),
        };
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        link: &mut Session,
    ) -> Result<bool, Self::Error> {
        let Some(scope) = self.scope else {
            return Ok(false);
        };
        if let Some(binding) = self.session.as_ref() {
            let Some(binding) = binding.get() else {
                return Ok(false);
            };
            // Exec, shell and SFTP all use session channels. Tunnels use only
            // direct-tcpip and the private reverse-forward control channel.
            if binding.forward_only {
                return Ok(false);
            }
            let Some(lease) = binding.session.desktop_channel() else {
                return Ok(false);
            };
            let Ok(remote) = lease.session.handle.channel_open_session().await else {
                return Ok(false);
            };
            tokio::spawn(relay_session(
                channel,
                remote,
                link.handle(),
                lease,
                binding.x11,
            ));
        } else {
            let binding = Arc::new(OnceLock::new());
            if matches!(scope, Scope::Session) {
                self.session = Some(binding.clone());
            }
            let service = self.service.clone();
            tokio::spawn(handle_request(
                channel,
                link.handle(),
                service,
                scope,
                binding,
            ));
        }
        Ok(true)
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        local: Channel<Msg>,
        host: &str,
        port: u32,
        origin: &str,
        origin_port: u32,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        let Some(Binding { session, .. }) = self.session.as_ref().and_then(|binding| binding.get())
        else {
            return Ok(false);
        };
        let Some(lease) = session.desktop_channel() else {
            return Ok(false);
        };
        let Ok(remote) = lease
            .session
            .handle
            .channel_open_direct_tcpip(host, port, origin, origin_port)
            .await
        else {
            return Ok(false);
        };
        tokio::spawn(async move {
            let _lease = lease;
            let _ =
                tokio::io::copy_bidirectional(&mut local.into_stream(), &mut remote.into_stream())
                    .await;
        });
        Ok(true)
    }

    async fn channel_open_direct_streamlocal(
        &mut self,
        control: Channel<Msg>,
        path: &str,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        if path != REMOTE_FORWARD_CONTROL {
            return Ok(false);
        }
        let Some(Binding { session, .. }) = self.session.as_ref().and_then(|binding| binding.get())
        else {
            return Ok(false);
        };
        let Some(lease) = session.desktop_channel() else {
            return Ok(false);
        };
        tokio::spawn(serve_remote_forward(control, lease));
        Ok(true)
    }
}

async fn serve_remote_forward(control: Channel<Msg>, lease: DesktopChannelLease) {
    let mut control = control.into_stream();
    let Ok(Ok((listen, target))) = timeout(
        Duration::from_secs(5),
        read_json_frame::<(ForwardAddr, ForwardAddr)>(&mut control),
    )
    .await
    else {
        return;
    };
    let session = &lease.session;
    let routes = &session.remote_forwards;
    let (listen, stop) = match routes
        .start(&session.handle, session.retired.subscribe(), listen, target)
        .await
    {
        Ok(forward) => forward,
        Err(error) => {
            let _ = write_json_frame(&mut control, &Err::<u16, _>(error)).await;
            return;
        }
    };

    if write_json_frame(&mut control, &Ok::<_, String>(listen.port))
        .await
        .is_ok()
    {
        let mut retired = session.retired.subscribe();
        let mut byte = [0];
        tokio::select! {
            _ = control.read(&mut byte) => {}
            _ = retired.wait_for(|closed| *closed) => {}
        }
    }
    let result = routes.stop(&session.handle, &listen, stop).await;
    let _ = write_json_frame(&mut control, &result).await;
}

async fn handle_request(
    channel: Channel<Msg>,
    link: server::Handle,
    service: Arc<Service>,
    scope: Scope,
    binding: Arc<OnceLock<Binding>>,
) {
    let mut stream = channel.into_stream();
    let Ok(Ok(request)) = timeout(Duration::from_secs(5), read_json_frame(&mut stream)).await
    else {
        return;
    };
    let mut next_byte = [0];
    let result = tokio::select! {
        result = serve_request(service, scope, request, &binding) => result,
        _ = stream.read(&mut next_byte) => return,
    };
    let Ok((response, retired)) = result else {
        let _ = write_json_frame(&mut stream, &result.map(|(response, _)| response)).await;
        return;
    };
    if write_json_frame(&mut stream, &Ok::<_, String>(response))
        .await
        .is_err()
    {
        return;
    }
    if let Some(mut retired) = retired {
        // This control channel follows the upstream generation and closes the IPC link on retirement.
        let retired = tokio::select! {
            _ = retired.wait_for(|closed| *closed) => true,
            _ = stream.read(&mut next_byte) => false,
        };
        if retired {
            let _ = link
                .disconnect(
                    Disconnect::ByApplication,
                    "Remote SSH session retired".to_string(),
                    String::new(),
                )
                .await;
        }
    }
}

async fn serve_request(
    service: Arc<Service>,
    scope: Scope,
    request: Request,
    binding: &OnceLock<Binding>,
) -> Result<(Response, Option<tokio::sync::watch::Receiver<bool>>), String> {
    match (scope, request) {
        (Scope::Session, Request::DesktopStatus { key }) => {
            Ok((Response::DesktopStatus(service.pool.status(&key)), None))
        }
        (
            Scope::Session,
            Request::Desktop {
                params,
                attempt_id,
                bridge,
            },
        ) => {
            let x11 = params.enable_x11_forwarding;
            let context = KeyboardInteractiveContext {
                data_dir: service.data_dir.clone(),
                from_ai: false,
                command: None,
                attempt_id,
                bridge,
            };
            let session = service.pool.connect(params, context).await?;
            let retired = session.retired.subscribe();
            let trusted = session.trusted.clone();
            let _ = binding.set(Binding {
                session,
                x11,
                forward_only: false,
                _managed: None,
            });
            Ok((Response::Ready(trusted), Some(retired)))
        }
        (
            Scope::Session,
            Request::ManagedSession {
                target,
                key,
                action,
                forward_only,
            },
        ) => {
            let lease = service
                .pool
                .ai_channel(&service.data_dir, &target, Some(action))
                .await?;
            let (_, params) = crate::ai_ssh::ai_connection_params(&service.data_dir, &target)?;
            if params.cache_key() != key {
                return Err("连接已变化".into());
            }
            let session = lease.session.clone();
            let retired = session.retired.subscribe();
            let trusted = session.trusted.clone();
            let _ = binding.set(Binding {
                session,
                x11: false,
                forward_only,
                // The binding's Arc pins the transport. A long-lived tunnel must
                // not reserve an AI command slot after authentication.
                _managed: (!forward_only).then_some(lease),
            });
            Ok((Response::Ready(trusted), Some(retired)))
        }
        (Scope::Mcp, Request::Management(request)) => {
            let result =
                crate::management::handle(&service.data_dir, service.pool.clone(), request).await?;
            Ok((Response::Management(result), None))
        }
        (Scope::Mcp, Request::AiStatus { id, open }) => {
            if open {
                crate::ai_ssh::validate_connection_id(&service.data_dir, &id)?;
            }
            let mut status = service.pool.ai_status(&service.data_dir, &id, open).await?;
            if crate::ai_ssh::validate_connection_id(&service.data_dir, &id).is_err() {
                return Ok((Response::AiStatus(status), None));
            }
            let gateway = service
                .gateway
                .get_or_try_init(|| {
                    mcp_ssh_gateway::start(service.data_dir.clone(), service.pool.clone())
                })
                .await?;
            status.gateway = Some(gateway.info_for(&id));
            Ok((Response::AiStatus(status), None))
        }
        _ => Err("Invalid SSH service request".to_string()),
    }
}

async fn relay_session(
    local: Channel<Msg>,
    remote: Channel<client::Msg>,
    link: server::Handle,
    lease: DesktopChannelLease,
    x11: bool,
) {
    let id = local.id();
    let x11_counter = x11.then(|| lease.session.x11_leases.clone());
    let mut x11_requested = false;
    let pending = StdMutex::new(VecDeque::new());
    let (mut local_read, local_write) = local.split();
    let (mut remote_read, remote_write) = remote.split();
    let send = async {
        loop {
            let result = match local_read.wait().await {
                Some(ChannelMsg::SetEnv {
                    variable_name,
                    variable_value,
                    ..
                }) => {
                    remote_write
                        .set_env(false, variable_name, variable_value)
                        .await
                }
                Some(ChannelMsg::RequestPty {
                    term,
                    col_width,
                    row_height,
                    pix_width,
                    pix_height,
                    mut terminal_modes,
                    ..
                }) => {
                    terminal_modes.truncate(
                        terminal_modes
                            .iter()
                            .position(|(mode, _)| *mode == Pty::TTY_OP_END)
                            .unwrap_or(terminal_modes.len()),
                    );
                    pending.lock().unwrap().push_back(false);
                    remote_write
                        .request_pty(
                            true,
                            &term,
                            col_width,
                            row_height,
                            pix_width,
                            pix_height,
                            &terminal_modes,
                        )
                        .await
                }
                Some(ChannelMsg::RequestX11 {
                    single_connection,
                    x11_authentication_protocol,
                    x11_authentication_cookie,
                    x11_screen_number,
                    ..
                }) => {
                    let Some(counter) = x11_counter.as_ref() else {
                        break;
                    };
                    if !x11_requested {
                        counter.fetch_add(1, Ordering::Relaxed);
                        x11_requested = true;
                    }
                    pending.lock().unwrap().push_back(false);
                    remote_write
                        .request_x11(
                            true,
                            single_connection,
                            x11_authentication_protocol,
                            x11_authentication_cookie,
                            x11_screen_number,
                        )
                        .await
                }
                Some(ChannelMsg::WindowChange {
                    col_width,
                    row_height,
                    pix_width,
                    pix_height,
                }) => {
                    remote_write
                        .window_change(col_width, row_height, pix_width, pix_height)
                        .await
                }
                Some(ChannelMsg::RequestShell { .. }) => {
                    pending.lock().unwrap().push_back(true);
                    remote_write.request_shell(true).await
                }
                Some(ChannelMsg::Exec { command, .. }) => {
                    pending.lock().unwrap().push_back(true);
                    remote_write.exec(true, command).await
                }
                Some(ChannelMsg::RequestSubsystem { name, .. }) => {
                    pending.lock().unwrap().push_back(true);
                    remote_write.request_subsystem(true, name).await
                }
                Some(ChannelMsg::Signal { signal }) => remote_write.signal(signal).await,
                msg => {
                    if !mcp_ssh_gateway::forward_to_remote(msg, &remote_write).await {
                        break;
                    }
                    Ok(())
                }
            };
            if result.is_err() {
                break;
            }
        }
    };
    let receive = async {
        loop {
            match remote_read.wait().await {
                Some(ChannelMsg::Success) => {
                    pending.lock().unwrap().pop_front();
                    let _ = link.channel_success(id).await;
                }
                Some(ChannelMsg::Failure) => {
                    let terminal = pending.lock().unwrap().pop_front() == Some(true);
                    let _ = link.channel_failure(id).await;
                    if terminal {
                        break;
                    }
                }
                msg => {
                    if !mcp_ssh_gateway::forward_to_local(msg, &local_write).await {
                        break;
                    }
                }
            }
        }
    };
    tokio::select! { _ = send => {}, _ = receive => {} }
    if x11_requested {
        if let Some(counter) = x11_counter {
            counter.fetch_sub(1, Ordering::Relaxed);
        }
    }
    let _ = remote_write.close().await;
    let _ = local_write.close().await;
}
