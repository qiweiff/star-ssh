pub(crate) mod rules;

use crate::{local_ipc::read_json_frame, pure_ssh::SharedSshSession, ssh_service};
use crate::{management::ForwardGrant, session::SshState};
use russh::{client, Channel, ChannelStream};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{oneshot, watch, Mutex as AsyncMutex},
    task::JoinSet,
    time::{timeout, Duration},
};

// Bound both the per-transport route lock and the desktop rule update lock.
const REMOTE_REPLY_TIMEOUT: Duration = Duration::from_secs(10);
const FORWARD_CONTROL_TIMEOUT: Duration = Duration::from_secs(15);

pub(crate) type StopAck = oneshot::Sender<Result<(), String>>;

#[derive(Clone, Deserialize, Eq, Hash, PartialEq, Serialize)]
pub(crate) struct ForwardAddr {
    pub(crate) host: String,
    pub(crate) port: u16,
}

impl std::fmt::Display for ForwardAddr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.host.contains(':') {
            write!(f, "[{}]:{}", self.host, self.port)
        } else {
            write!(f, "{}:{}", self.host, self.port)
        }
    }
}

#[derive(Clone)]
struct RemoteRoute {
    target: ForwardAddr,
    stopped: watch::Receiver<()>,
}

#[derive(Default)]
pub(crate) struct RemoteForwardRoutes {
    routes: AsyncMutex<HashMap<ForwardAddr, RemoteRoute>>,
}

impl RemoteForwardRoutes {
    pub(crate) async fn start(
        &self,
        session: &SharedSshSession,
        mut retired: watch::Receiver<bool>,
        mut listen: ForwardAddr,
        target: ForwardAddr,
    ) -> Result<(ForwardAddr, watch::Sender<()>), String> {
        let mut routes = self.routes.lock().await;
        if routes.contains_key(&listen) {
            return Err(format!("Remote address {listen} is already forwarded"));
        }
        let mut request = Box::pin({
            let session = session.clone();
            let addr = listen.clone();
            async move { session.tcpip_forward(addr.host, u32::from(addr.port)).await }
        });
        let port = match timeout(REMOTE_REPLY_TIMEOUT, &mut request).await {
            Ok(result) => result
                .map_err(|error| format!("SSH server could not listen on {listen}: {error}"))?,
            Err(_) => {
                // A late success can allocate a real listener even after the caller gave up.
                let session = session.clone();
                tokio::spawn(async move {
                    let result = tokio::select! {
                        _ = retired.wait_for(|closed| *closed) => return,
                        result = request => result,
                    };
                    if let Ok(port) = result {
                        let port = if listen.port == 0 {
                            port
                        } else {
                            u32::from(listen.port)
                        };
                        let _ = timeout(
                            REMOTE_REPLY_TIMEOUT,
                            session.cancel_tcpip_forward(listen.host, port),
                        )
                        .await;
                    }
                });
                return Err("远端端口转发启动超时，请核实监听状态".into());
            }
        };
        if listen.port == 0 {
            listen.port = u16::try_from(port)
                .ok()
                .filter(|port| *port != 0)
                .ok_or("SSH server did not return a valid allocated port")?;
            if routes.contains_key(&listen) {
                return Err(format!(
                    "SSH server returned an already forwarded address {listen}"
                ));
            }
        }
        let (stop, stopped) = watch::channel(());
        routes.insert(listen.clone(), RemoteRoute { target, stopped });
        Ok((listen, stop))
    }

    pub(crate) async fn stop(
        &self,
        session: &SharedSshSession,
        listen: &ForwardAddr,
        stop: watch::Sender<()>,
    ) -> Result<(), String> {
        drop(stop);
        let mut routes = self.routes.lock().await;
        routes.remove(listen);
        timeout(
            REMOTE_REPLY_TIMEOUT,
            session.cancel_tcpip_forward(&listen.host, u32::from(listen.port)),
        )
        .await
        .map_err(|_| "远端端口转发停止超时，请核实监听状态".to_owned())?
        .map_err(|error| format!("SSH server could not release {listen}: {error}"))
    }

    pub(crate) fn relay(self: Arc<Self>, channel: Channel<client::Msg>, host: String, port: u16) {
        // Complete the channel callback before waiting for a pending listener registration.
        tokio::spawn(async move {
            let route = self
                .routes
                .lock()
                .await
                .get(&ForwardAddr { host, port })
                .cloned();
            let mut channel = channel.into_stream();
            let Some(RemoteRoute {
                target,
                mut stopped,
            }) = route
            else {
                return;
            };
            let transfer = async {
                let mut tcp = TcpStream::connect((target.host.as_str(), target.port)).await?;
                tokio::io::copy_bidirectional(&mut tcp, &mut channel).await
            };
            tokio::select! {
                biased;
                _ = stopped.changed() => {}
                result = transfer => {
                    if let Err(error) = result {
                        eprintln!("Remote port forward to {target} failed: {error}");
                    }
                }
            }
        });
    }
}

#[derive(Default)]
pub(crate) struct PortForwardState {
    forwards: Mutex<HashMap<String, ForwardRecord>>,
    rule_updates: AsyncMutex<()>,
}

struct ForwardRecord {
    stop_tx: oneshot::Sender<StopAck>,
    info: RunningForward,
}

#[derive(Clone)]
pub(crate) struct RunningForward {
    id: String,
    rule_id: String,
    owner: ForwardOwner,
    listen_addr: ForwardAddr,
}

impl PortForwardState {
    pub(crate) fn insert(&self, stop_tx: oneshot::Sender<StopAck>, info: RunningForward) {
        self.forwards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(info.id.clone(), ForwardRecord { stop_tx, info });
    }

    fn remove(&self, id: &str) -> Option<ForwardRecord> {
        self.forwards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)
    }

    pub(crate) fn abort_all_for_session(&self, session_id: &str) {
        self.forwards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, record| !matches!(&record.info.owner, ForwardOwner::Desktop(id) if id == session_id));
    }

    fn running(&self, rule_id: &str) -> Option<RunningForward> {
        self.forwards
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .find(|record| record.info.rule_id == rule_id)
            .map(|record| record.info.clone())
    }
}

/// A bare port or ":port" listens on or connects to IPv4 loopback.
fn parse_addr(raw: &str) -> Result<ForwardAddr, String> {
    let addr = raw.trim();
    let (host, port) = addr.rsplit_once(':').unwrap_or(("", addr));
    let host = if host.is_empty() {
        "127.0.0.1"
    } else {
        host.strip_prefix('[')
            .and_then(|host| host.strip_suffix(']'))
            .unwrap_or(host)
    };
    let port = port
        .parse()
        .map_err(|_| format!("Invalid port in '{raw}'"))?;
    Ok(ForwardAddr {
        host: host.to_string(),
        port,
    })
}

pub(crate) async fn run_local_forward(
    session: SharedSshSession,
    listener: TcpListener,
    target: ForwardAddr,
    mut stop_rx: oneshot::Receiver<StopAck>,
) {
    let mut relays = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            stop = &mut stop_rx => {
                drop(listener);
                relays.shutdown().await;
                if let Ok(ack) = stop {
                    let _ = ack.send(Ok(()));
                }
                break;
            }
            _ = relays.join_next(), if !relays.is_empty() => {}
            accept_result = listener.accept() => {
                match accept_result {
                    Ok((mut stream, peer)) => {
                        let session = Arc::clone(&session);
                        let target = target.clone();
                        relays.spawn(async move {
                            let channel = session.channel_open_direct_tcpip(
                                target.host, u32::from(target.port), peer.ip().to_string(), u32::from(peer.port()),
                            ).await;
                            match channel {
                                Ok(channel) => {
                                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut channel.into_stream()).await;
                                }
                                Err(error) => eprintln!("direct-tcpip channel open failed: {error}"),
                            }
                        });
                    }
                    Err(error) => eprintln!("port-forward accept error: {error}"),
                }
            }
        }
    }
}

async fn run_remote_forward(
    mut control: ChannelStream<client::Msg>,
    stop_rx: oneshot::Receiver<StopAck>,
) {
    let mut byte = [0];
    let stop = tokio::select! {
        stop = stop_rx => stop,
        _ = control.read(&mut byte) => return,
    };
    let result = timeout(FORWARD_CONTROL_TIMEOUT, stop_remote_forward(&mut control))
        .await
        .unwrap_or_else(|_| Err("远端端口转发停止超时，请核实监听状态".into()));
    if let Ok(ack) = stop {
        let _ = ack.send(result);
    } else if let Err(error) = result {
        eprintln!("remote port forward cleanup failed: {error}");
    }
}

pub(crate) async fn stop_remote_forward(
    control: &mut ChannelStream<client::Msg>,
) -> Result<(), String> {
    control
        .shutdown()
        .await
        .map_err(|error| error.to_string())?;
    read_json_frame::<Result<(), String>>(control).await?
}

enum Forward {
    Local(TcpListener, SharedSshSession, ForwardAddr),
    Remote(ChannelStream<client::Msg>),
}

impl Forward {
    async fn run(self, stop_rx: oneshot::Receiver<StopAck>) {
        match self {
            Self::Local(listener, session, target) => {
                run_local_forward(session, listener, target, stop_rx).await;
            }
            Self::Remote(control) => run_remote_forward(control, stop_rx).await,
        }
    }
}

fn generate_forward_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let id = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("pf-{id:016x}")
}

#[derive(Clone)]
pub(crate) enum ForwardOwner {
    Desktop(String),
    Mcp(ForwardGrant),
}

impl ForwardOwner {
    fn matches(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Desktop(a), Self::Desktop(b)) => a == b,
            (Self::Mcp(a), Self::Mcp(b)) => a.same_target(b),
            _ => false,
        }
    }
}

enum ForwardLink {
    Desktop(SharedSshSession),
    Mcp(ssh_service::ManagedLink),
}

impl ForwardLink {
    fn session(&self) -> &SharedSshSession {
        match self {
            Self::Desktop(session) => session,
            Self::Mcp(link) => &link.0,
        }
    }
}

async fn start_port_forward(
    state: &SshState,
    owner: &ForwardOwner,
    link: ForwardLink,
    rule: &rules::PortForwardRule,
) -> Result<RunningForward, String> {
    let session = link.session();
    let mut listen = rule.listen_addr.clone();
    let target = rule.target_addr.clone();

    let forward = match rule.forward_type {
        rules::ForwardType::Local => {
            let listener = timeout(
                FORWARD_CONTROL_TIMEOUT,
                TcpListener::bind((listen.host.as_str(), listen.port)),
            )
            .await
            .map_err(|_| "本地端口转发启动超时，请核实监听状态".to_owned())?
            .map_err(|error| format!("Cannot bind local address {listen}: {error}"))?;
            listen.port = listener
                .local_addr()
                .map_err(|error| error.to_string())?
                .port();
            Forward::Local(listener, session.clone(), target)
        }
        rules::ForwardType::Remote => {
            let (port, control) = timeout(
                FORWARD_CONTROL_TIMEOUT,
                ssh_service::open_remote_forward(session, &listen, &target),
            )
            .await
            .map_err(|_| "远端端口转发启动超时，请核实监听状态".to_owned())??;
            listen.port = port;
            Forward::Remote(control)
        }
    };

    let id = generate_forward_id();
    let (stop_tx, stop_rx) = oneshot::channel();
    let info = RunningForward {
        id: id.clone(),
        rule_id: rule.id.clone(),
        owner: owner.clone(),
        listen_addr: listen,
    };

    let registered = match owner {
        ForwardOwner::Desktop(session_id) => {
            state.register_port_forward(session_id, stop_tx, info.clone())
        }
        ForwardOwner::Mcp(grant) => grant
            .verify()
            .map(|()| state.port_forward_state.insert(stop_tx, info.clone())),
    };
    if let Err(error) = registered {
        // A remote listener may already exist. Send the normal shutdown request.
        forward.run(stop_rx).await;
        return Err(error);
    }
    let forwards = Arc::downgrade(&state.port_forward_state);
    let owner = owner.clone();
    tokio::spawn(async move {
        // Keep the IPC lease until the listener and its active relays have stopped.
        let run = forward.run(stop_rx);
        tokio::pin!(run);
        if let ForwardOwner::Mcp(grant) = owner {
            tokio::select! {
                _ = &mut run => {}
                _ = grant.wait_invalid(link.session()) => {
                    if let Some(state) = forwards.upgrade() {
                        state.remove(&id);
                    }
                    run.await;
                }
            }
        } else {
            run.await;
        }
        if let Some(state) = forwards.upgrade() {
            state.remove(&id);
        }
    });
    Ok(info)
}

async fn stop_port_forward(state: &PortForwardState, id: &str) -> Result<(), String> {
    let Some(record) = state.remove(id) else {
        return Ok(());
    };
    let (ack, confirmed) = oneshot::channel();
    if record.stop_tx.send(ack).is_err() {
        return Ok(());
    }
    confirmed.await.unwrap_or(Ok(()))
}
