use super::*;
use russh::{
    ChannelMsg, client,
    keys::{
        Algorithm, PrivateKey, PrivateKeyWithHashAlg, PublicKey, ssh_key::private::Ed25519Keypair,
    },
};
use std::{io::Write, os::unix::fs::PermissionsExt, process::Command, sync::Arc, time::Duration};
use tokio::time::timeout;

const LIMIT: u64 = 6 << 20;
const COMMAND: &str = "starssh-cluster-v1";

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(super) enum Packet {
    Probe,
    Echo,
    Apply {
        bundle: Bundle,
    },
    Remove,
    Forward {
        request: Signed,
    },
    Fetch {
        #[serde(skip_serializing_if = "Option::is_none")]
        request: Option<Signed>,
    },
    Ack {
        receipt: Receipt,
    },
}
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct Reply {
    pub peer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle: Option<Bundle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<Receipt>,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub result: Value,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
}
fn host(encoded: &str) -> Result<PublicKey> {
    let bytes = B64.decode(encoded)?;
    let key = PublicKey::from_bytes(&bytes)?;
    ensure!(
        key.algorithm() == Algorithm::Ed25519 && B64.encode(key.to_bytes()?) == encoded,
        "SSH 主机密钥无效"
    );
    Ok(key)
}
impl Node {
    pub(super) fn check(&self) -> Result<()> {
        ensure!(
            valid_id(&self.id)
                && valid_name(&self.name)
                && self.port > 0
                && valid_name(&self.host)
                && !self.host.contains([' ', '/', '@', '[', ']']),
            "请检查节点名称、SSH 地址和端口"
        );
        public(&self.public_key)?;
        host(&self.host_key)?;
        Ok(())
    }
    fn authorization(&self, id: &str) -> Result<String> {
        ensure!(valid_id(id) && valid_id(&self.id), "无效的集群标识");
        let pubkey = public(&self.public_key)?;
        let mut wire = b"\0\0\0\x0bssh-ed25519\0\0\0\x20".to_vec();
        wire.extend_from_slice(pubkey.as_bytes());
        let peer = &self.id;
        // Never interpolate address, names, or SSH_ORIGINAL_COMMAND.
        Ok(format!(
            "restrict,command=\"{} cluster peer {id} {peer}\" ssh-ed25519 {} starssh-cluster-{id}-{peer}",
            crate::HELPER_PATH,
            B64.encode(wire)
        ))
    }
}
impl Store {
    pub(super) fn host_key(&self) -> Result<String> {
        let (data, _) =
            regular(&self.host_file, 64 << 10).context("无法读取服务器的 Ed25519 SSH 主机公钥")?;
        let key = PublicKey::from_openssh(std::str::from_utf8(&data)?.trim())?;
        ensure!(key.algorithm() == Algorithm::Ed25519, "SSH 主机公钥无效");
        Ok(B64.encode(key.to_bytes()?))
    }
    pub(super) fn authorize(&self, id: &str, node: &Node, enable: bool) -> Result<()> {
        let line = node.authorization(id)?;
        if let Err(e) = private_program_directory(&self.ssh_dir, enable) {
            if !enable && missing(&e) {
                return Ok(());
            }
            return Err(e);
        }
        let lock = File::open(&self.ssh_dir)?;
        lock.try_lock().context("正在更新 SSH 授权，请重试")?;
        let path = self.ssh_dir.join("authorized_keys");
        let read = || -> Result<Option<Vec<u8>>> {
            match regular(&path, 262144) {
                Err(e) if missing(&e) => Ok(None),
                r => {
                    let (bytes, meta) = r?;
                    ensure!(
                        crate::trusted(&meta) && meta.mode() & 0o022 == 0,
                        "请先检查 authorized_keys 的所有者和写入权限"
                    );
                    Ok(Some(bytes))
                }
            }
        };
        let initial = read()?;
        let bytes = initial.as_deref().unwrap_or_default();
        let matches = |s: &[u8]| s.strip_suffix(b"\n").unwrap_or(s) == line.as_bytes();
        let lines = bytes.split_inclusive(|&b| b == b'\n');
        if enable == lines.clone().any(matches) {
            return Ok(());
        }
        let mut next = vec![];
        if enable {
            next.extend_from_slice(bytes);
            if !next.is_empty() && !next.ends_with(b"\n") {
                next.push(b'\n')
            }
            next.extend_from_slice(line.as_bytes());
            next.push(b'\n');
        } else {
            for l in lines.filter(|s| !matches(s)) {
                next.extend_from_slice(l)
            }
        }
        ensure!(next.len() <= 262144, "SSH 公钥文件超出大小限制");
        let mut tmp = tempfile::NamedTempFile::new_in(&self.ssh_dir)?;
        tmp.write_all(&next)?;
        if initial.is_some() {
            ensure!(
                Command::new("cp")
                    .args(["--attributes-only", "--preserve=all", "--"])
                    .arg(&path)
                    .arg(tmp.path())
                    .status()?
                    .success(),
                "无法保留 SSH 公钥文件属性，请检查 GNU cp"
            );
        }
        tmp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
        tmp.as_file().sync_all()?;
        ensure!(read()? == initial, "authorized_keys 已变更，请重试");
        if initial.is_none() {
            tmp.persist_noclobber(path).map_err(|e| e.error)?;
        } else {
            tmp.persist(path).map_err(|e| e.error)?;
        }
        Ok(())
    }
    pub(super) fn receive(&self, id: &str, from: &str, input: impl Read) -> Result<Reply> {
        ensure!(
            valid_id(from)
                && std::env::var("SSH_ORIGINAL_COMMAND").ok().as_deref() == Some(COMMAND),
            "仅允许集群协议"
        );
        let packet = bounded(input, LIMIT)?;
        self.handle(id, from, packet)
    }
    pub(super) fn handle(&self, id: &str, from: &str, packet: Packet) -> Result<Reply> {
        let initial = self.read(id)?;
        let mut reply = Reply {
            peer: initial.view.local.clone(),
            ..Default::default()
        };
        if initial.primary() && matches!(packet, Packet::Echo) {
            return Ok(reply);
        }
        ensure!(reply.peer != from, "不允许自身调用");
        ensure!(initial.view.config.node(from).is_some(), "节点未获授权");
        let result = (|| -> Result<()> {
            if initial.primary()
                && let Packet::Forward { request } = packet
            {
                let req = request.verify()?;
                ensure!(req.id == id, "请求的集群不匹配");
                reply.result = self.execute(request, req, from)?;
                return Ok(());
            }
            let _lock = self.lock(id)?;
            let mut s = self.read(id)?;
            ensure!(
                s.view.local == reply.peer
                    && s.view.config.node(from).is_some()
                    && s.view.config.primary == initial.view.config.primary,
                "节点身份已变更"
            );
            if s.primary() {
                match packet {
                    Packet::Fetch { request } => {
                        if let Some(m) = request {
                            let r = m.verify()?;
                            ensure!(
                                r.id == id
                                    && r.action == "sync"
                                    && s.view.config.user(&m.actor).is_some_and(|u| matches!(
                                        u.role.as_str(),
                                        "admin" | "operator"
                                    )),
                                "无权同步集群"
                            );
                        }
                        reply.bundle = Some(s.bundle(from)?);
                    }
                    Packet::Ack { receipt } => {
                        s.record_receipt(from, receipt)?;
                        self.save(&s)?;
                    }
                    _ => bail!("不支持的成员请求"),
                }
            } else if s.view.config.primary == from {
                match packet {
                    Packet::Probe => {
                        (self.call)(&s, s.leader()?, Packet::Echo)?;
                    }
                    Packet::Apply { bundle } => {
                        reply.receipt = Some(self.apply(&mut s, bundle)?);
                    }
                    Packet::Remove => self.disconnect(&s)?,
                    _ => bail!("不支持的主节点请求"),
                }
            } else {
                bail!("不允许成员节点之间调用")
            }
            Ok(())
        })();
        if let Err(e) = result {
            return Ok(Reply {
                peer: reply.peer,
                error: e.to_string(),
                ..Default::default()
            });
        }
        Ok(reply)
    }
}

struct HostPin(PublicKey);
impl client::Handler for HostPin {
    type Error = russh::Error;
    async fn check_server_key(
        &mut self,
        key: &PublicKey,
    ) -> std::result::Result<bool, Self::Error> {
        Ok(key.key_data() == self.0.key_data())
    }
}
pub(super) fn call(state: &State, node: &Node, packet: Packet) -> Result<Reply> {
    node.check()?;
    let pin = HostPin(host(&node.host_key)?);
    let keypair = Ed25519Keypair::from_bytes(&key_bytes(&state.private_key)?)?;
    let key = PrivateKey::new(keypair.into(), "")?;
    let payload = serde_json::to_vec(&packet)?;
    ensure!(payload.len() as u64 <= LIMIT, "集群请求过大");
    let seconds = if matches!(packet, Packet::Forward { .. }) {
        720
    } else {
        45
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(async {
        let socket = timeout(
            Duration::from_secs(6),
            tokio::net::TcpStream::connect((node.host.as_str(), node.port)),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .context("无法连接节点 SSH，请检查节点地址和端口")?;
        let mut config = client::Config::default();
        config.preferred.key = vec![Algorithm::Ed25519].into();
        let (mut channel, _session) = timeout(Duration::from_secs(12), async {
            let mut session = client::connect_stream(Arc::new(config), socket, pin).await?;
            let auth = session
                .authenticate_publickey("root", PrivateKeyWithHashAlg::new(Arc::new(key), None))
                .await?;
            ensure!(auth.success(), "节点 SSH 主机密钥核对或集群公钥认证失败");
            let channel = session.channel_open_session().await?;
            anyhow::Ok((channel, session))
        })
        .await
        .ok()
        .and_then(Result::ok)
        .context("节点 SSH 主机密钥核对或集群公钥认证失败")?;
        timeout(Duration::from_secs(seconds), async {
            channel.exec(true, COMMAND).await?;
            channel.data(payload.as_slice()).await?;
            channel.eof().await?;
            let mut data = vec![];
            let mut success = false;
            while let Some(message) = channel.wait().await {
                match message {
                    ChannelMsg::Data { data: bytes } => {
                        ensure!((data.len() + bytes.len()) as u64 <= LIMIT, "集群响应过大");
                        data.extend_from_slice(&bytes)
                    }
                    ChannelMsg::ExitStatus { exit_status } => {
                        success = exit_status == 0;
                    }
                    ChannelMsg::Close => break,
                    ChannelMsg::Failure | ChannelMsg::ExitSignal { .. } => bail!("节点会话异常"),
                    _ => {}
                }
            }
            let reply: Reply = serde_json::from_slice(&data)?;
            ensure!(success && reply.peer == node.id, "节点身份不匹配");
            anyhow::Ok(reply)
        })
        .await
        .ok()
        .and_then(Result::ok)
        .context("节点未正确响应，请检查双向 SSH 授权、强制命令和 helper 版本")
    });
    // Avoid waiting for OS DNS resolution after a connection deadline.
    runtime.shutdown_background();
    let reply = result?;
    if !reply.error.is_empty() {
        bail!(reply.error)
    }
    Ok(reply)
}
