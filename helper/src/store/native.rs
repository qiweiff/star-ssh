use super::*;
use crate::service::Service;
use std::os::unix::fs::symlink;

const INVALID: &str = "无效的应用或服务操作";
const CHANGED: &str = "配置、版本或运行状态已改变，请重新读取后再操作";
pub(super) const MAX_CONFIG: u64 = 512 << 10;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Spec {
    adapter: String,
    archive: String,
    services: Vec<String>,
    live_upgrade: bool,
}
pub(super) struct Request<'a> {
    pub id: &'a str,
    pub role: &'a str,
    pub action: &'a str,
    params: &'a [String],
    spec: Spec,
}
impl<'a> Request<'a> {
    pub fn parse(args: &'a [String]) -> Result<Self> {
        let [id, rest @ ..] = args else {
            bail!(INVALID)
        };
        let mut specs: BTreeMap<String, Spec> =
            serde_json::from_str(include_str!("../../store-apps.json"))?;
        let spec = specs.remove(id).unwrap_or_default();
        ensure!(
            !spec.services.is_empty() || re!("^tool-[a-z0-9][a-z0-9-]{0,39}$").is_match(id),
            INVALID
        );
        let (role, rest) = match rest {
            [role, tail @ ..] if spec.services.contains(role) => (role.as_str(), tail),
            _ => ("", rest),
        };
        let [action, params @ ..] = rest else {
            bail!(INVALID)
        };
        let expected = match (role.is_empty(), action.as_str()) {
            (true, "status" | "prepare" | "uninstall") => 0,
            (true, "install") => 4,
            (false, "start" | "stop" | "restart" | "enable" | "disable" | "logs" | "read") => 0,
            (false, "validate" | "apply") => 1,
            _ => bail!(INVALID),
        };
        ensure!(params.len() == expected, INVALID);
        Ok(Self {
            id,
            role,
            action,
            params,
            spec,
        })
    }
}
#[derive(Serialize)]
struct Status {
    arch: String,
    dir: PathBuf,
    version: String,
    state: String,
    services: BTreeMap<String, Value>,
    #[serde(skip_serializing_if = "String::is_empty")]
    blocked: String,
    external: bool,
}
impl Status {
    fn block(mut self, req: &Request, reason: &str) -> Result<Value> {
        ensure!(req.action == "status", "{reason}");
        self.blocked = reason.to_owned();
        Ok(json!(self))
    }
}
pub(super) fn release_version(name: &str) -> Option<&str> {
    re!(r"^release-([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5})-[0-9]+$")
        .captures(name)?
        .get(1)
        .map(|m| m.as_str())
}
fn active(dir: &Path) -> Result<String> {
    match fs::read_link(dir.join("active")) {
        Ok(link) => Ok(link.to_str().context(CHANGED)?.to_owned()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.into()),
    }
}
fn switch(dir: &Path, target: &str) -> Result<()> {
    let next = dir.join(".next");
    if exists(&next)? {
        fs::remove_file(&next)?;
    }
    symlink(target, &next)?;
    fs::rename(next, dir.join("active"))?;
    Ok(())
}
fn transfer(dir: &Path, name: &str, suffix: &str, hash: &str) -> Result<Vec<u8>> {
    ensure!(
        !suffix.is_empty()
            && name
                .strip_suffix(&format!(".{suffix}"))
                .is_some_and(|s| re!("^upload-[a-f0-9]{32}$").is_match(s)),
        "无效的安装包或版本"
    );
    let path = dir.join(name);
    let m = path.symlink_metadata()?;
    ensure!(
        m.is_file() && trusted(&m) && m.len() <= archive::MAX,
        "无效的上传文件"
    );
    let bytes = read_file(&path, archive::MAX);
    fs::remove_file(&path)?;
    let bytes = bytes?;
    ensure!(digest(&bytes) == hash, "安装包传输校验失败");
    Ok(bytes)
}
fn binary(mut st: Status, current: &str, req: &Request) -> Result<Value> {
    let valid = re!(r"^binary-([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5})-[0-9a-f]{64}$");
    let dir = &st.dir;
    if !current.is_empty() {
        st.version = valid.captures(current).context("无法识别工具安装记录")?[1].to_owned();
        let m = dir.join(current).symlink_metadata()?;
        ensure!(
            m.is_file() && trusted(&m) && m.mode() & 0o777 == 0o700,
            "工具安装文件已更改，请手动核对"
        );
    }
    let mut keep = false;
    match req.action {
        "status" | "prepare" => return Ok(json!(st)),
        "install" => {
            let [file, version, hash, expected] = req.params else {
                bail!(INVALID)
            };
            ensure!(expected == &format!("{}@{}", st.version, st.state), CHANGED);
            let target = format!("binary-{version}-{hash}");
            ensure!(valid.is_match(&target), "工具版本或摘要无效");
            let bytes = transfer(dir, file, "bin", hash)?;
            archive::verify(&bytes, &st.arch)?;
            ensure!(active(dir)? == current, CHANGED);
            let dest = dir.join(&target);
            atomic_write(&dest, &bytes, 0o700)?;
            keep = current == target;
            if let Err(e) = switch(dir, &target) {
                if !keep {
                    fs::remove_file(dest)?;
                }
                return Err(e);
            }
        }
        "uninstall" => {
            ensure!(!current.is_empty(), "工具未安装");
            fs::remove_file(dir.join("active"))?;
        }
        _ => bail!(INVALID),
    }
    if !keep && !current.is_empty() {
        fs::remove_file(dir.join(current))?;
    }
    Ok(json!({"ok":true}))
}
fn external_xray() -> bool {
    installed("xray")
        || [
            "/usr/bin/xray",
            "/usr/local/bin/xray",
            "/etc/xray",
            "/usr/local/etc/xray",
            "/etc/systemd/system/xray.service",
            "/usr/lib/systemd/system/xray.service",
            "/run/systemd/system/xray.service",
        ]
        .iter()
        .any(|s| exists(Path::new(s)).unwrap_or(true))
}
fn properties(run: &str, bin: &Path, config: Option<&Path>, xray: bool) -> Vec<String> {
    let mut p = vec![
        "DynamicUser=yes".into(),
        "NoNewPrivileges=yes".into(),
        "PrivateTmp=yes".into(),
        "ProtectHome=yes".into(),
        "ProtectSystem=strict".into(),
        "CapabilityBoundingSet=".into(),
        format!("RuntimeDirectory={run}"),
        "RuntimeDirectoryMode=0700".into(),
        format!("BindReadOnlyPaths={}:/run/{run}/app", bin.display()),
    ];
    if xray {
        p.push(format!("Environment=XRAY_LOCATION_ASSET=/run/{run}/app"))
    }
    if let Some(cfg) = config {
        p.push(format!(
            "BindReadOnlyPaths={}:/run/{run}/config.json",
            cfg.display()
        ))
    }
    p
}
pub(super) fn own_unit(properties: &str, expected: &str, exists: bool) -> bool {
    let map: BTreeMap<_, _> = properties
        .lines()
        .filter_map(|s| s.split_once('='))
        .collect();
    if map.get("DropInPaths") != Some(&"") {
        return false;
    }
    match map.get("LoadState").copied() {
        Some("not-found") => map.get("FragmentPath").is_none_or(|s| s.is_empty()),
        Some("loaded") => exists && map.get("FragmentPath") == Some(&expected),
        _ => false,
    }
}

pub(super) struct Managed {
    id: String,
    pub unit: Service,
    config: PathBuf,
    state: String,
    configured: bool,
}
fn configured(path: &Path) -> Result<bool> {
    if !exists(path)? {
        return Ok(false);
    }
    let m = path.symlink_metadata()?;
    ensure!(
        m.is_file() && trusted(&m) && m.mode() & 0o022 == 0,
        "配置文件不安全"
    );
    Ok(true)
}
fn service_cmd(name: &str, args: &[&str]) -> Result<String> {
    let mut cmd = Command::new(name);
    cmd.args(args).stdin(Stdio::null());
    let output = subprocess::capture(
        &mut cmd,
        Instant::now() + Duration::from_secs(8),
        65536,
        None,
    )?;
    ensure!(
        output.status.success() && (!output.truncated || name == "journalctl"),
        "{name} 执行失败"
    );
    Ok(output.out)
}
fn verifier(cmd: &mut Command, fallback: &str) -> Result<String> {
    let until = Instant::now() + Duration::from_secs(8);
    let output = match subprocess::capture(cmd, until, 65536, None) {
        Ok(res) => res,
        Err(_) if Instant::now() >= until => bail!("systemd-run 校验超时，请检查服务器状态"),
        _ => bail!("{fallback}"),
    };
    if output.status.success() && !output.truncated {
        return Ok(output.out);
    }
    for text in [output.err, output.out] {
        if text.contains("Failed to connect to bus")
            || text.contains("Failed to connect to system scope bus")
        {
            bail!("systemd-run 无法连接 D-Bus 系统总线，请检查 dbus 服务")
        }
    }
    bail!("{fallback}")
}
impl Managed {
    pub fn new(dir: &Path, id: &str) -> Result<Self> {
        ensure!(matches!(id, "xray" | "frps" | "frpc"), INVALID);
        let xray = id == "xray";
        let name = format!("star-ssh-{id}");
        let config = if xray {
            dir.join("config.json")
        } else {
            dir.join(format!("{id}.json"))
        };
        let mut props = properties(&name, &dir.join("active"), Some(&config), xray);
        if id == "frps" {
            props.push("CapabilityBoundingSet=CAP_NET_BIND_SERVICE".into());
            props.push("AmbientCapabilities=CAP_NET_BIND_SERVICE".into())
        }
        let description = if xray {
            "Xray-core".into()
        } else {
            format!("{id}\nWants=network-online.target")
        };
        let run = if xray { "xray run" } else { id };
        let custom_unit = format!(
            "[Unit]\nDescription=StarSSH managed {description}\nAfter=network-online.target\n\n[Service]\nType=exec\n{}\nExecStart=/run/{name}/app/{run} -c /run/{name}/config.json\n\n[Install]\nWantedBy=multi-user.target\n",
            props.join("\n")
        );
        Ok(Self {
            id: id.to_owned(),
            config,
            unit: Service {
                name,
                custom_unit,
                ..Default::default()
            },
            state: String::new(),
            configured: false,
        })
    }
    fn unit_name(&self) -> String {
        format!("{}.service", self.unit.name)
    }
    fn path(&self) -> PathBuf {
        Path::new("/etc/systemd/system").join(self.unit_name())
    }
    fn owned(&self) -> Result<bool> {
        let path = self.path();
        let present = exists(&path)?;
        if present && read_file(&path, 1 << 20)? != self.unit.custom_unit.as_bytes() {
            return Ok(false);
        }
        let props = service_cmd(
            "systemctl",
            &[
                "show",
                "--property=FragmentPath,DropInPaths,LoadState",
                &self.unit_name(),
            ],
        )
        .with_context(|| format!("无法核对 {} 系统服务，请检查 systemd", self.unit.name))?;
        Ok(own_unit(&props, path.to_str().context(INVALID)?, present))
    }
    fn guard(&self, dir: &Path, current: &str) -> Result<()> {
        ensure!(
            self.owned()? && self.unit.state()? == self.state && active(dir)? == current,
            CHANGED
        );
        Ok(())
    }
    fn restart(&self) -> Result<()> {
        self.unit.restart()?;
        thread::sleep(Duration::from_millis(1200));
        ensure!(
            self.unit.state()? == "running",
            "服务启动失败，请检查应用日志"
        );
        Ok(())
    }
    fn check(
        &self,
        bin: &Path,
        config: Option<&Path>,
        version: &str,
    ) -> Result<Option<tls::Files>> {
        let xray = self.id == "xray";
        let mut attachments = None;
        let mut temp = None;
        if let Some(path) = config {
            ensure!(configured(path)?, "无法读取配置文件");
            let data = read_file(path, MAX_CONFIG)?;
            if xray {
                let (tmp, files) = tls::stage(bin, &data)?;
                attachments = Some(files);
                temp = tmp;
            } else {
                frp::validate(&self.id, &data)?;
            }
        }
        let bin = temp.as_ref().map_or(bin, |d| d.path());
        let test = bin.join("test.json");
        let config = if temp.is_some() {
            Some(test.as_path())
        } else {
            config
        };
        let run = format!("{}-check", self.unit.name);
        let launch = || {
            let mut cmd = Command::new("systemd-run");
            cmd.stdin(Stdio::null()).args([
                "--wait",
                "--quiet",
                "--collect",
                "--pipe",
                "--property=PrivateNetwork=yes",
            ]);
            for p in properties(&run, bin, config, xray) {
                cmd.arg(format!("--property={p}"));
            }
            cmd.arg("/usr/bin/env")
                .arg(format!("/run/{run}/app/{}", self.id));
            cmd
        };
        let fallback = format!(
            "{} 版本校验失败，请检查 systemd 隔离环境和安装包",
            if xray { "Xray" } else { &self.id }
        );
        let v = verifier(launch().arg(if xray { "version" } else { "-v" }), &fallback)?;
        ensure!(
            if xray {
                v.starts_with(&format!("Xray {version} "))
            } else {
                v == version
            },
            "{fallback}"
        );
        if config.is_some() {
            let mut cmd = launch();
            if xray {
                cmd.args(["run", "-test"]);
            } else {
                cmd.arg("verify");
            }
            let msg = if xray {
                "Xray 配置校验失败，原配置未修改。请检查 JSON 字段与所选版本是否兼容".to_owned()
            } else {
                format!("{} 配置未通过原生校验，请检查端口、地址与隧道设置", self.id)
            };
            verifier(cmd.arg("-c").arg(format!("/run/{run}/config.json")), &msg)?;
        }
        Ok(attachments)
    }
    fn snapshot(&self, version: &str) -> Result<Value> {
        ensure!(configured(&self.config)? == self.configured, CHANGED);
        let data = if self.configured {
            let data = read_file(&self.config, MAX_CONFIG).context("配置不可读或超过 512 KiB")?;
            if self.id != "xray" {
                frp::validate(&self.id, &data)?
            }
            data
        } else {
            vec![]
        };
        let rev = format!(
            "{}@{version}@{}@{}@{}",
            self.id,
            self.state,
            self.configured,
            digest(&data)
        );
        Ok(json!({"revision":rev,"text":String::from_utf8(data)?,"state":self.state}))
    }
    fn action(&mut self, st: &Status, current: &str, req: &Request) -> Result<Value> {
        let action = req.action;
        if action == "logs" {
            let text = service_cmd(
                "journalctl",
                &[
                    "--no-pager",
                    "--quiet",
                    "-n",
                    "100",
                    "-u",
                    &self.unit_name(),
                ],
            )?;
            return Ok(json!({"text":re!(r"\x1b\[[0-9;]*m").replace_all(&text,"")}));
        }
        ensure!(
            !matches!(self.state.as_str(), "starting" | "stopping"),
            "服务正在切换状态，请稍后操作"
        );
        match action {
            "disable" => self.unit.set_boot(false)?,
            "stop" => self.unit.stop()?,
            _ => {
                let old = self.snapshot(&st.version)?;
                if action == "read" {
                    return Ok(old);
                }
                let bin = st.dir.join("active");
                let running = self.state == "running";
                let mut staged = None;
                if matches!(action, "validate" | "apply") {
                    ensure!(old["revision"] == req.params[0], CHANGED);
                    ensure!(
                        !running || self.configured,
                        "运行中缺少原配置，请先停止服务"
                    );
                    let mut bytes = Vec::new();
                    io::stdin().take(MAX_CONFIG + 1).read_to_end(&mut bytes)?;
                    ensure!(
                        bytes.len() <= MAX_CONFIG as usize
                            && serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| v.is_object()),
                        "请提供不超过 512 KiB 的 JSON 对象"
                    );
                    staged = Some(stage(&st.dir, &bytes)?);
                } else {
                    ensure!(self.configured, "请先保存 {} 配置", self.id);
                    ensure!(
                        !(running && action == "start" || !running && action == "restart"),
                        CHANGED
                    );
                }
                let file = staged.as_ref().map_or(self.config.as_path(), |s| s.path());
                let attachments = self.check(&bin, Some(file), &st.version)?;
                if action == "validate" {
                    return Ok(json!({"ok":true}));
                }
                self.guard(&st.dir, current)?;
                ensure!(self.snapshot(&st.version)? == old, CHANGED);
                let previous = tls::deploy(&bin, &attachments)?;
                let undo = || -> Result<()> {
                    if let Some(files) = &previous {
                        tls::write(&bin, files)?
                    }
                    Ok(())
                };
                if let Some(temp) = staged {
                    let publish = if self.configured {
                        fs::rename(temp.path(), &self.config)
                    } else {
                        fs::hard_link(temp.path(), &self.config)
                    };
                    if let Err(e) = publish {
                        undo()?;
                        return Err(e.into());
                    }
                    if running && self.restart().is_err() {
                        let restore = atomic_write(
                            &self.config,
                            old["text"].as_str().context(CHANGED)?.as_bytes(),
                            0o644,
                        );
                        ensure!(
                            undo().is_ok() && restore.is_ok(),
                            "重启失败，恢复原配置失败"
                        );
                        self.restart()
                            .context("已恢复原配置，但重新启动失败，请检查日志")?;
                        bail!("新配置启动失败，已恢复原配置并重新启动")
                    }
                    self.configured = true;
                    return self.snapshot(&st.version);
                }
                let result = if action == "enable" {
                    self.unit.set_boot(true)
                } else {
                    self.restart()
                };
                if let Err(e) = result {
                    undo()?;
                    return Err(e);
                }
            }
        }
        Ok(json!({"ok":true}))
    }
}
fn stage(dir: &Path, bytes: &[u8]) -> Result<NamedTempFile> {
    let mut tmp = NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file()
        .set_permissions(Permissions::from_mode(0o644))?;
    Ok(tmp)
}

struct Initial {
    file: NamedTempFile,
    dest: PathBuf,
    hash: String,
}
impl Initial {
    fn cleanup(&self) {
        if let (Ok(src), Ok(dst)) = (self.file.as_file().metadata(), self.dest.symlink_metadata())
            && src.dev() == dst.dev()
            && src.ino() == dst.ino()
            && read_file(&self.dest, MAX_CONFIG).is_ok_and(|v| digest(&v) == self.hash)
        {
            let _ = fs::remove_file(&self.dest);
        }
    }
}
fn undo_install(services: &[Managed], dir: &Path) -> Result<()> {
    for svc in services {
        let path = svc.path();
        if !exists(&path)? {
            continue;
        }
        ensure!(
            read_file(&path, 1 << 20)? == svc.unit.custom_unit.as_bytes(),
            CHANGED
        );
        fs::remove_file(path)?;
    }
    service_cmd("systemctl", &["daemon-reload"])?;
    fs::remove_file(dir.join("active"))?;
    Ok(())
}
fn install(st: &Status, services: &[Managed], current: &str, req: &Request) -> Result<()> {
    let [file, version, hash, _] = req.params else {
        bail!(INVALID)
    };
    let release = format!("release-{version}-{}", rand::random::<u64>());
    ensure!(
        release_version(&release) == Some(version.as_str()),
        "无效的安装包或版本"
    );
    let bytes = transfer(&st.dir, file, &req.spec.archive, hash)?;
    let dir = st.dir.join(&release);
    private_program_directory(dir.parent().context(INVALID)?, false)?;
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let mut initial = Vec::new();
    let result = (|| -> Result<()> {
        match req.spec.adapter.as_str() {
            "xray-core" => archive::xray(&bytes, &dir, &st.arch)?,
            "frp" => archive::frp(&bytes, &dir, version, &st.arch)?,
            _ => bail!(INVALID),
        }
        let mut snapshots = vec![];
        for svc in services {
            snapshots.push(svc.snapshot(&st.version)?);
            let path = if svc.configured {
                Some(svc.config.as_path())
            } else if svc.id == "frps" {
                let bytes = serde_json::to_vec(
                    &json!({"bindPort":7000,"auth":{"method":"token","token":secret(24)?}}),
                )?;
                initial.push(Initial {
                    file: stage(&st.dir, &bytes)?,
                    dest: svc.config.clone(),
                    hash: digest(&bytes),
                });
                Some(initial.last().unwrap().file.path())
            } else {
                None
            };
            let files = svc.check(&dir, path, version)?;
            tls::deploy(&dir, &files)?;
        }
        for (svc, before) in services.iter().zip(snapshots) {
            svc.guard(&st.dir, current)?;
            ensure!(svc.snapshot(&st.version)? == before, CHANGED);
        }
        for cfg in &initial {
            fs::hard_link(cfg.file.path(), &cfg.dest)?;
        }
        switch(&st.dir, &release)?;
        for svc in services {
            if let Err(e) = svc.unit.prepare() {
                if current.is_empty() {
                    undo_install(services, &st.dir)?
                } else {
                    switch(&st.dir, current)?
                }
                return Err(e);
            }
        }
        if st.state == "running"
            && let Err(e) = services[0].restart()
        {
            switch(&st.dir, current)?;
            services[0]
                .restart()
                .context("升级失败，旧版本已恢复但重启失败")?;
            bail!("升级失败，已恢复旧版本: {e}");
        }
        if !current.is_empty() {
            fs::remove_dir_all(st.dir.join(current))?;
        }
        Ok(())
    })();
    // Failed cleanup of a unit must leave an intact release for a retry.
    if active(&st.dir).is_ok_and(|target| target != release) {
        for cfg in initial {
            cfg.cleanup()
        }
        fs::remove_dir_all(dir)?;
    }
    result
}
pub(super) fn run(args: &[String]) -> Result<Value> {
    let req = Request::parse(args)?;
    let id = req.id;
    let mut st = Status {
        arch: crate::version()["goarch"]
            .as_str()
            .context(INVALID)?
            .to_string(),
        dir: remote_data_dir().join(layout("apps")).join(id),
        version: String::new(),
        state: "stopped".into(),
        services: BTreeMap::new(),
        blocked: String::new(),
        external: false,
    };
    if uid() != 0 {
        return st.block(&req, "管理商店应用需要 root 权限");
    }
    let read = req.action == "status";
    match app_dir(id, req.action == "prepare") {
        Ok(dir) => st.dir = dir,
        Err(e) if read && missing(&e) => (),
        Err(e) => return Err(e),
    }
    let _lock = if read {
        None
    } else {
        Some(crate::lock_config_file(st.dir.join(".lock"))?)
    };
    let current = active(&st.dir)?;
    if id.starts_with("tool-") {
        return binary(st, &current, &req);
    }
    ensure!(
        matches!(req.spec.adapter.as_str(), "xray-core" | "frp"),
        "不支持的应用适配器"
    );
    if crate::service::kind() != "systemd" {
        return st.block(&req, "需要运行中的 systemd");
    }
    if !re!("^/[A-Za-z0-9_./-]+$").is_match(st.dir.to_str().unwrap_or_default()) {
        return st.block(&req, "安装路径仅支持英文、数字、点、下划线和短横线");
    }
    if !current.is_empty() {
        st.version = release_version(&current)
            .context("无法识别应用安装记录")?
            .to_owned();
        private_program_directory(st.dir.join(&current), false)?;
    } else if id == "xray" && external_xray() {
        st.external = true;
        return st.block(&req, "检测到外部安装，保留现有服务和配置");
    }
    let mut services = Vec::new();
    let priority = |s: &str| match s {
        "failed" => 1,
        "running" => 2,
        "starting" => 3,
        "stopping" => 4,
        _ => 0,
    };
    for name in &req.spec.services {
        let mut svc = Managed::new(&st.dir, name)?;
        if !svc.owned()? {
            st.external = true;
            return st.block(
                &req,
                &format!(
                    "检测到其他服务定义或不同的数据目录，请核对 {}",
                    svc.unit_name()
                ),
            );
        }
        svc.state = svc.unit.state()?;
        svc.configured = configured(&svc.config)?;
        st.services.insert(name.clone(),json!({"state":svc.state,"configured":svc.configured,"boot":!current.is_empty()&&svc.unit.enabled()}));
        if priority(&svc.state) > priority(&st.state) {
            st.state.clone_from(&svc.state)
        }
        services.push(svc);
    }
    if read {
        return Ok(json!(st));
    }
    if req.role.is_empty() {
        if req.action == "install" {
            ensure!(
                req.params[3] == format!("{}@{}", st.version, st.state),
                CHANGED
            )
        }
        for svc in &services {
            match svc.state.as_str() {
                "failed" | "stopped" => (),
                "running" => {
                    ensure!(
                        req.action != "uninstall"
                            && req.spec.live_upgrade
                            && services.len() == 1
                            && !st.version.is_empty(),
                        "请先停止 {}，再切换版本或卸载",
                        svc.id
                    );
                    ensure!(svc.configured, "运行中缺少原配置，请先停止服务");
                }
                _ => bail!("服务正在切换状态，请稍后操作"),
            }
        }
        if req.action == "prepare" {
            return Ok(json!(st));
        }
    }
    ensure!(
        !current.is_empty() || req.action == "install",
        "尚未安装应用"
    );
    // The app lock precedes the certificate lock. Certificate deletion does
    // not acquire the app lock when it checks live Xray references.
    let _cert_lock = if id == "xray"
        && matches!(
            req.action,
            "install" | "uninstall" | "apply" | "start" | "restart" | "enable"
        ) {
        Some(crate::site_certs::lock_certificate_files()?)
    } else {
        None
    };
    match req.action {
        "install" => install(&st, &services, &current, &req)?,
        "uninstall" => {
            for svc in &services {
                svc.guard(&st.dir, &current)?;
            }
            for svc in services {
                svc.unit.remove()?;
            }
            fs::remove_file(st.dir.join("active"))?;
            fs::remove_dir_all(st.dir.join(current))?;
        }
        _ => {
            return services
                .iter_mut()
                .find(|s| s.id == req.role)
                .context(INVALID)?
                .action(&st, &current, &req);
        }
    }
    Ok(json!({"ok":true}))
}

#[cfg(test)]
mod transaction_tests {
    use super::*;
    #[test]
    fn tool_integrity_atomic_publication_and_retirement() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path();
        let state = || Status {
            arch: "amd64".into(),
            dir: dir.into(),
            version: String::new(),
            state: "stopped".into(),
            services: BTreeMap::new(),
            blocked: String::new(),
            external: false,
        };
        let mut bytes = vec![0; 64];
        bytes[..6].copy_from_slice(b"\x7fELF\x02\x01");
        bytes[16] = 2;
        bytes[18] = 62;
        bytes[24] = 1;
        let upload = format!("upload-{}.bin", "a".repeat(32));
        let mut args = vec![
            "tool-demo".to_string(),
            "install".into(),
            upload.clone(),
            "1.2.3".into(),
            digest(&bytes),
            "@stopped".into(),
        ];
        let invoke = |args: &[String]| binary(state(), &active(dir)?, &Request::parse(args)?);
        fs::write(dir.join(&upload), b"corrupt")?;
        assert!(invoke(&args).is_err());
        assert!(active(dir)?.is_empty());
        fs::write(dir.join(&upload), &bytes)?;
        invoke(&args)?;
        let current = active(dir)?;
        assert_eq!(dir.join(&current).metadata()?.mode() & 0o777, 0o700);
        fs::write(dir.join(&upload), &bytes)?;
        args[3] = "1.2.4".into();
        assert!(invoke(&args).is_err());
        assert_eq!(active(dir)?, current);
        args[5] = "1.2.3@stopped".into();
        invoke(&args)?;
        assert!(!dir.join(&current).exists());
        let next = active(dir)?;
        assert_ne!(next, current);
        invoke(&["tool-demo".into(), "uninstall".into()])?;
        assert!(!dir.join(&next).exists() && active(dir)?.is_empty());
        Ok(())
    }
    #[test]
    fn revision_covers_contents_scope_and_running_state() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut a = Managed::new(dir.path(), "frps")?;
        let b = Managed::new(dir.path(), "frpc")?;
        let old = a.snapshot("0.73.0")?;
        assert_ne!(old["revision"], b.snapshot("0.73.0")?["revision"]);
        assert_ne!(old["revision"], a.snapshot("0.73.1")?["revision"]);
        a.state = "running".to_owned();
        assert_ne!(old["revision"], a.snapshot("0.73.0")?["revision"]);
        let initial = br#"{"auth":{"method":"token","token":"demo"},"bindPort":7000}"#;
        atomic_write(&a.config, initial, 0o644)?;
        assert!(a.snapshot("0.73.0").is_err());
        a.configured = true;
        let rev = a.snapshot("0.73.0")?;
        assert_eq!(
            rev["revision"],
            format!("frps@0.73.0@running@true@{}", digest(initial))
        );
        fs::set_permissions(&a.config, Permissions::from_mode(0o666))?;
        assert!(a.snapshot("0.73.0").is_err());
        Ok(())
    }
    #[test]
    fn rollback_cleanup_keeps_manual_changes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let dest = dir.path().join("frps.json");
        let cfg = Initial {
            dest: dest.clone(),
            file: stage(dir.path(), b"draft")?,
            hash: digest(b"draft"),
        };
        fs::hard_link(cfg.file.path(), &dest)?;
        cfg.cleanup();
        assert!(!dest.exists());
        fs::hard_link(cfg.file.path(), &dest)?;
        fs::write(&dest, "changed")?;
        cfg.cleanup();
        assert_eq!(fs::read(&dest)?, b"changed");
        atomic_write(&dest, b"draft", 0o644)?;
        cfg.cleanup();
        assert_eq!(fs::read(&dest)?, b"draft");
        Ok(())
    }
    #[test]
    fn validation_errors_hide_diagnostic_details() {
        for msg in [
            "Failed to connect to bus",
            "Failed to connect to system scope bus",
            "invalid syntax",
        ] {
            let error = verifier(
                Command::new("sh").args([
                    "-c",
                    "printf '%s' \"$1 private\" >&2; exit 1",
                    "validate",
                    msg,
                ]),
                "fallback",
            )
            .unwrap_err()
            .to_string();
            assert!(!error.contains("private"));
            assert_eq!(error.contains("D-Bus"), msg.starts_with("Failed"));
        }
    }
}
