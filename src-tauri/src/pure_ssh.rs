use crate::{
    keyboard_interactive::{self, KeyboardInteractiveContext, KeyboardInteractivePrompt},
    models::{ConnectRequest, ConnectionConfig},
    port_forward::RemoteForwardRoutes,
    ssh_totp::SshTotp,
    x11::{forward_x11_channel, parse_x11_display, X11ForwardTarget},
};
use russh::{
    client::{self, AuthResult, KeyboardInteractiveAuthResponse},
    keys::decode_secret_key,
    keys::PrivateKeyWithHashAlg,
    Channel, ChannelMsg, Disconnect, MethodKind, Sig,
};
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tokio::{sync::Mutex as AsyncMutex, time::timeout};

const SSH_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const SSH_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(180);

pub(crate) type SharedSshSession = Arc<client::Handle<SshClient>>;

// Desktop caches local IPC links and SFTP channels. Only the service caches remote SSH connections.
struct CachedDesktopLink {
    trusted: Option<crate::host_keys::TrustedHost>,
    session: Option<SharedSshSession>,
    last_used: Instant,
}

type DesktopLinkEntry = Arc<AsyncMutex<CachedDesktopLink>>;

static DESKTOP_LINKS: OnceLock<Mutex<HashMap<String, DesktopLinkEntry>>> = OnceLock::new();

pub(crate) enum SshClient {
    Service {
        fingerprint: String,
    },
    Remote {
        connection_id: Option<String>,
        verified: Arc<OnceLock<crate::host_keys::TrustedHost>>,
        host: String,
        port: u16,
        username: String,
        context: KeyboardInteractiveContext,
        x11: Option<(X11ForwardTarget, Arc<AtomicUsize>)>,
        remote_forwards: Arc<RemoteForwardRoutes>,
    },
}

impl SshClient {
    pub(crate) fn for_service(fingerprint: String) -> Self {
        Self::Service { fingerprint }
    }
}

impl client::Handler for SshClient {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKey,
    ) -> Result<bool, Self::Error> {
        let fingerprint = server_public_key
            .fingerprint(russh::keys::HashAlg::Sha256)
            .to_string();
        match self {
            Self::Service {
                fingerprint: expected,
            } => Ok(*expected == fingerprint),
            Self::Remote {
                connection_id,
                verified,
                host,
                port,
                username,
                context,
                ..
            } => {
                let trusted = crate::host_keys::verify(
                    connection_id.as_deref(),
                    host,
                    *port,
                    username,
                    fingerprint,
                    context,
                )
                .await
                .map_err(|error| russh::Error::from(std::io::Error::other(error)))?;
                Ok(verified.get_or_init(|| trusted.clone()) == &trusted)
            }
        }
    }

    async fn server_channel_open_x11(
        &mut self,
        channel: Channel<client::Msg>,
        _originator_address: &str,
        _originator_port: u32,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if let Self::Remote {
            x11: Some((target, leases)),
            ..
        } = self
        {
            if leases.load(Ordering::Relaxed) > 0 {
                let target = target.clone();
                tokio::spawn(async move { forward_x11_channel(channel, target).await });
                return Ok(());
            }
        }
        channel.close().await?;
        Ok(())
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if let (
            Self::Remote {
                remote_forwards, ..
            },
            Ok(port),
        ) = (self, u16::try_from(connected_port))
        {
            remote_forwards
                .clone()
                .relay(channel, connected_address.to_string(), port);
        } else {
            channel.close().await?;
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct SshConnectionParams {
    id: Option<String>,
    host: String,
    port: u16,
    username: String,
    auth_type: String,
    password: String,
    private_key: String,
    private_key_passphrase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    totp_secret: Option<String>,
    pub(crate) enable_x11_forwarding: bool,
    x11_display: String,
}

impl From<&ConnectRequest> for SshConnectionParams {
    fn from(value: &ConnectRequest) -> Self {
        Self {
            id: value.id.clone().or_else(|| value.host_key_connection_id.clone()),
            host: value.host.clone(),
            port: value.port,
            username: value.username.clone(),
            auth_type: value.auth_type.clone(),
            password: value.password.clone(),
            private_key: value.private_key.clone(),
            private_key_passphrase: value.private_key_passphrase.clone(),
            totp_secret: value.totp_secret.clone(),
            enable_x11_forwarding: value.enable_x11_forwarding,
            x11_display: value.x11_display.clone(),
        }
    }
}

impl From<&ConnectionConfig> for SshConnectionParams {
    fn from(value: &ConnectionConfig) -> Self {
        Self {
            id: value.id.clone().or_else(|| value.host_key_connection_id.clone()),
            host: value.host.clone(),
            port: value.port,
            username: value.username.clone(),
            auth_type: value.auth_type.clone(),
            password: value.password.clone(),
            private_key: value.private_key.clone(),
            private_key_passphrase: value.private_key_passphrase.clone(),
            totp_secret: value.totp_secret.clone(),
            enable_x11_forwarding: value.enable_x11_forwarding,
            x11_display: value.x11_display.clone(),
        }
    }
}

type VerifiedSession = (client::Handle<SshClient>, crate::host_keys::TrustedHost);

pub(crate) async fn connect_authenticated(
    params: &SshConnectionParams,
    context: KeyboardInteractiveContext,
    x11: Option<(X11ForwardTarget, Arc<AtomicUsize>)>,
    remote_forwards: Arc<RemoteForwardRoutes>,
) -> Result<VerifiedSession, String> {
    connect_with_authentication(params, context, x11, remote_forwards, AuthRequirement::Normal).await
}

#[derive(Clone, Copy)]
enum AuthRequirement {
    Normal,
    KeyOnly,
    PasswordMethodsDisabled,
}

pub(crate) async fn connect_key_only(
    connection: &ConnectionConfig,
    context: KeyboardInteractiveContext,
    require_password_methods_disabled: bool,
) -> Result<client::Handle<SshClient>, String> {
    if connection.auth_type != "privateKey" {
        return Err("请选择 SSH 私钥进行验证".to_string());
    }
    connect_with_authentication(
        &SshConnectionParams::from(connection),
        context,
        None,
        Arc::new(RemoteForwardRoutes::default()),
        if require_password_methods_disabled {
            AuthRequirement::PasswordMethodsDisabled
        } else {
            AuthRequirement::KeyOnly
        },
    )
    .await.map(|(session, _)| session)
}

async fn connect_with_authentication(
    params: &SshConnectionParams,
    context: KeyboardInteractiveContext,
    x11: Option<(X11ForwardTarget, Arc<AtomicUsize>)>,
    remote_forwards: Arc<RemoteForwardRoutes>,
    requirement: AuthRequirement,
) -> Result<VerifiedSession, String> {
    let verified = Arc::new(OnceLock::new());
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..client::Config::default()
    };
    let socket = timeout(
        SSH_CONNECT_TIMEOUT,
        tokio::net::TcpStream::connect((params.host.as_str(), params.port)),
    )
    .await
    .map_err(|_| "SSH TCP connection timed out after 30s".to_string())?
    .map_err(|error| format!("SSH connection failed: {error}"))?;
    if config.nodelay {
        let _ = socket.set_nodelay(true);
    }
    // Leave time for an explicit host-key decision without slowing unreachable TCP targets.
    let mut session = timeout(
        SSH_HANDSHAKE_TIMEOUT,
        client::connect_stream(
            Arc::new(config),
            socket,
            SshClient::Remote {
                connection_id: params.id.clone(),
                verified: verified.clone(),
                x11,
                remote_forwards,
                host: params.host.clone(),
                port: params.port,
                username: params.username.clone(),
                context: context.clone(),
            },
        ),
    )
    .await
    .map_err(|_| {
        format!(
            "SSH connection timed out after {}s",
            SSH_HANDSHAKE_TIMEOUT.as_secs()
        )
    })?
    .map_err(|error| format!("SSH connection failed: {error}"))?;

    if matches!(requirement, AuthRequirement::PasswordMethodsDisabled) {
        let result = session
            .authenticate_none(&params.username)
            .await
            .map_err(|error| format!("检查远端 SSH 认证方式失败：{error}"))?;
        match result {
            AuthResult::Failure { remaining_methods, .. }
                if !remaining_methods.contains(&MethodKind::Password)
                    && !remaining_methods.contains(&MethodKind::KeyboardInteractive) => {}
            _ => return Err("新连接仍接受免认证、密码或键盘交互登录".to_string()),
        }
    }
    let authenticated = authenticate_session(
        &mut session,
        params,
        &context,
        matches!(requirement, AuthRequirement::Normal),
    )
    .await?;
    if !authenticated {
        return Err("SSH authentication failed".to_string());
    }

    let trusted = verified.get().ok_or("SSH 未完成主机身份核验")?.clone();
    if params.trusted_host(&context.data_dir)?.as_ref() != Some(&trusted) {
        return Err("身份验证期间服务器指纹已变化，请重新连接".into());
    }
    Ok((session, trusted))
}

async fn authenticate_session(
    session: &mut client::Handle<SshClient>,
    params: &SshConnectionParams,
    context: &KeyboardInteractiveContext,
    allow_interactive_fallback: bool,
) -> Result<bool, String> {
    let result = match params.auth_type.as_str() {
        "privateKey" => {
            let passphrase = params
                .private_key_passphrase
                .as_deref()
                .filter(|value| !value.is_empty());
            let key = decode_secret_key(&params.private_key, passphrase)
                .map_err(|error| format!("SSH private key parse failed: {error}"))?;
            let hash_alg = session
                .best_supported_rsa_hash()
                .await
                .map_err(|error| format!("SSH algorithm negotiation failed: {error}"))?
                .flatten();

            session
                .authenticate_publickey(
                    params.username.clone(),
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg),
                )
                .await
                .map_err(|error| format!("SSH private key authentication failed: {error}"))?
        }
        "keyboardInteractive" => {
            return authenticate_keyboard_interactive(session, params, context).await;
        }
        "password" => session
            .authenticate_password(params.username.clone(), params.password.clone())
            .await
            .map_err(|error| format!("SSH password authentication failed: {error}"))?,
        auth_type => return Err(format!("Unsupported SSH authentication type: {auth_type}")),
    };

    match result {
        AuthResult::Success => Ok(true),
        AuthResult::Failure {
            remaining_methods,
            partial_success: true,
        } if allow_interactive_fallback && remaining_methods.contains(&MethodKind::KeyboardInteractive) => {
            authenticate_keyboard_interactive(session, params, context).await
        }
        AuthResult::Failure {
            remaining_methods,
            partial_success,
        } if !allow_interactive_fallback => {
            let reason = if partial_success {
                "服务器已接受此密钥，但要求继续完成其他认证步骤。"
            } else if !remaining_methods.contains(&MethodKind::PublicKey) {
                "服务器未允许当前连接使用公钥认证。请检查「登录设置」中的 SSH 登录规则。"
            } else {
                "服务器拒绝了此密钥。请检查「登录凭据」中的公钥文件权限，以及此账号的 SSH 登录规则。"
            };
            Err(reason.to_string())
        }
        AuthResult::Failure { .. } => Ok(false),
    }
}

async fn authenticate_keyboard_interactive(
    session: &mut client::Handle<SshClient>,
    params: &SshConnectionParams,
    context: &KeyboardInteractiveContext,
) -> Result<bool, String> {
    let totp = params
        .totp_secret
        .as_deref()
        .map(SshTotp::parse)
        .transpose()?;
    let mut auth_response = session
        .authenticate_keyboard_interactive_start(params.username.clone(), None::<String>)
        .await
        .map_err(|error| format!("SSH keyboard-interactive authentication failed: {error}"))?;
    let mut received_challenge = false;
    let mut attempted_password = false;
    let mut attempted_totp = false;

    loop {
        match auth_response {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure {
                remaining_methods, ..
            } => {
                // Some servers require the SSH password method before enabling
                // keyboard-interactive for the second factor. Only fall back
                // before a challenge, and never retry a rejected credential.
                if received_challenge
                    || attempted_password
                    || !remaining_methods.contains(&MethodKind::Password)
                {
                    return Ok(false);
                }
                attempted_password = true;
                let password = if params.password.is_empty() {
                    let mut supplied = keyboard_interactive::request_responses(
                        &params.host,
                        params.port,
                        &params.username,
                        "SSH authentication".to_string(),
                        String::new(),
                        vec![KeyboardInteractivePrompt {
                            prompt: "Password:".to_string(),
                            echo: false,
                        }],
                        context,
                    )
                    .await?;
                    if supplied.len() != 1 {
                        return Err(
                            "SSH password response count does not match the prompt".to_string()
                        );
                    }
                    supplied.remove(0)
                } else {
                    params.password.clone()
                };
                match session
                    .authenticate_password(params.username.clone(), password)
                    .await
                    .map_err(|error| format!("SSH password authentication failed: {error}"))?
                {
                    AuthResult::Success => return Ok(true),
                    AuthResult::Failure {
                        remaining_methods,
                        partial_success: true,
                    } if remaining_methods.contains(&MethodKind::KeyboardInteractive) => {
                        auth_response = session
                            .authenticate_keyboard_interactive_start(
                                params.username.clone(),
                                None::<String>,
                            )
                            .await
                            .map_err(|error| {
                                format!("SSH keyboard-interactive authentication failed: {error}")
                            })?;
                    }
                    AuthResult::Failure { .. } => return Ok(false),
                }
            }
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                received_challenge = true;
                // Reserve at most one automatic OTP per authentication. Generate it
                // after any manual prompts so it is still current when submitted.
                let automatic_totp = totp.as_ref().and_then(|totp| {
                    if attempted_totp {
                        return None;
                    }
                    let index = prompts
                        .iter()
                        .position(|prompt| is_totp_prompt(&prompt.prompt))?;
                    attempted_totp = true;
                    Some((index, totp))
                });
                let mut responses = prompts
                    .iter()
                    .enumerate()
                    .map(|(index, prompt)| {
                        if automatic_totp.is_some_and(|(totp_index, _)| index == totp_index) {
                            Some(String::new())
                        } else {
                            automatic_keyboard_interactive_response(
                                &prompt.prompt,
                                &params.password,
                            )
                        }
                    })
                    .collect::<Vec<_>>();
                let interactive_prompts = prompts
                    .iter()
                    .zip(&responses)
                    .filter(|(_, response)| response.is_none())
                    .map(|(prompt, _)| KeyboardInteractivePrompt {
                        prompt: prompt.prompt.clone(),
                        echo: prompt.echo,
                    })
                    .collect::<Vec<_>>();

                if !interactive_prompts.is_empty() {
                    let supplied = keyboard_interactive::request_responses(
                        &params.host,
                        params.port,
                        &params.username,
                        name,
                        instructions,
                        interactive_prompts,
                        context,
                    )
                    .await?;
                    if supplied.len() != responses.iter().filter(|value| value.is_none()).count() {
                        return Err(
                            "SSH keyboard-interactive response count does not match the prompts"
                                .to_string(),
                        );
                    }
                    let mut supplied = supplied.into_iter();
                    for response in &mut responses {
                        if response.is_none() {
                            *response = supplied.next();
                        }
                    }
                }

                if let Some((index, totp)) = automatic_totp {
                    responses[index] = Some(totp.current_code()?);
                }
                auth_response = session
                    .authenticate_keyboard_interactive_respond(
                        responses
                            .into_iter()
                            .map(Option::unwrap_or_default)
                            .collect(),
                    )
                    .await
                    .map_err(|error| {
                        format!("SSH keyboard-interactive authentication failed: {error}")
                    })?;
            }
        }
    }
}

fn is_totp_prompt(prompt: &str) -> bool {
    // OpenSSH may prefix the challenge with "(user@host)".
    let prompt = prompt
        .strip_prefix('(')
        .and_then(|prompt| prompt.split_once(')'))
        .filter(|(target, _)| target.contains('@'))
        .map_or(prompt, |(_, challenge)| challenge)
        .to_lowercase();
    let one_time_passwords = [
        "one-time password", "one time password", "一次性密码", "一次性口令",
    ];
    let mut without_otp_password = prompt.clone();
    for marker in one_time_passwords {
        without_otp_password = without_otp_password.replace(marker, "");
    }
    if [
        "password", "密码", "recovery", "backup", "scratch", "sms", "email", "push", "hotp",
        "恢复码", "备用码", "短信", "邮箱",
    ]
    .iter()
    .any(|marker| without_otp_password.contains(marker))
    {
        return false;
    }
    one_time_passwords.iter().any(|marker| prompt.contains(marker))
        || [
            "one-time code", "one time code", "verification code", "authenticator code",
            "2fa code", "验证码", "动态口令",
        ]
            .iter()
            .any(|marker| prompt.contains(marker))
        || prompt
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|word| matches!(word, "otp" | "totp"))
}

fn automatic_keyboard_interactive_response(
    prompt: &str,
    configured_password: &str,
) -> Option<String> {
    if prompt.is_empty() {
        return Some(String::new());
    }
    let normalized = prompt.to_lowercase();
    let is_dynamic_challenge = [
        "one-time",
        "one time",
        "otp",
        "oath",
        "verification code",
        "authenticator",
        "token",
        "验证码",
        "动态口令",
        "一次性",
    ]
    .iter()
    .any(|marker| normalized.contains(marker));
    if is_dynamic_challenge {
        return None;
    }

    let is_password = normalized.contains("password") || normalized.contains("密码");
    if is_password && !configured_password.is_empty() {
        Some(configured_password.to_string())
    } else {
        None
    }
}

// Forwarding must bind to the current verified desktop transport, even when
// an older terminal was kept open through a host key rotation.
pub(crate) async fn current_desktop_session(
    params: &SshConnectionParams,
    pin: Option<&crate::host_keys::TrustedHost>,
) -> Result<SharedSshSession,String> {
    let entry=desktop_link_entry(&params.cache_key())?;
    let current=entry.lock().await;
    if pin.is_none() || current.trusted.as_ref()!=pin {return Err("请重新打开桌面终端并核对指纹".into())}
    current.session.clone().ok_or_else(||"请先打开桌面终端".into())
}

pub(crate) async fn connect_cached(
    params: &SshConnectionParams,
) -> Result<SharedSshSession, String> {
    connect_cached_for_attempt(params, None).await
}

pub(crate) async fn connect_cached_for_attempt(
    params: &SshConnectionParams,
    attempt_id: Option<&str>,
) -> Result<SharedSshSession, String> {
    if let Some(scoped) = crate::management::scoped_session(params) {return scoped;}
    start_link_reaper();
    let cache_key = params.cache_key();
    let entry = desktop_link_entry(&cache_key)?;
    let mut current = entry.lock().await;
    current.last_used = Instant::now();
    let root = crate::ssh_service::desktop_data_dir()?;
    if let Some(session) = current.session.as_ref() {
        if !session.is_closed() && current.trusted.is_some() && params.trusted_host(root)? == current.trusted {
            return Ok(session.clone());
        }
    }

    if let Some(session) = current.session.take() {
        crate::sftp_files::invalidate_sftp_cache(params);
        // Existing channels may still be using a link that no longer qualifies for reuse.
        if session.is_closed() {
            disconnect(&session).await;
        }
    }
    let (session, trusted) = crate::ssh_service::connect_desktop(params, attempt_id).await?;
    let session = Arc::new(session);
    current.trusted = Some(trusted);
    current.session = Some(session.clone());
    current.last_used = Instant::now();
    Ok(session)
}

pub(crate) async fn invalidate_cached_session_if_closed(
    params: &SshConnectionParams,
    session: &SharedSshSession,
) {
    if !session.is_closed() {
        return;
    }
    let Ok(entry) = desktop_link_entry(&params.cache_key()) else {
        return;
    };
    let mut current = entry.lock().await;
    // An old channel closing must never invalidate a freshly reconnected session.
    if current
        .session
        .as_ref()
        .is_some_and(|cached| Arc::ptr_eq(cached, session))
    {
        current.session.take();
        crate::sftp_files::invalidate_sftp_cache(params);
    }
}

pub(crate) async fn open_sftp(session: &client::Handle<SshClient>) -> Result<SftpSession, String> {
    let channel = session
        .channel_open_session()
        .await
        .map_err(|error| format!("Could not open SSH channel: {error}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("Could not start SFTP subsystem: {error}"))?;
    SftpSession::new(channel.into_stream())
        .await
        .map_err(|error| format!("Could not open SFTP: {error}"))
}

fn desktop_links() -> &'static Mutex<HashMap<String, DesktopLinkEntry>> {
    DESKTOP_LINKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn desktop_link_entry(cache_key: &str) -> Result<DesktopLinkEntry, String> {
    let mut cache = desktop_links()
        .lock()
        .map_err(|_| "SSH session cache is unavailable".to_string())?;
    Ok(cache
        .entry(cache_key.to_string())
        .or_insert_with(|| {
            Arc::new(AsyncMutex::new(CachedDesktopLink {
                trusted: None,
                session: None,
                last_used: Instant::now(),
            }))
        })
        .clone())
}

const LINK_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
static CACHE_REAPER: OnceLock<()> = OnceLock::new();

fn idle_session_expired(since: &mut Instant, last_used: Instant, now: Instant) -> bool {
    *since = (*since).max(last_used);
    now.saturating_duration_since(*since) >= LINK_IDLE_TIMEOUT
}

fn start_link_reaper() {
    CACHE_REAPER.get_or_init(|| {
        tokio::spawn(async {
            let mut idle_since = HashMap::<String, Instant>::new();
            let mut interval = tokio::time::interval(Duration::from_secs(15));
            loop {
                interval.tick().await;
                let mut retired = Vec::new();
                if let Ok(mut cache) = desktop_links().lock() {
                    cache.retain(|key, entry| {
                        if Arc::strong_count(entry) != 1 {
                            idle_since.remove(key);
                            return true;
                        }
                        let Ok(mut current) = entry.try_lock() else {
                            return true;
                        };
                        let idle = current
                            .session
                            .as_ref()
                            .is_none_or(|session| Arc::strong_count(session) == 1);
                        if !idle {
                            idle_since.remove(key);
                            return true;
                        }
                        let since = idle_since.entry(key.clone()).or_insert_with(Instant::now);
                        if !idle_session_expired(since, current.last_used, Instant::now()) {
                            return true;
                        }
                        crate::sftp_files::invalidate_sftp_cache_key(key);
                        if let Some(session) = current.session.take() {
                            retired.push(session);
                        }
                        false
                    });
                    idle_since.retain(|key, _| cache.contains_key(key));
                }
                for session in retired {
                    let _ = timeout(Duration::from_secs(5), disconnect(&session)).await;
                }
            }
        });
    });
}

impl SshConnectionParams {
    pub(crate) fn trusted_host(&self, root: &std::path::Path) -> Result<Option<crate::host_keys::TrustedHost>, String> {
        crate::host_keys::trusted_host(root, self.id.as_deref(), &self.host, self.port)
    }

    pub(crate) fn x11_target(&self) -> Result<Option<X11ForwardTarget>, String> {
        self.enable_x11_forwarding
            .then(|| parse_x11_display(&self.x11_display))
            .transpose()
    }

    pub(crate) fn cache_key(&self) -> String {
        let config = serde_json::to_vec(self).expect("SSH settings are serializable");
        hex::encode(ring::digest::digest(&ring::digest::SHA256, &config))
    }
}

pub(crate) struct ExecOutput {
    pub(crate) exit_status: Option<u32>,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

pub(crate) async fn exec_command(
    session: &client::Handle<SshClient>,
    command: &str,
    timeout: Duration,
) -> Result<ExecOutput, String> {
    exec_command_streaming(session, command, None, timeout, || false, |_| {}).await
}

pub(crate) async fn exec_command_cached(
    params: &SshConnectionParams,
    command: &str,
    timeout: Duration,
) -> Result<ExecOutput, String> {
    let session = connect_cached(params).await?;
    let result = exec_command(&session, command, timeout).await;
    // A failed response does not imply the remote command did not run.
    // Keep unrelated channels alive, and never replay a mutation implicitly.
    invalidate_cached_session_if_closed(params, &session).await;
    result
}

pub(crate) async fn exec_command_streaming(
    session: &client::Handle<SshClient>,
    command: &str,
    stdin: Option<&str>,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
    on_stderr_chunk: impl FnMut(&[u8]),
) -> Result<ExecOutput, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    let timeout_error = || format!("Remote command timed out after {}s", timeout.as_secs());
    let mut channel = tokio::time::timeout_at(deadline, session.channel_open_session())
        .await
        .map_err(|_| timeout_error())?
        .map_err(|error| format!("Could not open SSH exec channel: {error}"))?;
    let result = tokio::time::timeout_at(deadline, async {
        channel
            .exec(true, command.as_bytes().to_vec())
            .await
            .map_err(|error| format!("Could not execute remote command: {error}"))?;
        if let Some(stdin) = stdin {
            channel
                .data_bytes(stdin.as_bytes().to_vec())
                .await
                .map_err(|_| "Could not send SSH command input".to_string())?;
            channel
                .eof()
                .await
                .map_err(|_| "Could not finish SSH command input".to_string())?;
        }
        read_exec_channel(&mut channel, cancelled, on_stderr_chunk).await
    })
    .await;
    match result {
        Ok(Ok(output)) => Ok(output),
        failure => {
            // Closing just this channel releases the helper without disconnecting other terminals.
            let _ = tokio::time::timeout(Duration::from_secs(1), channel.close()).await;
            match failure {
                Ok(Err(error)) => Err(error),
                _ => Err(timeout_error()),
            }
        }
    }
}

async fn read_exec_channel(
    channel: &mut Channel<client::Msg>,
    cancelled: impl Fn() -> bool,
    mut on_stderr_chunk: impl FnMut(&[u8]),
) -> Result<ExecOutput, String> {
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_status = None;

    loop {
        tokio::select! {
            message = channel.wait() => {
                match message {
                    Some(ChannelMsg::Data { data }) => stdout.extend_from_slice(&data),
                    Some(ChannelMsg::ExtendedData { data, .. }) => {
                        on_stderr_chunk(&data);
                        stderr.extend_from_slice(&data);
                    }
                    Some(ChannelMsg::ExitStatus {
                        exit_status: status,
                    }) => exit_status = Some(status),
                    Some(ChannelMsg::Eof) => {}
                    Some(ChannelMsg::Close) | None => break,
                    Some(_) => {}
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                if cancelled() {
                    let _ = tokio::time::timeout(Duration::from_secs(1), channel.signal(Sig::TERM)).await;
                    return Err("Remote command cancelled".to_string());
                }
            }
        }
    }

    if cancelled() {
        return Err("Remote command cancelled".to_string());
    }

    Ok(ExecOutput {
        exit_status,
        stdout: String::from_utf8_lossy(&stdout).to_string(),
        stderr: String::from_utf8_lossy(&stderr).to_string(),
    })
}

pub(crate) async fn disconnect(session: &client::Handle<SshClient>) {
    let _ = session
        .disconnect(Disconnect::ByApplication, "", "English")
        .await;
}

#[cfg(test)]
mod authentication_tests;

#[cfg(test)]
mod keyboard_interactive_tests {
    use super::{automatic_keyboard_interactive_response, desktop_link_entry, is_totp_prompt};
    use std::sync::Arc;

    #[test]
    fn uses_saved_password_for_regular_password_prompt() {
        assert_eq!(
            automatic_keyboard_interactive_response("(root@host) Password:", "secret"),
            Some("secret".to_string())
        );
    }

    #[test]
    fn requests_a_fresh_response_for_oath_otp_prompt() {
        assert_eq!(
            automatic_keyboard_interactive_response(
                "(root@host) One-time password (OATH) for `root':",
                "secret"
            ),
            None
        );
    }

    #[test]
    fn only_recognizes_standalone_totp_challenges() {
        for prompt in [
            "Verification code:",
            "(root@host) One-time password (OATH) for `root':",
            "TOTP:",
            "请输入验证码：",
        ] {
            assert!(is_totp_prompt(prompt), "unexpected manual prompt: {prompt}");
        }
        for prompt in [
            "(root@otp-host) Password:",
            "Password and verification code:",
            "Duo passcode or option:",
            "SMS verification code:",
            "HOTP code:",
            "Backup verification code:",
        ] {
            assert!(!is_totp_prompt(prompt), "unexpected automatic prompt: {prompt}");
        }
    }

    #[test]
    fn desktop_uses_one_ipc_link_per_connection_key() {
        let first = desktop_link_entry("test-shared-connection").unwrap();
        let second = desktop_link_entry("test-shared-connection").unwrap();
        let other = desktop_link_entry("test-other-connection").unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert!(!Arc::ptr_eq(&first, &other));
    }
    #[test]
    fn short_requests_refresh_idle_deadline_between_reaper_ticks() {
        let start = std::time::Instant::now();
        let mut idle_since = start;
        assert!(!super::idle_session_expired(
            &mut idle_since,
            start + std::time::Duration::from_secs(65),
            start + std::time::Duration::from_secs(70)
        ));
        assert!(!super::idle_session_expired(
            &mut idle_since,
            start + std::time::Duration::from_secs(65),
            start + std::time::Duration::from_secs(124)
        ));
        assert!(super::idle_session_expired(
            &mut idle_since,
            start + std::time::Duration::from_secs(65),
            start + std::time::Duration::from_secs(125)
        ));
    }
}
