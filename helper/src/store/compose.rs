use super::*;
use recipe::{Binding, CHANGED, Deployment, INVALID, OWNER, Request, Rollback, Upgrade};
use std::os::fd::AsRawFd;

#[derive(Clone, Copy)]
pub(super) struct Driver<'a> {
    pub dir: &'a Path,
    pub deadline: Instant,
}
impl<'a> Driver<'a> {
    pub fn new(dir: &'a Path, seconds: u64) -> Self {
        Self {
            dir,
            deadline: Instant::now() + Duration::from_secs(seconds),
        }
    }
    // The signed catalog pins an immutable repository@digest. A matching
    // local image can be reused even when the registry is unreachable.
    fn has_image(self, template: &recipe::Recipe) -> bool {
        self.docker(&[
            "image",
            "inspect",
            "--format",
            "{{.Os}} {{.Architecture}}",
            &template.reference(),
        ])
        .is_ok_and(|platform| {
            crate::version()["goarch"]
                .as_str()
                .is_some_and(|arch| platform == format!("linux {arch}"))
        })
    }
    fn prepare_image(self, template: &recipe::Recipe) -> Result<()> {
        if !self.has_image(template) {
            self.docker(&["pull", &template.reference()])?;
            ensure!(
                self.has_image(template),
                "找不到与服务器平台和目录摘要匹配的镜像"
            );
        }
        Ok(())
    }
    pub fn docker(self, args: &[&str]) -> Result<String> {
        let mut cmd = subprocess::docker(Some(self.dir), args);
        let out = subprocess::capture(&mut cmd, self.deadline, 48 * 1024, None).map_err(|e| {
            if Instant::now() >= self.deadline {
                anyhow!("Docker 操作超时，请刷新检查服务状态")
            } else {
                e
            }
        })?;
        if !out.status.success() {
            let tail = out.err.as_bytes();
            bail!(
                "Docker 操作失败 ({}) {}",
                out.status,
                String::from_utf8_lossy(&tail[tail.len().saturating_sub(768)..])
            );
        }
        // Only diagnostic output can safely be consumed as a tail. A
        // partial resource list must never drive a destructive operation.
        ensure!(
            !out.truncated || matches!(args.first().copied(), Some("compose" | "pull")),
            "Docker 查询结果过长，无法安全核对应用状态"
        );
        Ok(out.out)
    }
}
#[derive(Default)]
pub(super) struct Container {
    pub id: String,
    pub running: bool,
    pub status: String,
    pub health: String,
    binding: Option<Binding>,
    image: String,
    managed_network_only: bool,
}
impl Container {
    fn upgradable(&self) -> bool {
        !self.id.is_empty()
            && if self.running {
                self.status == "running" && self.health == "healthy"
            } else {
                matches!(self.status.as_str(), "exited" | "created")
            }
    }
}
pub(super) fn progress(percent: u8, label: &str) {
    eprintln!(
        "starssh-progress:{}",
        json!({"percent":percent,"label":label})
    );
}

pub(super) fn lock(dir: &Path) -> Result<File> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join(".lock"))?;
    // SAFETY: lock retains ownership of the descriptor until the caller drops it.
    ensure!(
        unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0,
        "无法锁定应用，请等待其他操作完成后重试"
    );
    Ok(lock)
}
impl Deployment {
    pub fn matches_ports(&self, data: &str, actual: bool) -> bool {
        #[derive(Deserialize)]
        struct Host {
            #[serde(rename = "HostIp", alias = "HostIP")]
            ip: String,
            #[serde(rename = "HostPort")]
            port: String,
        }
        type Ports = BTreeMap<String, Option<Vec<Host>>>;
        let Ok(ports) = serde_json::from_str::<Option<Ports>>(data) else {
            return false;
        };
        let mut ports = ports.unwrap_or_default();
        if actual {
            ports.retain(|_, v| v.as_ref().is_some_and(|a| !a.is_empty()))
        }
        if self.binding.mode == "none" {
            return ports.is_empty();
        }
        let key = format!("{}/tcp", self.template.port);
        ports.len() == 1
            && ports.get(&key).and_then(Option::as_ref).is_some_and(|v| {
                v.len() == 1
                    && v[0].ip == self.binding.host()
                    && v[0].port == self.binding.port.to_string()
            })
    }
    pub fn matches_runtime(&self, dir: &Path, ports: &str, mounts: &str) -> bool {
        let Ok(mut mounts) = serde_json::from_str::<Vec<Value>>(mounts) else {
            return false;
        };
        if !self.template.database.is_empty() {
            if mounts.len() != 2 {
                return false;
            }
            if mounts[0]["Type"] == "bind" {
                mounts.swap(0, 1)
            }
            let b = mounts.pop().unwrap();
            if b["Type"] != "bind"
                || b["RW"] != false
                || b["Destination"] != "/run/starssh"
                || b["Source"] != dir.join("runtime").to_string_lossy().as_ref()
            {
                return false;
            }
        }
        mounts.len() == 1
            && mounts[0]["Type"] == "volume"
            && mounts[0]["Name"] == self.volume()
            && mounts[0]["Destination"] == self.template.data_path
            && mounts[0]["RW"] == true
            && self.matches_ports(ports, false)
    }
    pub(super) fn matches_image(&self, image: &str, restoring: bool) -> bool {
        image == self.template.reference()
            || restoring
                && self.upgrade.as_ref().is_some_and(|u| {
                    image == u.original(&self.template).reference()
                        || image == u.target(&self.template).reference()
                })
    }
    fn inspect_container(&self, ctx: Driver, id: &str, restoring: bool) -> Result<Container> {
        ensure!(
            re!("^[a-f0-9]{64}$").is_match(id) && !self.instance.is_empty(),
            CHANGED
        );
        let data=ctx.docker(&["inspect","--type","container","--format",
       r#"{{index .Config.Labels "com.starssh.store.instance"}} {{index .Config.Labels "com.docker.compose.service"}} {{.Config.Image}} {{.State.Running}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}
{{json .HostConfig.PortBindings}}
{{json .Mounts}}
{{.HostConfig.NetworkMode}} {{.HostConfig.PublishAllPorts}}
{{json .NetworkSettings.Ports}}
{{json .NetworkSettings.Networks}}"#,id])?;
        let lines: Vec<_> = data.lines().collect();
        ensure!(
            lines.len() == 6 && lines[3] == format!("{} false", self.network()),
            CHANGED
        );
        let mut current = self.clone();
        if !current.matches_runtime(ctx.dir, lines[1], lines[2]) {
            ensure!(restoring, CHANGED);
            let r = self.rollback.as_ref().context(CHANGED)?;
            current.binding = if self.binding == r.binding {
                r.attempt.clone()
            } else {
                r.binding.clone()
            };
            ensure!(
                current.matches_runtime(ctx.dir, lines[1], lines[2]),
                CHANGED
            );
        }
        let fields: Vec<_> = lines[0].split_whitespace().collect();
        ensure!(
            fields.len() == 6
                && fields[0] == self.instance
                && fields[1] == "app"
                && self.matches_image(fields[2], restoring)
                && matches!(fields[3], "true" | "false"),
            CHANGED
        );
        ensure!(
            fields[4] != "running" || current.matches_ports(lines[4], true),
            CHANGED
        );
        // NetworkMode alone doesn't include networks attached manually after
        // creation. Recreating this container would silently disconnect them.
        let networks: BTreeMap<String, Value> = serde_json::from_str(lines[5]).context(CHANGED)?;
        let managed_network_only = networks.len() == 1 && networks.contains_key(&self.network());
        if restoring && self.upgrade.is_some() {
            ensure!(
                managed_network_only,
                "容器网络已变更，请先在 Docker 工作区核对"
            );
        }
        Ok(Container {
            id: id.into(),
            running: fields[3] == "true",
            status: fields[4].into(),
            health: fields[5].into(),
            binding: Some(current.binding),
            image: fields[2].into(),
            managed_network_only,
        })
    }
    pub fn inspect(&self, ctx: Driver, restoring: bool) -> Result<Container> {
        let ids = ctx.docker(&[
            "ps",
            "-a",
            "--no-trunc",
            "--filter",
            &format!("label=com.docker.compose.project={}", self.project()),
            "--format",
            "{{.ID}}",
        ])?;
        match ids.split_whitespace().collect::<Vec<_>>().as_slice() {
            [] => Ok(Container::default()),
            [id] => self.inspect_container(ctx, id, restoring),
            [a, b] if restoring && (self.rollback.is_some() || self.upgrade.is_some()) => {
                let a = self.inspect_container(ctx, a, true)?;
                let b = self.inspect_container(ctx, b, true)?;
                ensure!(
                    (a.binding != b.binding || a.image != b.image) && !(a.running && b.running),
                    "无法确认新旧容器的归属及状态，请在 Docker 工作区核对后重试"
                );
                Ok(a)
            }
            _ => bail!("发现多个同名项目容器，请在 Docker 工作区核对后重试"),
        }
    }
    // Check the volume last so its ownership check immediately precedes removal.
    pub fn resources(&self, ctx: Driver) -> Result<bool> {
        for (kind, name) in [("network", self.network()), ("volume", self.volume())] {
            let names = ctx.docker(&[
                kind,
                "ls",
                "--filter",
                &format!("name=^{name}$"),
                "--format",
                "{{.Name}}",
            ])?;
            if names.is_empty() {
                if kind == "volume" {
                    return Ok(false);
                }
                continue;
            }
            ensure!(names == name && !self.instance.is_empty(), CHANGED);
            let mut fmt=r#"{{index .Labels "com.starssh.store.instance"}} {{index .Labels "com.docker.compose.project"}}"#.to_owned();
            let expected = if kind == "volume" {
                fmt.push_str(" {{.Driver}} {{len .Options}}");
                format!("{} {} local 0", self.volume_owner, self.project())
            } else {
                format!("{} {}", self.instance, self.project())
            };
            ensure!(
                ctx.docker(&[kind, "inspect", "--format", &fmt, &name])? == expected,
                CHANGED
            );
        }
        Ok(true)
    }
    pub fn require_volume(&self, ctx: Driver) -> Result<()> {
        ensure!(
            self.resources(ctx)?,
            "找不到原数据卷 {}，请先检查 Docker 或恢复备份",
            self.volume()
        );
        Ok(())
    }
    fn remove_retained(&self, ctx: Driver, r: &Request) -> Result<()> {
        let a = &r.request;
        ensure!(
            self.id == r.id
                && !self.provisioning
                && self.instance == a.instance
                && self.volume() == a.confirm,
            CHANGED
        );
        ensure!(
            self.inspect(ctx, false)?.id.is_empty(),
            "应用仍有关联容器，请先在 Docker 工作区核对"
        );
        ensure!(
            ctx.docker(&[
                "ps",
                "-a",
                "--filter",
                &format!("volume={}", self.volume()),
                "--format",
                "{{.ID}}"
            ])?
            .is_empty(),
            "数据卷仍被容器使用，请先在 Docker 工作区核对，包括已停止的容器"
        );
        ensure!(
            Self::read(ctx.dir, &self.id)? == Some((self.clone(), true)),
            CHANGED
        );
        match a.kind.as_str() {
            "deleteVolume" => {
                self.require_volume(ctx)?;
                ctx.docker(&["volume", "rm", &self.volume()])?;
            }
            "clearVolumeRecord" => ensure!(!self.resources(ctx)?, CHANGED),
            _ => bail!(INVALID),
        }
        fs::remove_file(ctx.dir.join("retained.json"))
            .context("数据卷已不存在，清理保留记录失败，请刷新后重试")
    }
    pub fn compose(&self, ctx: Driver, args: &[&str]) -> Result<String> {
        ensure!(
            Self::read(ctx.dir, &self.id)? == Some((self.clone(), false)),
            CHANGED
        );
        let project = self.project();
        let file = ctx.dir.join("compose.yaml");
        let mut cmd = vec![
            "compose",
            "--project-name",
            &project,
            "--env-file",
            "/dev/null",
            "--file",
            file.to_str().context(INVALID)?,
        ];
        cmd.extend_from_slice(args);
        ctx.docker(&cmd)
    }
    pub fn ready(&self, ctx: Driver) -> Result<()> {
        progress(90, "正在检查服务健康状态");
        self.wait_ready(ctx)?;
        progress(100, "服务已就绪");
        Ok(())
    }
    fn wait_ready(&self, ctx: Driver) -> Result<()> {
        let end = (Instant::now()
            + Duration::from_secs(if self.template.database.is_empty() {
                60
            } else {
                120
            }))
        .min(ctx.deadline);
        loop {
            let c = self.inspect(ctx, false)?;
            if c.running && c.status == "running" && c.health == "healthy" {
                return Ok(());
            }
            ensure!(
                c.running
                    && c.status == "running"
                    && c.health != "unhealthy"
                    && Instant::now() < end,
                "服务未通过健康检查，已保留编排和数据，请查看运行日志"
            );
            thread::sleep(Duration::from_secs(2));
        }
    }
    fn replace(&self, dir: &Path, next: &Self) -> Result<()> {
        let body = next.render()?;
        ensure!(
            Self::read(dir, &self.id)? == Some((self.clone(), false)),
            CHANGED
        );
        atomic_write(dir.join("compose.yaml"), &body, 0o600)
    }
    fn apply(&self, ctx: Driver) -> Result<()> {
        let (running, restoring) = match (&self.rollback, &self.upgrade) {
            (Some(r), None) => (r.running, false),
            (None, Some(u)) => (u.pending.running, self.template.tag == u.pending.from),
            _ => bail!(INVALID),
        };
        self.compose(
            ctx,
            &[
                "up",
                "--no-build",
                "--pull",
                "never",
                "--force-recreate",
                if running { "-d" } else { "--no-start" },
            ],
        )?;
        if running {
            if restoring {
                progress(97, "正在检查原版本健康状态");
            } else {
                progress(90, "正在检查服务健康状态");
            }
            self.wait_ready(ctx)?
        } else {
            let c = self.inspect(ctx, false)?;
            ensure!(c.upgradable() && !c.running, "无法保持容器的停止状态");
        }
        self.replace(
            ctx.dir,
            &Self {
                rollback: None,
                upgrade: None,
                ..self.clone()
            },
        )?;
        progress(
            100,
            if restoring {
                "已恢复原版本"
            } else {
                "应用配置已生效"
            },
        );
        Ok(())
    }
    fn restore_binding(&self, dir: &Path) -> Result<()> {
        let ctx = Driver::new(dir, 120);
        self.require_volume(ctx)?;
        self.inspect(ctx, true)?;
        let original = Self {
            binding: self.rollback.as_ref().context(INVALID)?.binding.clone(),
            ..self.clone()
        };
        self.replace(dir, &original)?;
        original.apply(ctx)
    }
    fn rebind(&self, dir: &Path, b: &Binding, running: bool) -> Result<()> {
        if self.binding == *b {
            return Ok(());
        }
        b.check(running.then_some(&self.binding))?;
        let next = Self {
            binding: b.clone(),
            rollback: Some(Rollback {
                binding: self.binding.clone(),
                attempt: b.clone(),
                running,
            }),
            ..self.clone()
        };
        self.replace(dir, &next)?;
        if let Err(e) = next.apply(Driver::new(dir, 180)) {
            if let Err(restore) = next.restore_binding(dir) {
                bail!(
                    "应用监听设置失败（{e}），恢复原设置也失败（{restore}），请检查 Docker 后重试"
                )
            }
            bail!("应用监听设置失败，已恢复原设置。{e}");
        }
        Ok(())
    }

    fn restore_upgrade(&self, dir: &Path) -> Result<()> {
        let ctx = Driver::new(dir, 180);
        let change = self.upgrade.as_ref().context(INVALID)?;
        let original = Self {
            template: change.original(&self.template),
            ..self.clone()
        };
        progress(95, "正在恢复原版本");
        original.require_rollback_image(ctx)?;
        self.require_volume(ctx)?;
        self.inspect(ctx, true)?;
        self.replace(dir, &original)?;
        original.apply(ctx)
    }

    fn require_rollback_image(&self, ctx: Driver) -> Result<()> {
        ensure!(
            ctx.has_image(&self.template),
            "请确认本机有可用于回滚的原版本镜像 {}",
            self.template.reference()
        );
        Ok(())
    }

    fn upgrade(&self, ctx: Driver, r: &Request, c: &Container) -> Result<()> {
        ensure!(
            r.request.from_tag.as_ref() == Some(&self.template.tag)
                && self.template.can_upgrade_to(&r.template),
            "应用版本或模板已变化，请刷新后重新确认"
        );
        ensure!(
            c.upgradable() && r.request.running == Some(c.running),
            "应用运行状态已变化，只有运行正常或已停止的容器可以更新，请刷新后重试"
        );
        ensure!(
            c.managed_network_only,
            "容器网络与编排不一致，重建可能丢失额外连接。请先在 Docker 工作区核对网络。"
        );
        // The switch and its rollback never depend on registry availability.
        // Do not stop the current container until both digests are available.
        progress(10, "正在检查原版本镜像");
        self.require_rollback_image(ctx)?;
        progress(25, "正在拉取并校验新版本镜像");
        let download = Driver {
            deadline: ctx.deadline - Duration::from_secs(180),
            ..ctx
        };
        download
            .prepare_image(&r.template)
            .map_err(|e| anyhow!("新版本镜像下载失败，未更改应用。{e}"))?;
        let current = self.inspect(ctx, false)?;
        ensure!(
            current.id == c.id
                && current.running == c.running
                && current.upgradable()
                && current.managed_network_only,
            "下载期间容器状态已变化，请刷新后重新确认"
        );
        self.require_volume(ctx)?;
        let next = Self {
            template: r.template.clone(),
            upgrade: Some(Upgrade::new(&self.template, &r.template, c.running)),
            ..self.clone()
        };
        progress(68, "正在替换应用容器");
        // Persist both versions before the first destructive Compose operation.
        // A crash or failed restoration leaves a recoverable, locked deployment.
        self.replace(ctx.dir, &next)?;
        if let Err(e) = next.apply(ctx) {
            if let Err(restore) = next.restore_upgrade(ctx.dir) {
                bail!(
                    "更新失败，自动回滚也失败。请检查 Docker 后恢复原版本。更新错误：{e}。回滚错误：{restore}"
                )
            }
            bail!("更新失败，已自动回滚至 {}。{e}", self.template.tag);
        }
        Ok(())
    }

    fn install(
        &mut self,
        ctx: Driver,
        r: &Request,
        mut previous: Option<(Self, bool)>,
    ) -> Result<()> {
        let retained = previous.is_some();
        let resume = retained && !self.provisioning;
        ensure!(
            !retained
                || self.template.image == r.template.image
                    && self.template.data_path == r.template.data_path,
            "保留数据与新模板不匹配，请先检查备份"
        );
        // A new deployment already uses the approved catalog recipe. Reinstall
        // retained volumes with their original digest, even on an older client.
        // Switching images is a separate, recoverable upgrade.
        self.binding = r.request.binding.clone().context(INVALID)?;
        progress(10, "正在检查监听设置");
        self.binding.check(None)?;
        self.instance = secret(16)?;
        if !retained {
            self.volume_owner.clone_from(&self.instance)
        }
        self.provisioning = false;
        let body = self.render()?;
        progress(30, "正在拉取并校验容器镜像");
        ctx.prepare_image(&self.template)?;
        ensure!(
            self.inspect(ctx, false)?.id.is_empty() && Self::read(ctx.dir, &self.id)? == previous,
            CHANGED
        );
        let saved = ctx.dir.join("retained.json");
        if !resume {
            let pending = Self {
                provisioning: true,
                ..self.clone()
            };
            atomic_write(&saved, &pending.render()?, 0o600)?;
            previous = Some((pending, true));
            ctx.docker(&[
                "volume",
                "create",
                "--driver",
                "local",
                "--label",
                &format!("{OWNER}={}", self.volume_owner),
                "--label",
                &format!("com.docker.compose.project={}", self.project()),
                &self.volume(),
            ])?;
        }
        self.require_volume(ctx)?;
        if !self.template.database.is_empty() {
            database::files(ctx.dir, &self.template.database, !resume)?;
        }
        ensure!(Self::read(ctx.dir, &self.id)? == previous, CHANGED);
        atomic_write(&saved, &body, 0o600)?;
        fs::rename(saved, ctx.dir.join("compose.yaml"))?;
        Ok(())
    }
}

pub(super) fn run(r: Request) -> Result<Value> {
    let a = &r.request;
    let action = a.kind.as_str();
    let read = action == "status";
    let (engine, local) = crate::docker::inspect_engine()?;
    let mut st = json!({"state":"missing","engine":engine,"dir":"","volume":"","installed":false,"retained":false});
    if engine["state"] != "running" || engine["compose"].as_str().unwrap_or_default().is_empty() {
        ensure!(read, "请先在 Docker 工作区检查引擎和 Compose");
        return Ok(st);
    }
    let blocked = if !local || !crate::docker::default_context() {
        "请使用当前服务器的本机默认 Docker 服务。"
    } else if uid() != 0 {
        "管理 Compose 应用需要 root 权限。"
    } else {
        ""
    };
    if !blocked.is_empty() {
        ensure!(read, "{blocked}");
        st["blocked"] = json!(blocked);
        return Ok(st);
    }
    let create = action == "install";
    let dir = match app_dir(&r.id, create) {
        Ok(dir) => dir,
        Err(e) if read && missing(&e) => return Ok(st),
        Err(e) => return Err(e),
    };
    st["dir"] = json!(dir);
    let _lock = if read || action == "logs" {
        None
    } else {
        Some(lock(&dir)?)
    };
    let prev = Deployment::read(&dir, &r.id)?;
    let mut d = match &prev {
        None => {
            st["volume"] = json!(format!("starssh-{}_data", r.id));
            if read {
                return Ok(st);
            }
            ensure!(create, CHANGED);
            Deployment {
                id: r.id.clone(),
                instance: String::new(),
                volume_owner: String::new(),
                provisioning: false,
                binding: a.binding.clone().context(INVALID)?,
                rollback: None,
                upgrade: None,
                template: r.template.clone(),
            }
        }
        Some((d, _)) => {
            ensure!(d.template.database == r.template.database, CHANGED);
            st["binding"] = json!(&d.binding);
            st["containerPort"] = json!(d.template.port);
            st["network"] = json!(d.network());
            st["tag"] = json!(d.template.tag);
            st["instance"] = json!(d.instance);
            st["volume"] = json!(d.volume());
            d.clone()
        }
    };
    let installed = matches!(prev, Some((_, false)));
    let retained = matches!(prev, Some((_, true))) && !d.provisioning;
    st["installed"] = json!(installed);
    st["retained"] = json!(retained);
    if matches!(action, "deleteVolume" | "clearVolumeRecord") {
        ensure!(retained, CHANGED);
        d.remove_retained(Driver::new(&dir, 120), &r)?;
        return Ok(st);
    }
    ensure!(
        read || create || installed && d.instance == a.instance,
        CHANGED
    );
    let timeout = match a.operation.as_ref().map(|o| o.kind.as_str()) {
        _ if action == "upgrade" => 420,
        Some("scheduled") => 21600,
        Some("overview" | "password") => 35,
        _ if read || action == "logs" => 35,
        _ => 540,
    };
    let ctx = Driver::new(&dir, timeout);
    if !d.resources(ctx)? && (retained || installed) {
        if read && retained {
            st["state"] = json!("volumeMissing");
            return Ok(st);
        }
        bail!("找不到原数据卷 {}，请先检查 Docker 或恢复备份", d.volume())
    }
    if read && !installed {
        return Ok(st);
    }
    let db = &d.template.database;
    if !db.is_empty() && !create && !read && !matches!(action, "stop" | "logs" | "uninstall") {
        database::files(&dir, db, false)?;
    }
    if let Some(upgrade) = &d.upgrade {
        if read {
            st["pendingUpgrade"] = json!(upgrade.pending);
            st["state"] = json!("pending");
            return Ok(st);
        }
        ensure!(action == "recoverUpgrade", "更新尚未完成，请先恢复原版本");
        ensure!(
            a.pending_upgrade.as_ref() == Some(&upgrade.pending),
            "待恢复的版本已变化，请刷新后重新确认"
        );
        d.restore_upgrade(&dir)?;
        st["tag"] = json!(upgrade.pending.from);
        st["state"] = json!(if upgrade.pending.running {
            "healthy"
        } else {
            "stopped"
        });
        return Ok(st);
    }
    ensure!(action != "recoverUpgrade", "当前没有待恢复的更新，请刷新");
    if let Some(rollback) = &d.rollback {
        if read {
            st["binding"] = json!(rollback.binding);
            st["rollback"] = json!(rollback);
            st["state"] = json!("pending");
            return Ok(st);
        }
        ensure!(
            action == "recover",
            "监听设置尚未应用完成，请刷新或恢复原设置"
        );
        ensure!(
            a.rollback.as_ref() == Some(rollback),
            "待恢复的监听设置已变化，请刷新后重新确认"
        );
        d.restore_binding(&dir)?;
        return Ok(st);
    }
    ensure!(action != "recover", "当前没有待恢复的监听设置，请刷新");
    ensure!(
        a.previous.as_ref().is_none_or(|b| *b == d.binding),
        "监听设置已被修改，请刷新后重试"
    );
    let c = d.inspect(ctx, false)?;
    match action {
        "status" | "database" => {
            if c.upgradable() && d.template.can_upgrade_to(&r.template) {
                st["updateTag"] = json!(r.template.tag);
            }
            st["state"] = json!(if c.running {
                c.health.as_str()
            } else if matches!(c.status.as_str(), "restarting" | "dead") {
                "unhealthy"
            } else {
                "stopped"
            });
            if let Some(op) = &a.operation {
                st["database"] = database::Db { d: &d, c: &c, ctx }.action(op)?
            }
        }
        "logs" => {
            ensure!(!c.id.is_empty(), "尚未创建容器");
            let mut text = d.compose(ctx, &["logs", "--no-color", "--tail", "150", "app"])?;
            if !db.is_empty() {
                text = re!("[0-9a-f]{48}")
                    .replace_all(&text, "[已隐藏]")
                    .into_owned()
            }
            st["logs"] = json!(text)
        }
        "upgrade" => {
            d.upgrade(ctx, &r, &c)?;
            st["tag"] = json!(r.template.tag);
            st["state"] = json!(if c.running { "healthy" } else { "stopped" });
        }
        "rebind" => d.rebind(&dir, a.binding.as_ref().context(INVALID)?, c.running)?,
        "install" | "start" => {
            if create {
                ensure!(!installed && c.id.is_empty(), "该应用已安装，请刷新后管理");
                d.install(ctx, &r, prev)?;
            }
            progress(72, "正在启动 Compose 应用");
            d.compose(ctx, &["up", "-d", "--no-build"])?;
            d.ready(ctx)?;
        }
        "restart" => {
            d.compose(ctx, &["restart", "app"])?;
            d.ready(ctx)?
        }
        "stop" => {
            d.compose(ctx, &["stop", "app"])?;
        }
        "uninstall" => {
            ensure!(!c.running, "请先停止应用再卸载");
            if !db.is_empty() {
                d.set_schedule(-1, 0)?;
            }
            d.compose(ctx, &["down"])?;
            fs::rename(dir.join("compose.yaml"), dir.join("retained.json"))?;
        }
        _ => bail!(INVALID),
    }
    Ok(st)
}
