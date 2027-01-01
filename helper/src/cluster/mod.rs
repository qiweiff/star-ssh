//! The replicated Config is deliberately a separate type from the on-disk
//! state. Peer replies must never include local identities, DNS credentials,
//! SSH keys, audit history or deployment paths.
mod cert;
mod peer;
#[cfg(test)]
mod tests;

use crate::{
    atomic_write, layout, managed_data_directory, missing, private_program_directory,
    remote_data_dir, site_certs as sites,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use cert::{Bundle, Certificate};
pub(crate) use cert::{check_source_references, notify_cert, reconcile_all};
use ed25519_dalek::{Signature, SigningKey, VerifyingKey};
use peer::{Packet, Reply};
use rand::{RngCore, rngs::OsRng};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}
fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 96 && !name.chars().any(char::is_control)
}
fn new_id() -> Result<String> {
    let mut id = [0; 16];
    OsRng.try_fill_bytes(&mut id)?;
    Ok(format!("{:032x}", u128::from_be_bytes(id)))
}
fn key_bytes<const N: usize>(s: &str) -> Result<[u8; N]> {
    let b = B64.decode(s)?;
    ensure!(B64.encode(&b) == s, "无效的密钥编码");
    b.try_into().map_err(|_| anyhow::anyhow!("密钥长度无效"))
}
fn public(s: &str) -> Result<VerifyingKey> {
    let key = VerifyingKey::from_bytes(&key_bytes(s)?).context("StarSSH 用户公钥无效")?;
    ensure!(!key.is_weak(), "StarSSH 用户公钥无效");
    Ok(key)
}
fn bounded<T: DeserializeOwned>(r: impl Read, cap: u64) -> Result<T> {
    let mut data = vec![];
    r.take(cap + 1).read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= cap, "无效的集群消息或超过 {cap} 字节");
    serde_json::from_slice(&data).map_err(|_| anyhow::anyhow!("无效的集群消息或超过 {cap} 字节"))
}
fn regular(path: &Path, cap: u64) -> Result<(Vec<u8>, fs::Metadata)> {
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(meta.is_file() && meta.len() <= cap, "无效或过大的文件");
    let mut bytes = Vec::new();
    file.take(cap + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= cap, "文件过大");
    Ok((bytes, meta))
}
// Historical Go slices may be serialized as null.
fn null_default<'de, D, T>(d: D) -> std::result::Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}
#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq, Debug)]
#[serde(default, rename_all = "camelCase")]
struct Node {
    id: String,
    name: String,
    host: String,
    port: u16,
    host_key: String,
    public_key: String,
}
#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
struct User {
    name: String,
    public_key: String,
    role: String,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Config {
    id: String,
    name: String,
    revision: u64,
    primary: String,
    nodes: Vec<Node>,
    users: Vec<User>,
    #[serde(deserialize_with = "null_default")]
    certificates: Vec<Certificate>,
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "null_default"
    )]
    issue_domains: Vec<String>,
}
impl Config {
    fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.iter().find(|n| n.id == id)
    }
    fn user(&self, actor: &str) -> Option<&User> {
        self.users.iter().find(|u| u.public_key == actor)
    }
}
#[derive(Serialize, Deserialize)]
struct Event {
    at: i64,
    actor: String,
    message: String,
}
#[derive(Clone, Default, Serialize, Deserialize)]
struct Receipt {
    revision: u64,
    at: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    error: String,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "null_default"
    )]
    applied: BTreeMap<String, String>,
}
#[derive(Serialize, Deserialize)]
struct View {
    config: Config,
    local: String,
    pending: bool,
    receipts: BTreeMap<String, Receipt>,
    #[serde(deserialize_with = "null_default")]
    events: Vec<Event>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    #[serde(flatten)]
    view: View,
    private_key: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    dns_profile: String,
}
impl State {
    fn primary(&self) -> bool {
        self.view.local == self.view.config.primary
    }
    fn leader(&self) -> Result<&Node> {
        self.view
            .config
            .node(&self.view.config.primary)
            .context("缺少主节点")
    }
    fn event(&mut self, actor: &str, message: impl Into<String>) {
        self.view.events.insert(
            0,
            Event {
                at: now(),
                actor: actor.into(),
                message: message.into(),
            },
        );
        self.view.events.truncate(60);
    }
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Request {
    action: String,
    id: String,
    revision: u64,
    name: String,
    node: Node,
    leader: Node,
    user: User,
    target: String,
    #[serde(deserialize_with = "null_default")]
    targets: Vec<String>,
    #[serde(deserialize_with = "null_default")]
    domains: Vec<String>,
    dns_account: String,
    renew_days: u16,
}
#[derive(Serialize, Deserialize)]
struct Signed {
    actor: String,
    body: String,
    signature: String,
}
impl Signed {
    fn verify(&self) -> Result<Request> {
        #[derive(Deserialize)]
        struct Envelope {
            time: i64,
            request: Request,
        }
        let actor = public(&self.actor)?;
        let bytes = B64.decode(&self.body)?;
        let signature = Signature::from_slice(&B64.decode(&self.signature)?)?;
        actor
            .verify_strict(
                &[b"StarSSH cluster v1\n".as_slice(), &bytes].concat(),
                &signature,
            )
            .context("无法验证 StarSSH 用户身份")?;
        let envelope: Envelope = serde_json::from_slice(&bytes)?;
        ensure!(
            envelope.time.abs_diff(now()) <= 300,
            "请求已过期，请核对设备和服务器时间"
        );
        Ok(envelope.request)
    }
}

struct Store {
    dir: PathBuf,
    ssh_dir: PathBuf,
    host_file: PathBuf,
    schedule: fn() -> Result<()>,
    call: fn(&State, &Node, Packet) -> Result<Reply>,
}
impl Store {
    fn open(create: bool) -> Result<Self> {
        ensure!(unsafe { libc::geteuid() } == 0, "管理集群需要 root 权限");
        let dir = managed_data_directory(remote_data_dir(), layout("clusters"), create)?;
        Ok(Self {
            dir,
            ssh_dir: "/root/.ssh".into(),
            host_file: "/etc/ssh/ssh_host_ed25519_key.pub".into(),
            schedule: sites::install_auto_renew,
            call: peer::call,
        })
    }
    fn path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }
    fn read(&self, id: &str) -> Result<State> {
        ensure!(valid_id(id), "集群 ID 无效");
        let (bytes, meta) = regular(&self.path(id), 6 << 20)?;
        ensure!(
            meta.mode() & 0o077 == 0 && crate::trusted(&meta),
            "集群配置或权限无效"
        );
        let state: State = serde_json::from_slice(&bytes).context("集群配置或权限无效")?;
        ensure!(state.view.config.id == id, "集群配置或权限无效");
        let local = state
            .view
            .config
            .node(&state.view.local)
            .context("集群节点身份不匹配")?;
        let signing = SigningKey::from_keypair_bytes(&key_bytes(&state.private_key)?)?;
        ensure!(
            local.public_key == B64.encode(signing.verifying_key().as_bytes()),
            "集群节点身份不匹配"
        );
        state.leader()?;
        Ok(state)
    }
    fn save(&self, s: &State) -> Result<()> {
        ensure!(valid_id(&s.view.config.id), "集群 ID 无效");
        atomic_write(self.path(&s.view.config.id), &serde_json::to_vec(s)?, 0o600)
    }
    fn lock(&self, id: &str) -> Result<File> {
        ensure!(valid_id(id), "集群 ID 无效");
        let f = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.dir.join(format!("{id}.lock")))?;
        ensure!(f.metadata()?.is_file(), "集群锁文件无效");
        f.try_lock().context("正在处理其他集群任务，请稍后重试")?;
        Ok(f)
    }
    fn ids(&self) -> Result<Vec<String>> {
        let mut ids = vec![];
        for e in self.dir.read_dir()? {
            let name = e?.file_name();
            if let Some(id) = name
                .to_str()
                .and_then(|s| s.strip_suffix(".json"))
                .filter(|id| valid_id(id))
            {
                ids.push(id.to_owned())
            }
        }
        ids.sort();
        Ok(ids)
    }
    fn list(&self, actor: &str) -> Result<Value> {
        let mut views = vec![];
        let mut unreadable = 0;
        for id in self.ids()? {
            match self.read(&id) {
                Ok(s) if s.view.config.user(actor).is_some() => views.push(s.view),
                Err(e) if !missing(&e) => unreadable += 1,
                _ => {}
            }
        }
        Ok(json!({"items":views,"unreadable":unreadable}))
    }
    fn initialize(&self, req: Request, actor: &str) -> Result<Node> {
        ensure!(
            valid_name(&req.name) && valid_name(&req.user.name),
            "请填写集群和用户名称"
        );
        let id = req.id;
        let pending = req.action == "prepare";
        if pending {
            req.leader.check()?;
        }
        let _lock = self.lock(&id)?;
        let mut node = req.node;
        if !self
            .path(&id)
            .symlink_metadata()
            .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
        {
            if pending
                && let Ok(mut s) = self.read(&id)
                && s.view.pending
                && s.leader()? == &req.leader
                && s.view.config.user(actor).is_some_and(|u| u.role == "admin")
            {
                let local = s
                    .view
                    .config
                    .node(&s.view.local)
                    .context("集群节点身份不匹配")?;
                node = Node {
                    name: node.name,
                    host: node.host,
                    port: node.port,
                    ..local.clone()
                };
                node.check()?;
                self.authorize(&id, &req.leader, true)?;
                s.view.config.nodes = vec![node.clone(), req.leader];
                self.save(&s)?;
                return Ok(node);
            }
            bail!("该服务器已加入此集群或存在待配对记录")
        }
        let mut seed = [0; 32];
        OsRng.try_fill_bytes(&mut seed)?;
        let signing = SigningKey::from_bytes(&seed);
        node.id = new_id()?;
        node.public_key = B64.encode(signing.verifying_key().as_bytes());
        node.host_key = self.host_key()?;
        node.check()?;
        let mut config = Config {
            id: id.clone(),
            name: req.name,
            revision: 1,
            primary: node.id.clone(),
            nodes: vec![node.clone()],
            users: vec![User {
                name: req.user.name.clone(),
                public_key: actor.into(),
                role: "admin".into(),
            }],
            certificates: vec![],
            issue_domains: vec![],
        };
        if pending {
            ensure!(
                node.host_key != req.leader.host_key,
                "主节点与成员的 SSH 主机密钥相同，请选择不同服务器"
            );
            config.primary = req.leader.id.clone();
            config.nodes.push(req.leader.clone());
            config.revision = 0;
        }
        let mut s = State {
            view: View {
                config,
                local: node.id.clone(),
                pending,
                receipts: BTreeMap::new(),
                events: vec![],
            },
            private_key: B64.encode(signing.to_keypair_bytes()),
            dns_profile: String::new(),
        };
        (self.schedule)()?;
        s.event(&req.user.name, "创建集群身份");
        self.save(&s)?;
        if pending && let Err(e) = self.authorize(&id, &req.leader, true) {
            fs::remove_file(self.path(&id))?;
            return Err(e);
        }
        Ok(node)
    }
    fn disconnect(&self, s: &State) -> Result<()> {
        if !s.primary() {
            self.authorize(&s.view.config.id, s.leader()?, false)?
        } else {
            ensure!(s.view.config.nodes.len() == 1, "请先移除所有成员节点")
        }
        fs::remove_file(self.path(&s.view.config.id))?;
        Ok(())
    }
    fn execute(&self, msg: Signed, mut req: Request, from: &str) -> Result<Value> {
        let forwarded = !from.is_empty();
        if !forwarded {
            match req.action.as_str() {
                "list" => return self.list(&msg.actor),
                "create" | "prepare" => return Ok(json!(self.initialize(req, &msg.actor)?)),
                _ => {}
            }
        }
        let lock = self.lock(&req.id)?;
        let mut s = self.read(&req.id)?;
        let cfg = &s.view.config;
        ensure!(
            !forwarded || (cfg.node(from).is_some() && from != s.view.local),
            "来源节点已移除"
        );
        let user = cfg
            .user(&msg.actor)
            .context("该 StarSSH 身份未获授权")?
            .clone();
        if !forwarded
            && req.action == "disconnect"
            && user.role == "admin"
            && cfg.revision == req.revision
        {
            self.disconnect(&s)?;
            return Ok(json!(true));
        }
        ensure!(!s.view.pending, "请先在主节点完成配对");
        ensure!(
            user.role == "admin"
                || (user.role == "operator" && matches!(req.action.as_str(), "sync" | "renew")),
            "当前用户无权执行此操作"
        );
        if !s.primary() {
            ensure!(!forwarded, "此节点不是主节点");
            if req.action == "sync" {
                self.pull(&mut s, &user.name, Some(msg))?;
                return Ok(json!(true));
            }
            // Forwarded changes can call back into this node.
            drop(lock);
            let reply = (self.call)(&s, s.leader()?, Packet::Forward { request: msg })?;
            return Ok(reply.result);
        }
        if forwarded {
            ensure!(
                !matches!(req.action.as_str(), "add" | "catalog" | "grantDNS")
                    && (req.action != "share"
                        || cfg.certificates.iter().any(|c| c.name == req.name)),
                "请直连主节点授权本机资源"
            );
        }
        if req.action == "catalog" {
            return cert::catalog();
        }
        ensure!(
            req.revision == cfg.revision,
            "集群配置已变更，请刷新后再操作"
        );
        if req.action == "sync" {
            self.distribute(&mut s, true, &user.name)?;
            return Ok(json!(true));
        }
        if forwarded && req.action == "issue" {
            s.authorize_issuance(&mut req)?;
        }
        let result = self.mutate(&mut s, &req, &user.name);
        if req.action == "renew" {
            drop(lock);
            cert::notify_other(&req.name, &req.id);
        }
        result?;
        Ok(json!(true))
    }
    fn mutate(&self, s: &mut State, req: &Request, actor: &str) -> Result<()> {
        let mut added = None;
        let mut removed = None;
        let mut cert_lock = None;
        if matches!(req.action.as_str(), "issue" | "share")
            || (req.action == "grantDNS" && !req.dns_account.is_empty())
        {
            cert_lock = Some(sites::lock_certificate_files()?);
        }
        let cfg = &mut s.view.config;
        ensure!(cfg.revision < u64::MAX, "集群配置版本超限");
        let msg = match req.action.as_str() {
            "rename" => {
                ensure!(valid_name(&req.name), "请输入有效的集群名称");
                cfg.name = req.name.clone();
                "更改集群名称".to_owned()
            }
            "user" | "revoke" => {
                let user = &req.user;
                public(&user.public_key)?;
                let prev = cfg.user(&user.public_key).cloned();
                cfg.users.retain(|u| u.public_key != user.public_key);
                let message = if req.action == "user" {
                    ensure!(
                        valid_name(&user.name)
                            && matches!(user.role.as_str(), "admin" | "operator" | "viewer")
                            && cfg.users.len() < 128,
                        "用户名或角色无效，最多支持 128 位用户"
                    );
                    ensure!(
                        !cfg.users.iter().any(|u| u.name == user.name),
                        "该用户名已使用"
                    );
                    cfg.users.push(user.clone());
                    format!("更新用户权限 · {}", user.name)
                } else {
                    format!("撤销用户 · {}", prev.context("该用户不存在")?.name)
                };
                ensure!(
                    cfg.users.iter().any(|u| u.role == "admin"),
                    "至少保留一位管理员"
                );
                message
            }
            "add" => {
                let node = &req.node;
                node.check()?;
                ensure!(
                    cfg.nodes.len() < 32
                        && !cfg.nodes.iter().any(|n| n.id == node.id
                            || n.name == node.name
                            || n.public_key == node.public_key
                            || n.host_key == node.host_key),
                    "节点名称或身份重复，或已达到 32 台上限"
                );
                self.authorize(&req.id, node, true)?;
                if let Err(e) = (self.call)(s, node, Packet::Probe) {
                    self.authorize(&req.id, node, false)?;
                    return Err(e);
                }
                s.view.config.nodes.push(node.clone());
                added = Some(node);
                format!("加入节点 · {}", node.name)
            }
            "remove" => {
                let node = cfg
                    .node(&req.target)
                    .filter(|n| n.id != cfg.primary)
                    .context("请选择成员节点")?
                    .clone();
                cfg.nodes.retain(|n| n.id != node.id);
                for p in &mut cfg.certificates {
                    p.targets.retain(|id| id != &node.id)
                }
                s.view.receipts.remove(&node.id);
                let message = format!("移除节点 · {}", node.name);
                removed = Some(node);
                message
            }
            "grantDNS" => {
                if req.dns_account.is_empty() && req.domains.is_empty() {
                    cfg.issue_domains.clear();
                    s.dns_profile.clear();
                    "关闭成员端证书申请".into()
                } else {
                    ensure!(
                        valid_id(&req.dns_account)
                            && sites::read_account(&req.dns_account)
                                .is_ok_and(|a| a["kind"] == "dns"),
                        "请先在主节点配置有效的 DNS 账户"
                    );
                    cfg.issue_domains = sites::normalize_domains(&req.domains)?;
                    s.dns_profile = req.dns_account.clone();
                    "更新成员端可申请的域名".into()
                }
            }
            "share" | "issue" | "unshare" | "renew" => match s.change_cert(req) {
                Ok(msg) => msg,
                Err(e) => {
                    s.event(actor, format!("证书任务未完成 · {}", req.name));
                    self.save(s)?;
                    return Err(e);
                }
            },
            _ => bail!("不支持的集群操作"),
        };
        s.view.config.revision += 1;
        s.event(actor, msg);
        if let Err(e) = self.save(s) {
            if let Some(node) = added {
                self.authorize(&req.id, node, false)?;
            }
            return Err(e);
        }
        drop(cert_lock);
        let mut cleanup = Ok(());
        if let Some(n) = removed {
            let local = self.authorize(&req.id, &n, false);
            let remote = (self.call)(s, &n, Packet::Remove);
            if local.is_err() || remote.is_err() {
                let message = format!(
                    "节点已移除，请在离线节点清理集群副本并检查两端的 SSH 授权 · {} · {}",
                    n.name, n.id
                );
                s.event(actor, &message);
                self.save(s)?;
                cleanup = Err(anyhow::anyhow!(message));
            }
        }
        self.distribute(s, false, actor)?;
        cleanup
    }
}
pub fn run(args: &[String]) -> Result<Value> {
    match args {
        [cmd, id] if cmd == "reconcile" && valid_id(id) => {
            Store::open(false)?.reconcile(id)?;
            Ok(json!(true))
        }
        [cmd, id, from] if cmd == "peer" => Ok(json!(Store::open(false)?.receive(
            id,
            from,
            io::stdin().lock()
        )?)),
        [] => {
            let m: Signed = bounded(io::stdin().lock(), 64 << 10)?;
            let req = m.verify()?;
            let store = match Store::open(matches!(req.action.as_str(), "create" | "prepare")) {
                Err(e) if req.action == "list" && missing(&e) => {
                    return Ok(json!({"items":[],"unreadable":0}));
                }
                r => r?,
            };
            store.execute(m, req, "")
        }
        _ => bail!("无效的集群命令"),
    }
}
