use crate::{
    ai_ssh::validate_connection_id,
    ssh_pool::{AiChannelLease, SshPool},
};
use ring::rand::{SecureRandom, SystemRandom};
use rmcp::schemars::JsonSchema;
use russh::{
    client,
    keys::{HashAlg, PrivateKey, PublicKey},
    server::{self, Auth, Msg, Server as _, Session},
    Channel, ChannelId, ChannelMsg, ChannelWriteHalf, MethodKind, MethodSet,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::net::TcpListener;

const GATEWAY_DIR: &str = "ai-gateway";
const CLIENT_KEY_FILE: &str = "id_ed25519";
const HOST_KEY_FILE: &str = "host_ed25519";

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiSshGatewayInfo {
    #[schemars(description = "本机网关监听端口；系统 ssh/scp 连接到这个端口，不是远端 22")]
    pub(crate) port: u16,
    #[schemars(description = "Windows / 与 MCP 同网络命名空间时使用 127.0.0.1")]
    pub(crate) loopback_host: String,
    #[schemars(description = "连接目标服务器时使用的本机网关 SSH 用户名，按返回值原样传入")]
    pub(crate) user: String,
    #[schemars(description = "MCP 进程本机上的私钥路径，供系统 OpenSSH 使用")]
    pub(crate) identity_file: String,
    #[schemars(description = "同一私钥的 WSL /mnt 路径；在 NTFS 上可能因权限被 OpenSSH 拒绝")]
    pub(crate) identity_file_wsl: Option<String>,
    #[schemars(description = "Windows 或与 MCP 同环境直接可用的 ssh_config 片段")]
    pub(crate) ssh_config: String,
    #[schemars(description = "给 WSL 里的 AI 使用的 ssh_config 片段，HostName 需按环境选择")]
    pub(crate) ssh_config_wsl: String,
    #[schemars(description = "127.0.0.1 在 WSL 与 Windows 中不是同一台机器时的说明")]
    pub(crate) environment_note: String,
    #[schemars(description = "可直接复制的 scp/ssh 示例")]
    pub(crate) examples: Vec<String>,
}

pub(crate) struct GatewayState {
    port: u16,
    identity_file: PathBuf,
}

impl GatewayState {
    pub(crate) fn info_for(&self, id: &str) -> AiSshGatewayInfo {
        gateway_info(self.port, &self.identity_file, id)
    }
}

#[derive(Clone)]
struct GatewayServer {
    pool: Arc<SshPool>,
    data_dir: PathBuf,
    authorized: PublicKey,
}

struct GatewayHandler {
    pool: Arc<SshPool>,
    data_dir: PathBuf,
    authorized: PublicKey,
    user: Option<String>,
    channels: HashMap<ChannelId, Channel<Msg>>,
}

pub(crate) async fn start(
    data_dir: PathBuf,
    pool: Arc<SshPool>,
) -> Result<Arc<GatewayState>, String> {
    let keys = load_or_create_keys(&data_dir)?;
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))
        .await
        .map_err(|error| format!("Could not bind AI SSH gateway: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("Could not read AI SSH gateway address: {error}"))?
        .port();

    let mut methods = MethodSet::empty();
    methods.push(MethodKind::PublicKey);
    let mut config = russh::server::Config::default();
    config.inactivity_timeout = None;
    config.auth_rejection_time = Duration::from_secs(0);
    config.auth_rejection_time_initial = Some(Duration::from_secs(0));
    config.keys = vec![keys.host];
    config.methods = methods;
    let config = Arc::new(config);

    let mut server = GatewayServer {
        pool,
        data_dir: data_dir.clone(),
        authorized: keys.authorized,
    };
    tokio::spawn(async move {
        if let Err(error) = server.run_on_socket(config, &listener).await {
            eprintln!("star-ssh AI SSH gateway stopped: {error}");
        }
    });

    Ok(Arc::new(GatewayState {
        port,
        identity_file: keys.identity_file,
    }))
}

struct GatewayKeys {
    host: PrivateKey,
    authorized: PublicKey,
    identity_file: PathBuf,
}

fn load_or_create_keys(data_dir: &Path) -> Result<GatewayKeys, String> {
    let directory = data_dir.join(GATEWAY_DIR);
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create AI SSH gateway folder: {error}"))?;
    let identity_file = directory.join(CLIENT_KEY_FILE);
    let host_file = directory.join(HOST_KEY_FILE);

    let client = load_or_create_private_key(&identity_file)?;
    let host = load_or_create_private_key(&host_file)?;
    let authorized = client.public_key().clone();
    let public_path = directory.join(format!("{CLIENT_KEY_FILE}.pub"));
    if !public_path.exists() {
        let public = authorized
            .to_openssh()
            .map_err(|error| format!("Could not encode AI SSH public key: {error}"))?;
        fs::write(&public_path, format!("{public}\n"))
            .map_err(|error| format!("Could not write AI SSH public key: {error}"))?;
    }
    restrict_secret_file(&identity_file);
    restrict_secret_file(&host_file);
    Ok(GatewayKeys {
        host,
        authorized,
        identity_file,
    })
}

fn load_or_create_private_key(path: &Path) -> Result<PrivateKey, String> {
    if path.exists() {
        let contents = fs::read_to_string(path)
            .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
        return PrivateKey::from_openssh(&contents)
            .map_err(|error| format!("Could not parse {}: {error}", path.display()));
    }
    let mut seed = [0u8; 32];
    SystemRandom::new()
        .fill(&mut seed)
        .map_err(|_| "Could not generate AI SSH key".to_string())?;
    let key = PrivateKey::from(russh::keys::ssh_key::private::Ed25519Keypair::from_seed(
        &seed,
    ));
    let encoded = key
        .to_openssh(russh::keys::ssh_key::LineEnding::LF)
        .map_err(|error| format!("Could not encode AI SSH key: {error}"))?;
    crate::local_ipc::write_private_file(path, encoded.as_bytes())
        .map_err(|error| format!("Could not write {}: {error}", path.display()))?;
    Ok(key)
}

fn restrict_secret_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    let _ = path;
}

impl server::Server for GatewayServer {
    type Handler = GatewayHandler;

    fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self::Handler {
        GatewayHandler {
            pool: self.pool.clone(),
            data_dir: self.data_dir.clone(),
            authorized: self.authorized.clone(),
            user: None,
            channels: HashMap::new(),
        }
    }
}

impl server::Handler for GatewayHandler {
    type Error = russh::Error;

    async fn auth_publickey(
        &mut self,
        user: &str,
        public_key: &PublicKey,
    ) -> Result<Auth, Self::Error> {
        let key_ok =
            public_key.fingerprint(HashAlg::Sha256) == self.authorized.fingerprint(HashAlg::Sha256);
        if key_ok && validate_connection_id(&self.data_dir, user).is_ok() {
            self.user = Some(user.to_string());
            Ok(Auth::Accept)
        } else {
            let mut methods = MethodSet::empty();
            methods.push(MethodKind::PublicKey);
            Ok(Auth::Reject {
                proceed_with_methods: Some(methods),
                partial_success: false,
            })
        }
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        self.channels.insert(channel.id(), channel);
        Ok(true)
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let command = String::from_utf8_lossy(data).into_owned();
        let local = self.channels.remove(&channel);
        session.channel_success(channel)?;
        spawn_proxy(
            self.pool.clone(),
            self.data_dir.clone(),
            self.user.clone(),
            local,
            ProxyKind::Exec(command),
        );
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let local = self.channels.remove(&channel);
        session.channel_success(channel)?;
        spawn_proxy(
            self.pool.clone(),
            self.data_dir.clone(),
            self.user.clone(),
            local,
            ProxyKind::Shell,
        );
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if name == "sftp" {
            let local = self.channels.remove(&channel);
            session.channel_success(channel)?;
            spawn_proxy(
                self.pool.clone(),
                self.data_dir.clone(),
                self.user.clone(),
                local,
                ProxyKind::Sftp,
            );
        } else {
            session.channel_failure(channel)?;
        }
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.remove(&channel);
        Ok(())
    }
}

enum ProxyKind {
    Exec(String),
    Shell,
    Sftp,
}

fn spawn_proxy(
    pool: Arc<SshPool>,
    data_dir: PathBuf,
    user: Option<String>,
    local: Option<Channel<Msg>>,
    kind: ProxyKind,
) {
    tokio::spawn(async move {
        let Some(local) = local else {
            return;
        };
        if let Err(error) = proxy_remote(pool, data_dir, user, local, kind).await {
            eprintln!("star-ssh AI SSH gateway channel failed: {error}");
        }
    });
}

async fn proxy_remote(
    pool: Arc<SshPool>,
    data_dir: PathBuf,
    user: Option<String>,
    mut local: Channel<Msg>,
    kind: ProxyKind,
) -> Result<(), String> {
    let id =
        user.ok_or_else(|| "AI connection ID is missing from the gateway session".to_string())?;
    let command_label = match &kind {
        ProxyKind::Exec(command) => Some(command.clone()),
        ProxyKind::Shell => Some("interactive-shell".to_string()),
        ProxyKind::Sftp => Some("sftp".to_string()),
    };
    let lease = match pool.ai_channel(&data_dir, &id, command_label).await {
        Ok(leased) => leased,
        Err(error) => {
            fail_local_channel(&mut local, &error).await;
            return Err(error);
        }
    };

    match kind {
        ProxyKind::Exec(command) => proxy_exec(&lease, local, Some(command)).await,
        ProxyKind::Shell => proxy_exec(&lease, local, None).await,
        ProxyKind::Sftp => proxy_sftp(&lease, local).await,
    }
}

async fn fail_local_channel(local: &mut Channel<Msg>, error: &str) {
    let message = format!("star-ssh: {error}\n");
    let _ = local.data(message.as_bytes()).await;
    let _ = local.exit_status(1).await;
    let _ = local.eof().await;
    let _ = local.close().await;
}

async fn proxy_exec(
    lease: &AiChannelLease,
    local: Channel<Msg>,
    command: Option<String>,
) -> Result<(), String> {
    let remote = lease
        .session
        .handle
        .channel_open_session()
        .await
        .map_err(|error| format!("Could not open remote SSH channel: {error}"))?;
    if let Some(command) = command {
        remote
            .exec(true, command.into_bytes())
            .await
            .map_err(|error| format!("Could not start remote command: {error}"))?;
    } else {
        remote
            .request_shell(true)
            .await
            .map_err(|error| format!("Could not start remote shell: {error}"))?;
    }
    bridge_channels(local, remote).await;
    Ok(())
}

async fn proxy_sftp(lease: &AiChannelLease, local: Channel<Msg>) -> Result<(), String> {
    let remote = lease
        .session
        .handle
        .channel_open_session()
        .await
        .map_err(|error| format!("Could not open remote SSH channel: {error}"))?;
    remote
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("Could not start remote SFTP: {error}"))?;
    bridge_channels(local, remote).await;
    Ok(())
}

async fn bridge_channels(local: Channel<Msg>, remote: Channel<client::Msg>) {
    let (mut local_read, local_write) = local.split();
    let (mut remote_read, remote_write) = remote.split();
    tokio::select! {
        _ = async { while forward_to_remote(local_read.wait().await, &remote_write).await {} } => {},
        _ = async { while forward_to_local(remote_read.wait().await, &local_write).await {} } => {},
    }
    let _ = remote_write.close().await;
    let _ = local_write.close().await;
}

pub(crate) async fn forward_to_remote(
    message: Option<ChannelMsg>,
    remote: &ChannelWriteHalf<client::Msg>,
) -> bool {
    match message {
        Some(ChannelMsg::Data { data }) => remote.data_bytes(data).await.is_ok(),
        Some(ChannelMsg::ExtendedData { data, ext }) => {
            remote.extended_data_bytes(ext, data).await.is_ok()
        }
        Some(ChannelMsg::Eof) => remote.eof().await.is_ok(),
        Some(ChannelMsg::Close) | None => false,
        _ => true,
    }
}

pub(crate) async fn forward_to_local(
    message: Option<ChannelMsg>,
    local: &ChannelWriteHalf<Msg>,
) -> bool {
    match message {
        Some(ChannelMsg::Data { data }) => local.data_bytes(data).await.is_ok(),
        Some(ChannelMsg::ExtendedData { data, ext }) => {
            local.extended_data_bytes(ext, data).await.is_ok()
        }
        Some(ChannelMsg::Eof) => local.eof().await.is_ok(),
        Some(ChannelMsg::ExitStatus { exit_status }) => {
            local.exit_status(exit_status).await.is_ok()
        }
        Some(ChannelMsg::Close) | None => false,
        _ => true,
    }
}

fn gateway_info(port: u16, identity_file: &Path, id: &str) -> AiSshGatewayInfo {
    let identity = identity_file.display().to_string();
    let identity_wsl = windows_to_wsl_path(&identity);
    let ssh_config = native_ssh_config(id, port, &identity);
    let wsl_identity = identity_wsl
        .clone()
        .unwrap_or_else(|| "~/.star-ssh/id_ed25519".to_string());
    let ssh_config_wsl = wsl_ssh_config(id, port, &wsl_identity);
    AiSshGatewayInfo {
        port,
        loopback_host: "127.0.0.1".to_string(),
        user: id.to_string(),
        identity_file: identity.clone(),
        identity_file_wsl: identity_wsl.clone(),
        ssh_config,
        ssh_config_wsl,
        environment_note: environment_note(port, &identity, identity_wsl.as_deref()),
        examples: examples(id, port, &identity, identity_wsl.as_deref()),
    }
}

fn native_ssh_config(id: &str, port: u16, identity_file: &str) -> String {
    format!(
        "Host {id}\n\
         \tHostName 127.0.0.1\n\
         \tPort {port}\n\
         \tUser {id}\n\
         \tIdentityFile {identity_file}\n\
         \tIdentitiesOnly yes\n\
         \tStrictHostKeyChecking no\n\
         \tUserKnownHostsFile {null_known_hosts}\n",
        null_known_hosts = null_known_hosts_path()
    )
}

fn wsl_ssh_config(id: &str, port: u16, identity_file: &str) -> String {
    format!(
        "Host {id}\n\
         \tHostName 127.0.0.1\n\
         \tPort {port}\n\
         \tUser {id}\n\
         \tIdentityFile {identity_file}\n\
         \tIdentitiesOnly yes\n\
         \tStrictHostKeyChecking no\n\
         \tUserKnownHostsFile /dev/null\n\
         # WSL 里 127.0.0.1 是 Linux VM。若 connection refused，把 HostName 换成 Windows 主机 IP：\n\
         #   grep -m1 nameserver /etc/resolv.conf | awk '{{print $2}}'\n"
    )
}

fn environment_note(port: u16, identity_file: &str, identity_wsl: Option<&str>) -> String {
    let wsl_key = identity_wsl.unwrap_or("/mnt/<drive>/.../ai-gateway/id_ed25519");
    format!(
        "本网关跑在启动 StarSSH MCP 的那台操作系统上。Windows 原生 AI 用 127.0.0.1:{port}。\
         AI 若在 WSL 里，127.0.0.1 通常是 WSL 自己而不是 Windows；可先试 127.0.0.1（mirrored 网络），\
         失败则 WINDOWS_HOST=$(grep -m1 nameserver /etc/resolv.conf | awk '{{print $2}}') 再连 $WINDOWS_HOST:{port}。\
         WSL 读取 NTFS 私钥可能报 permissions 过宽：mkdir -p ~/.star-ssh && cp {wsl_key} ~/.star-ssh/id_ed25519 && chmod 600 ~/.star-ssh/id_ed25519。\
         系统 ssh/scp 的 User 使用 gateway.user。首次连接可能在 StarSSH 弹出 OTP，不要在对话里收集验证码。\
         本机私钥：{identity_file}"
    )
}

fn examples(id: &str, port: u16, identity_file: &str, identity_wsl: Option<&str>) -> Vec<String> {
    let wsl_key = identity_wsl.unwrap_or("~/.star-ssh/id_ed25519");
    vec![
        format!("ssh -F ssh_config {id} -- uname -a"),
        format!("scp -F ssh_config ./local.txt {id}:/tmp/local.txt"),
        format!(
            "ssh -p {port} -i {identity_file} -o StrictHostKeyChecking=no {id}@127.0.0.1 -- uname -a"
        ),
        format!(
            "WINDOWS_HOST=$(grep -m1 nameserver /etc/resolv.conf | awk '{{print $2}}'); ssh -p {port} -i {wsl_key} -o StrictHostKeyChecking=no {id}@$WINDOWS_HOST -- uname -a"
        ),
    ]
}

fn null_known_hosts_path() -> &'static str {
    if cfg!(windows) {
        "NUL"
    } else {
        "/dev/null"
    }
}

fn windows_to_wsl_path(path: &str) -> Option<String> {
    let normalized = path.replace('\\', "/");
    let (drive, rest) = normalized.split_once(':')?;
    if drive.len() != 1 || !drive.chars().next()?.is_ascii_alphabetic() {
        return None;
    }
    if rest.contains(':') {
        return None;
    }
    let rest = rest.trim_start_matches('/');
    Some(format!("/mnt/{}/{}", drive.to_ascii_lowercase(), rest))
}

#[cfg(test)]
mod tests {
    use super::{native_ssh_config, windows_to_wsl_path, wsl_ssh_config};

    #[test]
    fn converts_windows_paths_for_wsl() {
        assert_eq!(
            windows_to_wsl_path(r"D:\star-ssh-data\ai-gateway\id_ed25519"),
            Some("/mnt/d/star-ssh-data/ai-gateway/id_ed25519".to_string())
        );
        assert_eq!(
            windows_to_wsl_path("C:/Users/me/id_ed25519"),
            Some("/mnt/c/Users/me/id_ed25519".to_string())
        );
        assert_eq!(windows_to_wsl_path("/home/me/id"), None);
    }

    #[test]
    fn ssh_config_uses_connection_id_as_user_and_host_alias() {
        for id in [
            "starssh-aabbccddeeff",
            "starssh-group-aabbccddeeff.conn-test",
        ] {
            let config = native_ssh_config(id, 41234, r"D:\keys\id_ed25519");
            assert!(config.contains(&format!("Host {id}")));
            assert!(config.contains(&format!("User {id}")));
            assert!(config.contains("Port 41234"));
            assert!(config.contains("HostName 127.0.0.1"));
        }
    }

    #[test]
    fn wsl_config_explains_loopback_is_not_windows() {
        let config = wsl_ssh_config("starssh-aabbccddeeff", 41234, "/mnt/d/keys/id_ed25519");
        assert!(config.contains("127.0.0.1 是 Linux VM"));
        assert!(config.contains("nameserver"));
    }

    #[test]
    fn persists_and_reloads_gateway_keys() {
        let data_dir =
            std::env::temp_dir().join(format!("star-ssh-gateway-test-{}", uuid::Uuid::new_v4()));
        let first = super::load_or_create_keys(&data_dir).expect("create keys");
        let second = super::load_or_create_keys(&data_dir).expect("reload keys");
        assert_eq!(
            first.authorized.fingerprint(super::HashAlg::Sha256),
            second.authorized.fingerprint(super::HashAlg::Sha256)
        );
        let _ = std::fs::remove_dir_all(data_dir);
    }
}
