use super::*;
use database::Operation;
use std::net::{IpAddr, SocketAddr, TcpListener};
pub(super) const INVALID: &str = "无效的 Compose 应用模板或操作";
pub(super) const CHANGED: &str = "应用编排或资源归属已变化，请在 Docker 工作区核对后重试";
pub(super) const OWNER: &str = "com.starssh.store.instance";
pub(super) fn instance(v: &str) -> bool {
    re!("^[0-9a-f]{32}$").is_match(v)
}
fn zero(v: &u16) -> bool {
    *v == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Recipe {
    pub image: String,
    pub tag: String,
    pub digest: String,
    pub port: u16,
    pub data_path: String,
    pub environment: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub health_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub database: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    engine: String,
    port: u16,
    data_path: String,
    tag_pattern: String,
}
impl Recipe {
    pub fn reference(&self) -> String {
        format!("{}@{}", self.image, self.digest)
    }
    // An in-place replacement can change the pinned image version only.
    // Database profiles additionally restrict both tags to the supported series.
    pub fn can_upgrade_to(&self, next: &Self) -> bool {
        self.digest != next.digest
            && newer(&self.tag, &next.tag)
            && *next == self.with_version(&next.tag, &next.digest)
    }
    fn with_version(&self, tag: &str, digest: &str) -> Self {
        Self {
            tag: tag.into(),
            digest: digest.into(),
            ..self.clone()
        }
    }
    fn valid(&self, id: &str) -> bool {
        let path = re!(r"^(/[a-zA-Z0-9_-]+)+$");
        if !re!("^compose-[a-z0-9][a-z0-9-]{0,39}$").is_match(id)
            || self.image.len() > 150
            || !re!(r"^(ghcr\.io|docker\.io)/[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9_.-]*$")
                .is_match(&self.image)
            || !re!("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$").is_match(&self.tag)
            || self.tag == "latest"
            || !re!("^sha256:[0-9a-f]{64}$").is_match(&self.digest)
            || self.port == 0
            || self.data_path.len() > 150
            || !path.is_match(&self.data_path)
            || self.health_path.len() > 150
            || self.environment.len() > 32
        {
            return false;
        }
        static PROFILES: std::sync::LazyLock<BTreeMap<String, Profile>> =
            std::sync::LazyLock::new(|| {
                serde_json::from_str(include_str!("../../store-databases.json")).unwrap()
            });
        if let Some(p) = PROFILES.get(id) {
            return p.engine == self.database
                && self.image == format!("docker.io/library/{}", p.engine)
                && p.port == self.port
                && self.data_path == p.data_path
                && self.environment.is_empty()
                && self.health_path.is_empty()
                && Regex::new(&p.tag_pattern).unwrap().is_match(&self.tag);
        }
        if !self.database.is_empty()
            || !path.is_match(&self.health_path)
            || self.environment.iter().any(|(k, v)| {
                !re!("^[A-Z][A-Z0-9_]{0,63}$").is_match(k)
                    || !re!("^[A-Za-z0-9_./:@,+ -]{1,200}$").is_match(v)
            })
        {
            return false;
        }
        id != "compose-star-ssh-sync"
            || (self.image == "ghcr.io/qiweiff/star-ssh-sync"
                && self.port == 14403
                && self.data_path == "/app/data"
                && self.health_path == "/health"
                && self.environment.len() == 2
                && self
                    .environment
                    .get("STAR_SSH_SYNC_ADDR")
                    .is_some_and(|v| v == ":14403")
                && self
                    .environment
                    .get("STAR_SSH_SYNC_DATA_DIR")
                    .is_some_and(|v| v == "/app/data"))
    }
}

// Compare only versioned tags with the same image variant. Do not infer
// ordering for arbitrary tags, prereleases, malformed numbers or overflows.
fn version(tag: &str) -> Option<([u64; 4], &str)> {
    let tag = tag.strip_prefix('v').unwrap_or(tag);
    let (numbers, suffix) = tag.split_at(tag.find('-').unwrap_or(tag.len()));
    if !suffix.is_empty() && !re!(r"^-[a-z]+$").is_match(suffix) {
        return None;
    }
    let mut parts = [0; 4];
    if !numbers.contains('.') {
        return None;
    }
    for (i, part) in numbers.split('.').enumerate() {
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *parts.get_mut(i)? = part.parse().ok()?;
    }
    Some((parts, suffix))
}

fn newer(from: &str, to: &str) -> bool {
    matches!((version(from), version(to)), (Some((a, x)), Some((b, y))) if x == y && a < b)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    pub mode: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ip: String,
    #[serde(default, skip_serializing_if = "zero")]
    pub port: u16,
}
impl Binding {
    pub fn valid(&self) -> bool {
        match self.mode.as_str() {
            "none" => self.port == 0 && self.ip.is_empty(),
            "local" | "all" => self.port != 0 && self.ip.is_empty(),
            "ip" => {
                self.port != 0
                    && self.ip.parse::<IpAddr>().is_ok_and(|a| {
                        a.to_string() == self.ip
                            && !a.is_unspecified()
                            && !a.is_multicast()
                            && self.ip != "255.255.255.255"
                            && !matches!(a,IpAddr::V6(v) if v.to_ipv4_mapped().is_some())
                    })
            }
            _ => false,
        }
    }
    pub fn host(&self) -> &str {
        match self.mode.as_str() {
            "local" => "127.0.0.1",
            "all" => "0.0.0.0",
            _ => &self.ip,
        }
    }
    fn endpoint(&self) -> Result<SocketAddr> {
        Ok(SocketAddr::new(self.host().parse()?, self.port))
    }
    pub fn check(&self, occupied: Option<&Self>) -> Result<()> {
        ensure!(self.valid(), INVALID);
        if self.mode == "none" {
            return Ok(());
        }
        let mut addr = self.endpoint()?;
        if occupied.is_some_and(|b| {
            self.port == b.port
                && (self.host() == b.host()
                    || addr.is_ipv4()
                        && (b.mode == "all"
                            || self.mode == "all"
                                && b.host().parse::<std::net::Ipv4Addr>().is_ok()))
        }) {
            addr.set_port(0)
        }
        TcpListener::bind(addr).map_err(|_| {
            anyhow!(
                "无法监听 {}，请确认 IP 属于此服务器且端口未被占用",
                self.endpoint().unwrap()
            )
        })?;
        Ok(())
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Rollback {
    pub binding: Binding,
    pub attempt: Binding,
    pub running: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct PendingUpgrade {
    pub from: String,
    pub to: String,
    pub running: bool,
}

// Keep both allowed digests while replacing or restoring a container. A new
// catalog revision may already be in use when recovering an interrupted update.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Upgrade {
    pub pending: PendingUpgrade,
    original_digest: String,
    target_digest: String,
}
impl Upgrade {
    pub fn new(original: &Recipe, target: &Recipe, running: bool) -> Self {
        Self {
            pending: PendingUpgrade {
                from: original.tag.clone(),
                to: target.tag.clone(),
                running,
            },
            original_digest: original.digest.clone(),
            target_digest: target.digest.clone(),
        }
    }
    pub fn original(&self, r: &Recipe) -> Recipe {
        r.with_version(&self.pending.from, &self.original_digest)
    }
    pub fn target(&self, r: &Recipe) -> Recipe {
        r.with_version(&self.pending.to, &self.target_digest)
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    pub id: String,
    pub template: Recipe,
    pub request: Action,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Action {
    #[serde(rename = "type")]
    pub kind: String,
    pub binding: Option<Binding>,
    pub previous: Option<Binding>,
    pub rollback: Option<Rollback>,
    #[serde(rename = "fromTag")]
    pub from_tag: Option<String>,
    pub running: Option<bool>,
    #[serde(rename = "pendingUpgrade")]
    pub pending_upgrade: Option<PendingUpgrade>,
    #[serde(default)]
    pub instance: String,
    #[serde(default)]
    pub confirm: String,
    pub operation: Option<Operation>,
}
impl Request {
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        ensure!(bytes.len() <= 16384, INVALID);
        let r: Self = serde_json::from_slice(bytes).map_err(|_| anyhow!(INVALID))?;
        ensure!(r.template.valid(&r.id) && r.valid(), INVALID);
        Ok(r)
    }
    fn valid(&self) -> bool {
        let a = &self.request;
        let id = instance(&a.instance);
        let b = a.binding.as_ref();
        let prev = a.previous.as_ref();
        let none = b.is_none() && prev.is_none();
        if a.from_tag.is_some() || a.running.is_some() {
            return a.kind == "upgrade"
                && id
                && prev.is_some_and(Binding::valid)
                && b.is_none()
                && a.pending_upgrade.is_none()
                && a.operation.is_none()
                && a.rollback.is_none()
                && a.confirm.is_empty()
                && a.running.is_some()
                && a.from_tag
                    .as_deref()
                    .is_some_and(|tag| newer(tag, &self.template.tag));
        }
        if let Some(pending) = &a.pending_upgrade {
            return a.kind == "recoverUpgrade"
                && id
                && none
                && a.operation.is_none()
                && a.rollback.is_none()
                && a.confirm.is_empty()
                && newer(&pending.from, &pending.to);
        }
        if matches!(a.kind.as_str(), "deleteVolume" | "clearVolumeRecord") {
            return none
                && a.operation.is_none()
                && a.rollback.is_none()
                && id
                && a.confirm == format!("starssh-{}_data", self.id);
        }
        if !a.confirm.is_empty() {
            return false;
        }
        if let Some(op) = &a.operation {
            return a.kind == "database"
                && none
                && a.rollback.is_none()
                && id
                && op.valid(&self.template.database);
        }
        if let Some(r) = &a.rollback {
            return a.kind == "recover" && none && id && r.binding.valid() && r.attempt.valid();
        }
        match a.kind.as_str() {
            "status" => none && a.instance.is_empty(),
            "install" => b.is_some_and(Binding::valid) && prev.is_none() && a.instance.is_empty(),
            "rebind" => b.is_some_and(Binding::valid) && prev.is_some_and(Binding::valid) && id,
            "start" | "restart" => b.is_none() && prev.is_some_and(Binding::valid) && id,
            "stop" | "uninstall" | "logs" => none && id,
            _ => false,
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Deployment {
    pub id: String,
    pub instance: String,
    pub volume_owner: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub provisioning: bool,
    pub binding: Binding,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollback: Option<Rollback>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upgrade: Option<Upgrade>,
    pub template: Recipe,
}
impl Deployment {
    pub fn project(&self) -> String {
        format!("starssh-{}", self.id)
    }
    pub fn volume(&self) -> String {
        format!("{}_data", self.project())
    }
    pub fn network(&self) -> String {
        format!("{}_default", self.project())
    }
    pub fn render(&self) -> Result<Vec<u8>> {
        let r = &self.template;
        ensure!(
            r.valid(&self.id)
                && instance(&self.instance)
                && instance(&self.volume_owner)
                && self.binding.valid(),
            INVALID
        );
        if let Some(b) = &self.rollback {
            ensure!(
                !self.provisioning
                    && b.binding.valid()
                    && b.attempt.valid()
                    && (self.binding == b.binding || self.binding == b.attempt),
                INVALID
            );
        }
        if let Some(u) = &self.upgrade {
            let original = u.original(r);
            let target = u.target(r);
            ensure!(
                !self.provisioning
                    && self.rollback.is_none()
                    && original.valid(&self.id)
                    && target.valid(&self.id)
                    && original.can_upgrade_to(&target)
                    && (*r == original || *r == target),
                INVALID
            );
        }
        let labels = json!({(OWNER):self.instance});
        let mut app = json!({"image":r.reference(),"restart":"unless-stopped","labels":labels,"environment":r.environment,
       "volumes":[format!("data:{}",r.data_path)],
       "healthcheck":{"test":["CMD","wget","-q","-O","/dev/null",format!("http://127.0.0.1:{}{}",r.port,r.health_path)],
       "interval":"15s","timeout":"4s","retries":3,"start_period":"10s"}});
        if !r.database.is_empty() {
            database::service(r, &mut app)
        }
        if self.binding.mode != "none" {
            app["ports"] = json!([format!("{}:{}", self.binding.endpoint()?, r.port)])
        }
        // Existing installations authenticate the *bytes* of the whole file.
        // Match encoding/json's sorted maps, declared struct order and HTML escaping.
        #[derive(Serialize)]
        struct Document<'a> {
            name: String,
            networks: Value,
            services: Value,
            volumes: Value,
            #[serde(rename = "x-starssh")]
            deployment: &'a Deployment,
        }
        app.sort_all_objects();
        let doc = Document {
            name: self.project(),
            networks: json!({"default":{"labels":labels}}),
            services: json!({"app":app}),
            volumes: json!({"data":{"external":true,"name":self.volume()}}),
            deployment: self,
        };
        Ok(serde_json::to_string_pretty(&doc)?
            .replace('>', r"\u003e")
            .replace('<', r"\u003c")
            .replace('&', r"\u0026")
            .into_bytes())
    }

    pub fn read(dir: &Path, id: &str) -> Result<Option<(Self, bool)>> {
        let mut found = None;
        for (file, retained) in [("compose.yaml", false), ("retained.json", true)] {
            let path = dir.join(file);
            if !exists(&path)? {
                continue;
            }
            let m = path.symlink_metadata()?;
            ensure!(
                found.is_none()
                    && m.is_file()
                    && trusted(&m)
                    && m.mode() & 0o777 == 0o600
                    && m.len() <= 32768,
                CHANGED
            );
            let raw = read_file(&path, 32768)?;
            #[derive(Deserialize)]
            struct Manifest {
                #[serde(rename = "x-starssh")]
                deployment: Deployment,
            }
            let d = serde_json::from_slice::<Manifest>(&raw)
                .map_err(|_| anyhow!(CHANGED))?
                .deployment;
            ensure!(
                d.id == id
                    && d.render().is_ok_and(|r| r == raw)
                    && (retained || !d.provisioning)
                    && (!retained || (d.rollback.is_none() && d.upgrade.is_none())),
                CHANGED
            );
            found = Some((d, retained));
        }
        Ok(found)
    }
}
