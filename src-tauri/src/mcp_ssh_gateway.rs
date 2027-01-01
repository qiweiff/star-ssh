#[cfg(windows)]
use crate::ssh_management::private_file_windows;
use crate::{ai_ssh::validate_connection_id, ssh_pool::SshPool};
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
    io::{self, Read, Write},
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
    #[schemars(description = "本机网关端口，ssh 用 -p，scp/sftp 用 -P")]
    pub(crate) port: u16,
    #[schemars(description = "与 MCP 同网络环境时使用的网关地址")]
    pub(crate) loopback_host: String,
    #[schemars(description = "网关用户名，分组时已包含目标标识，必须原样使用")]
    pub(crate) user: String,
    #[schemars(description = "网关私钥的原始路径，作为单个 -i 参数传入，无需读取内容")]
    pub(crate) identity_file: String,
    #[schemars(description = "Windows 网关私钥在 WSL 的挂载路径（如可转换）")]
    pub(crate) identity_file_wsl: Option<String>,
    #[schemars(description = "原生 OpenSSH 配置内容，Host 别名为 user")]
    pub(crate) ssh_config: String,
    #[schemars(description = "WSL 配置内容，跨系统时按 environmentNote 确定 HostName")]
    pub(crate) ssh_config_wsl: String,
    #[schemars(description = "网关使用说明和当前环境注意事项")]
    pub(crate) environment_note: String,
    #[schemars(description = "本机 SSH 和文件传输示例，使用 -F 前需保存相应配置")]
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
    #[cfg(windows)]
    let _directory = private_file_windows::hold_gateway_directory(&directory)
        .map_err(|error| format!("无法打开 StarSSH 网关密钥目录：{error}"))?;
    let identity_file = directory.join(CLIENT_KEY_FILE);
    let host_file = directory.join(HOST_KEY_FILE);

    let client = load_or_create_private_key(&identity_file)?;
    let host = load_or_create_private_key(&host_file)?;
    let authorized = client.public_key().clone();
    let public_path = directory.join(format!("{CLIENT_KEY_FILE}.pub"));
    match fs::File::create_new(&public_path) {
        Ok(mut file) => {
            let public = authorized
                .to_openssh()
                .map_err(|error| format!("Could not encode AI SSH public key: {error}"))?;
            writeln!(file, "{public}")
                .map_err(|error| format!("Could not write AI SSH public key: {error}"))?;
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(format!("Could not create AI SSH public key: {error}")),
    }
    Ok(GatewayKeys {
        host,
        authorized,
        identity_file,
    })
}

fn load_or_create_private_key(path: &Path) -> Result<PrivateKey, String> {
    #[cfg(windows)]
    let file = private_file_windows::open_gateway_key(path);
    #[cfg(not(windows))]
    let file = fs::File::open(path);
    let mut file = match file {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return create_private_key(path),
        Err(error) => return Err(format!("Could not open {}: {error}", path.display())),
    };
    let mut contents = String::new();
    file.read_to_string(&mut contents)
        .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let key = PrivateKey::from_openssh(&contents)
        .map_err(|error| format!("Could not parse {}: {error}", path.display()))?;
    #[cfg(windows)]
    private_file_windows::restrict_to_current_user(&file)
        .map_err(|error| format!("无法保护 StarSSH 网关私钥权限：{error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    Ok(key)
}

fn create_private_key(path: &Path) -> Result<PrivateKey, String> {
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
    #[cfg(windows)]
    let result = crate::local_ipc::write_private_file_with(
        path,
        encoded.as_bytes(),
        private_file_windows::create_private_file,
    );
    #[cfg(not(windows))]
    let result = crate::local_ipc::write_private_file(path, encoded.as_bytes());
    result.map_err(|error| format!("Could not write {}: {error}", path.display()))?;
    Ok(key)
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
    let open = async {
        let grant = crate::ai_ssh::validate_connection_id(&data_dir, &id)?;
        let key = crate::ai_ssh::ai_connection_params(&data_dir, &id)?
            .1
            .cache_key();
        let lease = pool.ai_channel(&data_dir, &id, command_label).await?;
        let (current, params) = crate::ai_ssh::ai_connection_params(&data_dir, &id)?;
        if current.management != grant.management
            || params.cache_key() != key
            || params.trusted_host(&data_dir)?.as_ref() != Some(&lease.session.trusted)
        {
            return Err("AI SSH access changed".to_string());
        }
        Ok((grant, key, lease))
    };
    let (grant, key, lease) = match open.await {
        Ok(leased) => leased,
        Err(error) => {
            fail_local_channel(&mut local, &error).await;
            return Err(error);
        }
    };

    let recheck = async {
        loop {
            let (current, params) = crate::ai_ssh::ai_connection_params(&data_dir, &id)?;
            if current.management != grant.management || params.cache_key() != key {
                return Err("AI SSH grant changed".into());
            }
            if params.trusted_host(&data_dir)?.as_ref() != Some(&lease.session.trusted) {
                return Err("AI SSH trust changed".to_string());
            }
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        }
    };

    let setup = async {
        let remote = lease
            .session
            .handle
            .channel_open_session()
            .await
            .map_err(|e| e.to_string())?;
        let result = match kind {
            ProxyKind::Exec(command) => remote.exec(true, command.into_bytes()).await,
            ProxyKind::Shell => remote.request_shell(true).await,
            ProxyKind::Sftp => remote.request_subsystem(true, "sftp").await,
        };
        if let Err(e) = result {
            let _ = remote.close().await;
            return Err(e.to_string());
        }
        Ok(remote)
    };
    let remote = match setup.await {
        Ok(c) => c,
        Err(e) => {
            fail_local_channel(&mut local, &e).await;
            return Err(e);
        }
    };
    let (mut local_read, local_write) = local.split();
    let (mut remote_read, remote_write) = remote.split();
    let result = tokio::select! {
        biased;
        stop = recheck => stop,
        _ = async { while forward_to_remote(local_read.wait().await, &remote_write).await {} } => Ok(()),
        _ = async { while forward_to_local(remote_read.wait().await, &local_write).await {} } => Ok(()),
    };
    let _ = remote_write.close().await;
    let _ = local_write.close().await;
    result
}

async fn fail_local_channel(local: &mut Channel<Msg>, error: &str) {
    let message = format!("star-ssh: {error}\n");
    let _ = local.data(message.as_bytes()).await;
    let _ = local.exit_status(1).await;
    let _ = local.eof().await;
    let _ = local.close().await;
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
    let native = ssh_config(id, port, &identity, null_known_hosts_path());
    let wsl = match &identity_wsl {
        Some(path) => ssh_config(id, port, path, "/dev/null"),
        None => native.clone(),
    };
    let mut note = String::from(
        "同一目标可复用网关，原样使用 gateway.user、port 和 identityFile。\
         示例中的选项仅用于本机网关。使用 -F 前将 sshConfig 保存为临时文件（示例用 ./starssh.conf），勿覆盖已有文件，用后清理。",
    );
    if identity_wsl.is_some() {
        note.push_str(
            "首条命令适用于 Windows PowerShell。WSL 使用 sshConfigWsl，镜像网络用 127.0.0.1，\
             NAT 网络请用 ip route show default 确认 Windows 主机地址并替换 HostName。\
             若挂载盘私钥权限不符，可改用 Windows ssh.exe 和原生路径。",
        );
    } else if cfg!(windows) {
        note.push_str("无法映射 WSL 路径，请用 Windows PowerShell 和原生配置。");
    }
    AiSshGatewayInfo {
        port,
        loopback_host: "127.0.0.1".to_string(),
        user: id.to_string(),
        examples: vec![
            native_ssh_example(id, port, &identity),
            format!("ssh -F ./starssh.conf {id} uname -a"),
            format!("scp -F ./starssh.conf {id}:/path/to/file ./local.txt"),
            format!("sftp -F ./starssh.conf {id}"),
        ],
        identity_file: identity,
        identity_file_wsl: identity_wsl,
        ssh_config: native,
        ssh_config_wsl: wsl,
        environment_note: note,
    }
}

fn ssh_config(id: &str, port: u16, identity_file: &str, null_known_hosts: &str) -> String {
    // ssh_config has its own quoting and expands percent tokens even inside quotes.
    let path = identity_file
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    format!(
        "Host {id}\n\
         \tHostName 127.0.0.1\n\
         \tPort {port}\n\
         \tUser {id}\n\
         \tIdentityFile \"{path}\"\n\
         \tIdentitiesOnly yes\n\
         \tBatchMode yes\n\
         \tStrictHostKeyChecking no\n\
         \tUserKnownHostsFile {null_known_hosts}\n"
    )
}

fn native_ssh_example(id: &str, port: u16, identity_file: &str) -> String {
    let key = if cfg!(windows) {
        powershell_literal(identity_file)
    } else {
        crate::helper_transfer::shell_escape_arg(identity_file)
    };
    format!(
        "ssh -p {port} -i {key} -o IdentitiesOnly=yes -o BatchMode=yes \
         -o StrictHostKeyChecking=no -o UserKnownHostsFile={} {id}@127.0.0.1 uname -a",
        null_known_hosts_path()
    )
}

fn powershell_literal(value: &str) -> String {
    let mut quoted = String::from("'");
    for ch in value.chars() {
        // PowerShell treats typographic single quotes as delimiters too.
        if matches!(ch, '\'' | '\u{2018}'..='\u{201b}') {
            quoted.push(ch);
        }
        quoted.push(ch);
    }
    quoted.push('\'');
    quoted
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
    let absolute = normalized.strip_prefix("//?/").unwrap_or(&normalized);
    let (drive, rest) = absolute.split_once(":/")?;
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
    use super::{gateway_info, powershell_literal, ssh_config, windows_to_wsl_path};
    use std::path::Path;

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
        assert_eq!(
            windows_to_wsl_path(r"\\?\C:\Demo User\id_ed25519").as_deref(),
            Some("/mnt/c/Demo User/id_ed25519")
        );
        assert_eq!(windows_to_wsl_path("C:relative"), None);
        assert_eq!(windows_to_wsl_path("/home/me/id"), None);
    }

    #[test]
    fn gateway_keeps_raw_paths_and_quotes_both_configs() {
        let key = r"D:\Demo User\O'Neil #1\id_ed25519";
        for id in [
            "starssh-aabbccddeeff",
            "starssh-group-aabbccddeeff.conn-test",
        ] {
            let info = gateway_info(41234, Path::new(key), id);
            assert_eq!(info.user, id);
            assert_eq!(info.identity_file, key);
            assert_eq!(
                info.identity_file_wsl.as_deref(),
                Some("/mnt/d/Demo User/O'Neil #1/id_ed25519")
            );
            for config in [&info.ssh_config, &info.ssh_config_wsl] {
                assert!(config.contains(&format!("Host {id}\n")));
                assert!(config.contains(&format!("User {id}\n")));
                assert!(config.contains("Port 41234"));
                assert!(config.contains("HostName 127.0.0.1"));
            }
            assert!(info
                .ssh_config
                .contains(r#"IdentityFile "D:\\Demo User\\O'Neil #1\\id_ed25519""#));
            assert!(info
                .ssh_config_wsl
                .contains(r#"IdentityFile "/mnt/d/Demo User/O'Neil #1/id_ed25519""#));
            assert!(info.environment_note.contains("ip route show default"));
            assert!(info.examples.iter().all(|example| example.contains(id)));
            let quoted = if cfg!(windows) {
                r#"-i 'D:\Demo User\O''Neil #1\id_ed25519'"#
            } else {
                r#"-i 'D:\Demo User\O'"'"'Neil #1\id_ed25519'"#
            };
            assert!(info.examples[0].contains(quoted));
        }
    }

    #[test]
    fn powershell_preserves_apostrophes_in_key_paths() {
        for quote in ['\'', '‘', '’', '‚', '‛'] {
            let path = format!(r"C:\Users\O{quote}Neil Smith\id_ed25519");
            assert_eq!(
                powershell_literal(&path),
                format!(r"'C:\Users\O{quote}{quote}Neil Smith\id_ed25519'")
            );
        }
    }

    #[test]
    fn native_path_does_not_invent_a_wsl_key() {
        let path = Path::new(r#"/home/demo user/100% "ops"/id_ed25519"#);
        let info = gateway_info(41234, path, "starssh-aabbccddeeff");
        assert!(info.identity_file_wsl.is_none());
        assert_eq!(info.ssh_config_wsl, info.ssh_config);
        assert!(info
            .ssh_config
            .contains(r#"IdentityFile "/home/demo user/100%% \"ops\"/id_ed25519""#));
    }

    #[test]
    #[ignore = "requires the OpenSSH client"]
    fn openssh_parses_paths_with_spaces_as_one_identity() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test config");
        for path in [
            r"C:\Users\Demo User\ai-gateway\id_ed25519",
            "/mnt/c/Users/Demo User/ai-gateway/id_ed25519",
            "/home/Demo User/O'Neil #1/id_ed25519",
        ] {
            std::fs::write(
                &file,
                ssh_config("demo", 41234, path, super::null_known_hosts_path()),
            )
            .unwrap();
            let output = std::process::Command::new("ssh")
                .args(["-G", "-F"])
                .arg(&file)
                .arg("demo")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let config = String::from_utf8(output.stdout).unwrap();
            let identities: Vec<_> = config
                .lines()
                .filter_map(|line| line.strip_prefix("identityfile "))
                .collect();
            assert_eq!(identities, [path]);
        }
    }

    #[test]
    #[cfg(windows)]
    fn refuses_to_change_permissions_through_a_hard_link() {
        let dir = tempfile::tempdir().unwrap();
        let keys = super::load_or_create_keys(dir.path()).unwrap();
        std::fs::hard_link(&keys.identity_file, dir.path().join("other")).unwrap();
        assert!(super::load_or_create_keys(dir.path()).is_err());
    }

    #[test]
    #[cfg(windows)]
    #[ignore = "requires Windows OpenSSH ssh-keygen"]
    fn windows_openssh_accepts_new_and_existing_gateway_keys() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Demo User");
        let keys = super::load_or_create_keys(&root).unwrap();
        let path = &keys.identity_file;
        let original = std::fs::read(path).unwrap();
        for existing in [false, true] {
            if existing {
                // Earlier versions inherited the parent directory's permissions.
                std::fs::remove_file(path).unwrap();
                std::fs::write(path, &original).unwrap();
                super::load_or_create_keys(&root).unwrap();
                assert!(std::fs::read(path).unwrap() == original);
            }
            let output = std::process::Command::new("ssh-keygen.exe")
                .args(["-y", "-f"])
                .arg(path)
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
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
