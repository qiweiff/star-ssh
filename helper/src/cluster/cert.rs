use super::*;
use openssl::{asn1::Asn1Time, x509::X509};
use sha2::{Digest, Sha256};
use std::{
    net::IpAddr,
    os::unix::process::CommandExt,
    process::{Command, Stdio},
};
const PARTIAL: &str = "部分证书未部署，请检查成员任务记录";

#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Certificate {
    id: String,
    pub name: String,
    hosts: Vec<String>,
    digest: String,
    expires: i64,
    auto_renew: bool,
    renew_days: u16,
    renewable: bool,
    #[serde(deserialize_with = "null_default")]
    pub targets: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    problem: String,
}
#[derive(Serialize, Deserialize, PartialEq)]
struct Pair {
    cert: String,
    key: String,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Bundle {
    pub(super) config: Config,
    pairs: BTreeMap<String, Pair>,
}
fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn cert_dir(name: &str) -> PathBuf {
    sites::cert_record_path(name).parent().unwrap().to_owned()
}
fn valid_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && name.len() <= 128 && sites::sanitize_name(name) == name
}
fn source_valid(r: &Value, name: &str) -> bool {
    let dir = cert_dir(name);
    valid_name(name)
        && r["name"] == name
        && r["hosts"].as_array().is_some_and(|a| !a.is_empty())
        && matches!(
            r["certType"].as_str(),
            Some("public" | "selfSigned" | "cloudflareOrigin")
        )
        && private_program_directory(dir.parent().unwrap(), false).is_ok()
        && private_program_directory(&dir, false).is_ok()
        && r["certPath"] == json!(dir.join("server.crt"))
        && r["keyPath"] == json!(dir.join("server.key"))
}
fn renewable(r: &Value) -> bool {
    let settings = &r["settings"];
    r["certType"] == "public"
        && settings["method"] == "dns"
        && (settings["script"].is_null() || settings["script"] == "")
        && (settings["directories"].is_null() || settings["directories"] == json!([]))
}
pub(super) fn catalog() -> Result<Value> {
    let mut names = vec![];
    let mut dns = vec![];
    for record in sites::list_certs()? {
        if let Some(name) = record["name"].as_str().filter(|n| source_valid(&record, n)) {
            names.push(json!({"name":name,"id":name}));
        }
    }
    for account in sites::list_accounts()? {
        if account["kind"] == "dns" {
            dns.push(json!({"name":account["name"],"id":account["id"]}));
        }
    }
    Ok(json!({"certificates":names,"dns":dns}))
}
impl Pair {
    fn validate(&self, hosts: &[String]) -> Result<(i64, i64)> {
        ensure!(
            self.cert.len() + self.key.len() <= 64 << 10,
            "证书文件超过集群分发大小上限"
        );
        let expiry = sites::validate_pair(&self.cert, &self.key, hosts)?;
        let x = X509::from_pem(self.cert.as_bytes())?;
        // Coverage is not sufficient: never let a renewed key implicitly
        // authorize additional subjects that are absent from the grant.
        for san in x.subject_alt_names().into_iter().flatten() {
            if let Some(dns) = san.dnsname() {
                ensure!(
                    hosts.iter().any(|h| h.eq_ignore_ascii_case(dns)),
                    "证书包含未授权的域名"
                )
            }
            if let Some(ip) = san.ipaddress() {
                ensure!(
                    hosts
                        .iter()
                        .filter_map(|h| h.parse::<IpAddr>().ok())
                        .any(|x| match x {
                            IpAddr::V4(a) => ip == a.octets(),
                            IpAddr::V6(a) => ip == a.octets(),
                        }),
                    "证书包含未授权的 IP 地址"
                )
            }
        }
        let issued = Asn1Time::from_unix(0)?.diff(x.not_before())?;
        Ok((
            i64::from(issued.days) * 86400 + i64::from(issued.secs),
            expiry.try_into()?,
        ))
    }
    fn load(dir: &Path) -> Result<Self> {
        private_program_directory(dir, false)?;
        let read = |filename: &str| -> Result<String> {
            Ok(String::from_utf8(
                regular(&dir.join(filename), 64 << 10)?.0,
            )?)
        };
        Ok(Self {
            cert: read("server.crt")?,
            key: read("server.key")?,
        })
    }
}
impl Certificate {
    fn source(&mut self) -> Result<Pair> {
        ensure!(
            valid_name(&self.name),
            "源证书已变更，请检查主节点并重新授权"
        );
        let r = sites::read_cert(&self.name)?;
        ensure!(
            source_valid(&r, &self.name)
                && (self.hosts.is_empty() || r["hosts"] == json!(self.hosts)),
            "源证书已变更，请检查主节点并重新授权"
        );
        let hosts: Vec<String> = serde_json::from_value(r["hosts"].clone())?;
        let pair = Pair::load(&cert_dir(&self.name))?;
        let (_, expires) = pair.validate(&hosts)?;
        let hash = digest(&pair.cert);
        ensure!(
            r["issuedDigest"]
                .as_str()
                .is_none_or(|s| s.is_empty() || s == hash),
            "源证书文件和签发记录不一致"
        );
        self.hosts = hosts;
        self.digest = hash;
        self.expires = expires;
        self.auto_renew = r["autoRenewEnabled"] == true;
        self.renew_days = r["renewBeforeDays"]
            .as_u64()
            .and_then(|v| u16::try_from(v).ok())
            .filter(|&d| d != 0)
            .unwrap_or(30);
        self.renewable = renewable(&r);
        self.problem = if r["lastRenewError"].as_str().is_some_and(|s| !s.is_empty()) {
            "续期未完成，请在主节点检查".into()
        } else {
            String::new()
        };
        Ok(pair)
    }
    fn copy_name(&self, id: &str) -> String {
        format!("cluster-{id}-{}", self.id)
    }
    fn deployed(&self, name: &str, r: &Value) -> bool {
        r["name"] == name
            && r["certType"] == "cluster"
            && r["clusterSource"] == self.name
            && r["issuedDigest"] == self.digest
            && r["hosts"] == json!(self.hosts)
            && r["expiresAt"] == self.expires
    }
    fn deploy(&self, id: &str, pair: &Pair) -> Result<()> {
        ensure!(
            valid_id(id)
                && valid_id(&self.id)
                && !self.hosts.is_empty()
                && digest(&pair.cert) == self.digest,
            "集群证书校验失败"
        );
        let (issued, expires) = pair.validate(&self.hosts)?;
        ensure!(self.expires == expires, "证书、私钥、域名或有效期不匹配");
        let _guard = sites::lock_certificate_files()?;
        let name = self.copy_name(id);
        let dir = cert_dir(&name);
        managed_data_directory(remote_data_dir(), layout("certs"), true)?;
        match private_program_directory(&dir, false) {
            Ok(()) => {
                if sites::cert_record_path(&name)
                    .symlink_metadata()
                    .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
                {
                    ensure!(
                        matches_staged(&dir, &self.digest, &pair.key, false),
                        "本机同名目录已被占用"
                    );
                } else {
                    let prev = sites::read_cert(&name)?;
                    ensure!(
                        prev["certType"] == "cluster" && prev["name"] == name,
                        "本机同名目录已被占用"
                    );
                    if self.deployed(&name, &prev) && Pair::load(&dir).is_ok_and(|old| &old == pair)
                    {
                        return Ok(());
                    }
                }
            }
            Err(e) if missing(&e) => {}
            Err(e) => return Err(e),
        }
        // Build all paths from fixed-size local identifiers, never from a
        // primary-controlled filename, record or deployment command.
        let record = json!({"name":name,"id":name,"certType":"cluster","clusterSource":self.name,"issuedDigest":self.digest,
            "hosts":self.hosts,"certDir":dir,"certPath":dir.join("server.crt"),"keyPath":dir.join("server.key"),"caCertPath":"",
            "expiresAt":expires,"issuedAt":issued,"updatedAt":now()});
        sites::deploy(&record, &pair.cert, &pair.key, "")?;
        Ok(())
    }
}
fn matches_staged(dir: &Path, hash: &str, key: &str, allow_ca: bool) -> bool {
    if private_program_directory(dir, false).is_err() {
        return false;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries {
        let Ok(e) = entry else { return false };
        let file = e.file_name();
        let Some(name) = file.to_str() else {
            return false;
        };
        if name.starts_with(".cert-stage-") && e.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        if !matches!(name, "server.crt" | "server.key") && !(allow_ca && name == "ca.crt") {
            return false;
        }
        let Ok((data, _)) = regular(&e.path(), 64 << 10) else {
            return false;
        };
        if name == "server.key" {
            if data != key.as_bytes() {
                return false;
            }
        } else if format!("{:x}", Sha256::digest(&data)) != hash {
            return false;
        }
    }
    true
}
fn recoverable(id: &str, name: &str) -> bool {
    let path = remote_data_dir()
        .join(layout("acme"))
        .join("finalizing")
        .join(format!("{name}.json"));
    let Ok((bytes, meta)) = regular(&path, 2 << 20) else {
        return false;
    };
    let Ok(j) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    let (Some(issued), Some(key)) = (j["Issued"].as_str(), j["PrivateKey"].as_str()) else {
        return false;
    };
    meta.mode() & 0o077 == 0
        && j["ClusterID"] == id
        && j["Previous"] == ""
        && !issued.is_empty()
        && !key.is_empty()
        && matches_staged(&cert_dir(name), issued, key, true)
}
impl State {
    pub(super) fn authorize_issuance(&self, r: &mut Request) -> Result<()> {
        ensure!(
            self.primary() && r.dns_account == "approved" && valid_id(&self.dns_profile),
            "请先在主节点的集群设置中授权成员申请证书"
        );
        let names = sites::normalize_domains(&r.domains)?;
        ensure!(
            names
                .iter()
                .all(|n| self.view.config.issue_domains.contains(n)),
            "申请的域名不在主节点授权范围内"
        );
        r.domains = names;
        r.dns_account = self.dns_profile.clone();
        Ok(())
    }
    pub(super) fn change_cert(&mut self, r: &Request) -> Result<String> {
        let cfg = &mut self.view.config;
        let idx = cfg.certificates.iter().position(|p| p.name == r.name);
        if r.action == "unshare" {
            cfg.certificates.remove(idx.context("证书未共享")?);
            return Ok(format!("停止分发 · {}", r.name));
        }
        ensure!(
            valid_name(&r.name),
            "请使用字母、数字、点、下划线和短横线命名证书"
        );
        ensure!(
            idx.is_some() || cfg.certificates.len() < 32,
            "每个集群最多共享 32 张证书"
        );
        ensure!(r.targets.len() <= cfg.nodes.len(), "部署节点无效");
        for (i, id) in r.targets.iter().enumerate() {
            ensure!(
                id != &cfg.primary && cfg.node(id).is_some() && !r.targets[..i].contains(id),
                "请选择不同的成员节点"
            );
        }
        let mut p = if let Some(i) = idx {
            cfg.certificates[i].clone()
        } else {
            Certificate {
                id: new_id()?,
                name: r.name.clone(),
                targets: r.targets.clone(),
                ..Default::default()
            }
        };
        let action = match r.action.as_str() {
            "issue" => {
                ensure!(
                    idx.is_none() && !r.dns_account.is_empty(),
                    "请使用新证书名称并选择主节点 DNS 账户"
                );
                managed_data_directory(remote_data_dir(), layout("certs"), true)?;
                ensure!(
                    cert_dir(&r.name)
                        .symlink_metadata()
                        .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
                        || recoverable(&cfg.id, &r.name),
                    "主节点已存在同名证书目录，请选择已有证书"
                );
                let request = json!({"name":r.name,"domains":r.domains,"ca":"letsencrypt","autoRenewEnabled":true,"renewBeforeDays":r.renew_days,
                    "settings":{"method":"dns","keyType":"EC256","dnsAccountId":r.dns_account}});
                sites::issue_locked(request, &cfg.id)?;
                "申请集群证书"
            }
            "renew" => {
                ensure!(idx.is_some() && p.renewable, "请在主节点证书管理中操作");
                let prev = sites::read_cert(&p.name)?;
                ensure!(
                    source_valid(&prev, &p.name)
                        && prev["hosts"] == json!(p.hosts)
                        && renewable(&prev),
                    "请核对主节点的续期配置"
                );
                sites::renew_checked(&p.name, true, Some(&prev))?;
                "手动续期"
            }
            "share" => {
                p.targets = r.targets.clone();
                "更新证书分发"
            }
            _ => bail!("无效的证书操作"),
        };
        p.source()?;
        if let Some(i) = idx {
            cfg.certificates[i] = p
        } else {
            cfg.certificates.push(p)
        }
        Ok(format!("{action} · {}", r.name))
    }
    pub(super) fn bundle(&self, target: &str) -> Result<Bundle> {
        ensure!(self.primary() && self.view.local != target, "分发角色错误");
        ensure!(self.view.config.node(target).is_some(), "成员已移除");
        let mut pairs = BTreeMap::new();
        for p in &self.view.config.certificates {
            if p.targets.iter().any(|id| id == target)
                && let Ok(pair) = p.clone().source()
                && digest(&pair.cert) == p.digest
            {
                pairs.insert(p.id.clone(), pair);
            }
        }
        Ok(Bundle {
            config: self.view.config.clone(),
            pairs,
        })
    }
    pub(super) fn record_receipt(&mut self, id: &str, receipt: Receipt) -> Result<()> {
        let cfg = &self.view.config;
        ensure!(
            self.primary() && id != self.view.local && receipt.revision == cfg.revision,
            "部署回执已过期或节点已移除"
        );
        let name = cfg.node(id).context("节点已移除")?.name.clone();
        let mut rec = Receipt {
            at: now(),
            revision: cfg.revision,
            ..Default::default()
        };
        for p in cfg
            .certificates
            .iter()
            .filter(|p| p.targets.iter().any(|t| t == id))
        {
            if receipt.applied.get(&p.id) == Some(&p.digest) {
                rec.applied.insert(p.id.clone(), p.digest.clone());
            } else {
                rec.error = PARTIAL.into();
            }
        }
        let message = if rec.error.is_empty() {
            "已确认部署"
        } else {
            PARTIAL
        };
        self.view.receipts.insert(id.to_owned(), rec);
        self.event(&name, message);
        Ok(())
    }
    fn pull_due(&self, current: i64) -> bool {
        if self.primary() || self.view.pending {
            return false;
        }
        let cfg = &self.view.config;
        let Some(own) = self.view.receipts.get(&self.view.local) else {
            return true;
        };
        if !own.error.is_empty() || own.revision != cfg.revision {
            return true;
        }
        for p in cfg
            .certificates
            .iter()
            .filter(|p| p.targets.contains(&self.view.local))
        {
            if own.applied.get(&p.id) != Some(&p.digest) || !valid_id(&p.id) {
                return true;
            }
            let name = p.copy_name(&cfg.id);
            if !sites::read_cert(&name).is_ok_and(|v| p.deployed(&name, &v)) {
                return true;
            }
            if !Pair::load(&cert_dir(&name))
                .is_ok_and(|pair| digest(&pair.cert) == p.digest && pair.validate(&p.hosts).is_ok())
            {
                return true;
            }
            if p.auto_renew
                && current
                    >= p.expires
                        .saturating_sub((i64::from(p.renew_days) - 1) * 86400)
            {
                return true;
            }
        }
        false
    }
}
impl Store {
    pub(super) fn apply(&self, s: &mut State, b: Bundle) -> Result<Receipt> {
        let prev = &s.view.config;
        let next = b.config;
        ensure!(
            !s.primary()
                && prev.id == next.id
                && prev.primary == next.primary
                && next.revision >= prev.revision
                && next.revision > 0,
            "过期或不匹配的集群配置"
        );
        for id in [&s.view.local, &prev.primary] {
            ensure!(
                next.node(id) == prev.node(id),
                "节点身份发生变化，请重新配对"
            );
        }
        ensure!(
            next.certificates.len() <= 32 && next.nodes.len() <= 32 && next.users.len() <= 128,
            "集群配置超过限制"
        );
        ensure!(
            next.revision != prev.revision || next == *prev,
            "相同版本的集群配置内容不一致"
        );
        ensure!(
            next.certificates
                .iter()
                .all(|p| valid_id(&p.id) && valid_name(&p.name)),
            "集群证书校验失败"
        );
        let mut rec = Receipt {
            revision: next.revision,
            at: now(),
            error: "等待部署".into(),
            ..Default::default()
        };
        s.view.config = next;
        s.view.pending = false;
        // Persist the revision before publishing any key files.
        s.view.receipts.insert(s.view.local.clone(), rec.clone());
        self.save(s)?;
        rec.error.clear();
        for p in s.view.config.certificates.clone() {
            if !p.targets.contains(&s.view.local) {
                continue;
            }
            match b
                .pairs
                .get(&p.id)
                .context("源证书不可用")
                .and_then(|pair| p.deploy(&s.view.config.id, pair))
            {
                Ok(()) => {
                    rec.applied.insert(p.id, p.digest);
                }
                Err(e) => {
                    rec.error = PARTIAL.into();
                    s.event("系统", format!("{} 部署失败 · {e}", p.name));
                }
            }
        }
        s.view.receipts.insert(s.view.local.clone(), rec.clone());
        s.view.receipts.insert(
            s.view.config.primary.clone(),
            Receipt {
                revision: rec.revision,
                at: rec.at,
                ..Default::default()
            },
        );
        s.event(
            "主节点",
            format!(
                "收到配置 v{} · 已部署 {} 张证书",
                rec.revision,
                rec.applied.len()
            ),
        );
        self.save(s)?;
        Ok(rec)
    }
    pub(super) fn pull(&self, s: &mut State, actor: &str, request: Option<Signed>) -> Result<()> {
        let result = (|| -> Result<()> {
            let reply = (self.call)(s, s.leader()?, Packet::Fetch { request })?;
            let receipt = self.apply(s, reply.bundle.context("缺少集群配置")?)?;
            let error = receipt.error.clone();
            let ack = (self.call)(s, s.leader()?, Packet::Ack { receipt });
            if !error.is_empty() {
                bail!(error)
            }
            if ack.is_err() {
                s.event(actor, "已部署，主节点未确认回执");
                self.save(s)?;
            }
            Ok(())
        })();
        if let Err(e) = &result {
            s.event(actor, format!("拉取未完成，保留现有证书 · {e}"));
            self.save(s)?;
        }
        result
    }
    pub(super) fn distribute(&self, s: &mut State, force: bool, actor: &str) -> Result<()> {
        ensure!(s.primary(), "仅主节点可分发");
        let mut dirty = false;
        for p in &mut s.view.config.certificates {
            let mut next = p.clone();
            if next.source().is_err() {
                next.problem = "源证书不可用，请检查主节点".into();
            }
            if next != *p {
                *p = next;
                dirty = true
            }
        }
        if dirty {
            s.view.config.revision = s
                .view
                .config
                .revision
                .checked_add(1)
                .context("集群配置版本超限")?;
            s.event(actor, "更新共享证书状态");
            self.save(s)?;
        }
        for node in s.view.config.nodes.clone() {
            let mut previous = s.view.receipts.get(&node.id).cloned().unwrap_or_default();
            if node.id == s.view.local
                || (!force
                    && previous.revision == s.view.config.revision
                    && previous.error.is_empty())
            {
                continue;
            }
            let bundle = s.bundle(&node.id)?;
            let reply = (self.call)(s, &node, Packet::Apply { bundle });
            let err = match reply {
                Ok(reply) => reply
                    .receipt
                    .and_then(|r| s.record_receipt(&node.id, r).ok())
                    .is_none()
                    .then(|| "等待节点确认".to_owned()),
                Err(e) => Some(e.to_string()),
            };
            if let Some(msg) = err {
                previous.applied.clear();
                previous.error = msg.clone();
                s.view.receipts.insert(node.id, previous);
                s.event(actor, format!("{} · {msg}", node.name));
            }
            self.save(s)?;
        }
        Ok(())
    }
    pub(super) fn reconcile(&self, id: &str) -> Result<()> {
        let _lock = self.lock(id)?;
        let mut s = self.read(id)?;
        if s.primary() {
            self.distribute(&mut s, false, "自动续期")?
        } else if s.pull_due(now()) {
            self.pull(&mut s, "到期检查", None)?
        }
        Ok(())
    }
}
pub(crate) fn check_source_references(name: &str) -> Result<()> {
    if remote_data_dir()
        .join(layout("clusters"))
        .symlink_metadata()
        .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
    {
        return Ok(());
    }
    let store = Store::open(false)?;
    for id in store.ids()? {
        let s = match store.read(&id) {
            Err(e) if missing(&e) => continue,
            r => r.with_context(|| format!("无法核对集群 {id} 的证书授权，请检查配置文件"))?,
        };
        ensure!(
            !s.primary() || !s.view.config.certificates.iter().any(|p| p.name == name),
            "请先在集群「{}」停止分发此证书",
            s.view.config.name
        );
    }
    Ok(())
}
pub(crate) fn notify_cert(name: &str) {
    notify_other(name, "")
}
pub(super) fn notify_other(name: &str, skip: &str) {
    let Ok(store) = Store::open(false) else {
        return;
    };
    let Ok(ids) = store.ids() else { return };
    for id in ids {
        if id == skip {
            continue;
        }
        if let Ok(s) = store.read(&id)
            && s.primary()
            && s.view.config.certificates.iter().any(|p| p.name == name)
        {
            let mut cmd = Command::new(crate::HELPER_PATH);
            cmd.args(["cluster", "reconcile", &id])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // SAFETY: setsid is async-signal safe and has no pointer arguments.
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setsid() == -1 {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(())
                    }
                });
            }
            if let Ok(mut child) = cmd.spawn() {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
            }
        }
    }
}
pub(crate) fn reconcile_all() -> Result<()> {
    let store = match Store::open(false) {
        Err(e) if missing(&e) => return Ok(()),
        result => result?,
    };
    let mut errors = vec![];
    for id in store.ids()? {
        if let Err(e) = store.reconcile(&id) {
            errors.push(e.to_string())
        }
    }
    ensure!(errors.is_empty(), "{}", errors.join("\n"));
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    #[test]
    fn partial_publish_adopts_only_staged_files() -> Result<()> {
        let d = tempfile::tempdir()?;
        let hash = digest("cert");
        let key = "private";
        let matches = |allow_ca| matches_staged(d.path(), &hash, key, allow_ca);
        atomic_write(d.path().join("server.crt"), b"cert", 0o600)?;
        assert!(matches(false));
        atomic_write(d.path().join("server.key"), b"unexpected", 0o600)?;
        assert!(!matches(false));
        atomic_write(d.path().join("server.key"), key.as_bytes(), 0o600)?;
        assert!(matches(false));
        atomic_write(d.path().join("ca.crt"), b"cert", 0o600)?;
        assert!(!matches(false));
        assert!(matches(true));
        symlink(d.path().join("server.crt"), d.path().join("other"))?;
        assert!(!matches(true));
        Ok(())
    }
    #[test]
    fn restrict_remote_renewals() {
        let mut record = json!({"certType":"public","settings":{"method":"dns"}});
        assert!(renewable(&record));
        record["settings"]["directories"] = json!(["/tmp/test"]);
        assert!(!renewable(&record));
        record["settings"]["directories"] = json!([]);
        record["settings"]["script"] = json!("true");
        assert!(!renewable(&record));
        record["settings"] = json!({"method":"manual"});
        assert!(!renewable(&record));
    }
    #[test]
    fn sanitize_acknowledged_resources() -> Result<()> {
        let local = new_id()?;
        let peer = new_id()?;
        let grant = Certificate {
            id: new_id()?,
            name: "a".into(),
            digest: "digest".into(),
            targets: vec![peer.clone()],
            ..Default::default()
        };
        let cfg = Config {
            id: new_id()?,
            name: "cluster".into(),
            revision: 4,
            primary: local.clone(),
            nodes: vec![Node {
                id: peer.clone(),
                ..Default::default()
            }],
            users: vec![],
            certificates: vec![grant.clone()],
            issue_domains: vec![],
        };
        let mut s = State {
            view: View {
                local,
                config: cfg,
                pending: false,
                receipts: BTreeMap::new(),
                events: vec![],
            },
            private_key: String::new(),
            dns_profile: String::new(),
        };
        let mut r = Receipt {
            revision: 4,
            at: i64::MAX,
            error: "member controls this text".into(),
            applied: BTreeMap::from([("extra".into(), "bad".into())]),
        };
        s.record_receipt(&peer, r.clone())?;
        assert_eq!(s.view.receipts[&peer].error, PARTIAL);
        assert!(s.view.receipts[&peer].applied.is_empty());
        r.applied.insert(grant.id, grant.digest);
        s.record_receipt(&peer, r)?;
        let rec = &s.view.receipts[&peer];
        assert_eq!(rec.applied.len(), 1);
        assert!(rec.error.is_empty());
        assert!(rec.at <= now());
        Ok(())
    }
}
