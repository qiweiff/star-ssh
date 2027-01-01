use crate::{HELPER_PATH, atomic_write};
use anyhow::{Context, Result, bail, ensure};
use std::{
    env, fs,
    io::{self, Read},
    os::fd::AsRawFd,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::LazyLock,
    thread::sleep,
    time::{Duration, Instant},
};

#[derive(Default, Debug, Clone)]
pub struct Service {
    pub name: String,
    pub description: String,
    pub start: String,
    pub stop: String,
    pub reload: String,
    pub pid_file: String,
    pub after: String,
    pub custom_unit: String,
    pub enable_on_start: bool,
    pub run_to_completion: bool,
}

fn exists(bin: &str) -> bool {
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .any(|p| {
            p.join(bin)
                .metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}
pub fn kind() -> &'static str {
    static HOST: LazyLock<&str> = LazyLock::new(|| {
        if fs::read_to_string("/proc/1/comm")
            .unwrap_or_default()
            .trim()
            == "systemd"
            && Path::new("/run/systemd/system").is_dir()
            && exists("systemctl")
        {
            "systemd"
        } else if Path::new("/run/openrc/softlevel").is_file()
            && exists("rc-service")
            && exists("rc-update")
        {
            "openrc"
        } else {
            ""
        }
    });
    *HOST
}

fn command(bin: &str, args: &[&str]) -> Result<(i32, String)> {
    let limit = if bin == "systemctl"
        && matches!(
            args.first().copied(),
            Some("start" | "stop" | "restart" | "enable" | "disable" | "daemon-reload")
        ) {
        30
    } else {
        8
    };
    let (mut output, writer) = io::pipe()?;
    // Keep draining a noisy child even when the diagnostic buffer is full.
    // Only the read end is nonblocking. Grandchildren may inherit the writer.
    if unsafe { libc::fcntl(output.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error().into());
    }
    let mut child = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(writer.try_clone()?)
        .stderr(writer)
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(limit);
    let mut bytes = Vec::new();
    let mut chunk = [0; 8192];
    let status = loop {
        let status = child.try_wait()?;
        match output.read(&mut chunk) {
            Ok(n) if n != 0 => {
                bytes.extend_from_slice(&chunk[..n.min(65536 - bytes.len())]);
                if let Some(s) = status {
                    if bytes.len() == 65536 {
                        break s;
                    }
                    continue;
                }
                if Instant::now() < deadline {
                    continue;
                }
            }
            Err(e)
                if !matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) =>
            {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.into());
            }
            _ => {}
        }
        if let Some(s) = status {
            break s;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("{bin} {}: timeout", args.join(" "))
        }
        sleep(Duration::from_millis(10));
    };
    Ok((
        status.code().unwrap_or(-1),
        String::from_utf8_lossy(&bytes).trim().into(),
    ))
}
fn checked(bin: &str, args: &[&str]) -> Result<String> {
    let (rc, text) = command(bin, args)?;
    ensure!(
        rc == 0,
        "{bin} {}: exit status {rc}: {text}",
        args.join(" ")
    );
    Ok(text)
}
pub fn shutting_down() -> bool {
    if kind() == "openrc" {
        return fs::read_to_string("/run/openrc/softlevel")
            .map_or(true, |s| s.trim() == "shutdown");
    }
    !command("systemctl", &["is-system-running"]).is_ok_and(|(_, s)| {
        matches!(
            s.as_str(),
            "running" | "starting" | "initializing" | "degraded" | "maintenance"
        )
    })
}
impl Service {
    pub fn invoked_by_init(&self) -> bool {
        if env::var("RC_SVCNAME").ok().as_ref() == Some(&self.name) {
            return true;
        }
        if self.run_to_completion
            && fs::read_to_string(self.openrc_pid())
                .is_ok_and(|s| s.trim() == std::process::id().to_string())
        {
            return true;
        }
        let unit = self.unit();
        fs::read_to_string("/proc/self/cgroup")
            .unwrap_or_default()
            .lines()
            .any(|l| l.split('/').any(|s| s == unit))
    }
    fn openrc_pid(&self) -> String {
        format!("/run/{}.pid", self.name)
    }
    fn unit(&self) -> String {
        format!("{}.service", self.name)
    }
    fn path(&self, manager: &str) -> PathBuf {
        if manager == "openrc" {
            Path::new("/etc/init.d").join(&self.name)
        } else {
            Path::new("/etc/systemd/system").join(self.unit())
        }
    }
    pub fn installed(&self) -> Result<bool> {
        let exists = |k| match self.path(k).symlink_metadata() {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        };
        if kind().is_empty() {
            ensure!(
                !exists("systemd")? && !exists("openrc")?,
                "管理 {} 需要运行中的 systemd 或 OpenRC",
                self.name
            );
            return Ok(false);
        }
        Ok(exists(kind())?)
    }
    /// Relocate the PID file of an installed service without changing its
    /// running state or boot policy. Leave other local unit edits intact.
    pub fn refresh_pid_if_installed(&self, previous: &Path) -> Result<()> {
        if !self.installed()? {
            return Ok(());
        }
        self.refresh_pid(&self.path(kind()), kind(), previous, || {
            checked("systemctl", &["daemon-reload"]).map(drop)
        })
    }
    fn refresh_pid(
        &self,
        path: &Path,
        manager: &str,
        previous: &Path,
        mut reload: impl FnMut() -> Result<()>,
    ) -> Result<()> {
        let old = previous.to_str().context("无效的 PID 文件路径")?;
        ensure!(
            previous.is_absolute()
                && Path::new(&self.pid_file).is_absolute()
                && !old.contains(['\r', '\n'])
                && !self.pid_file.contains(['\r', '\n']),
            "无效的 PID 文件路径"
        );
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let meta = file.metadata()?;
        ensure!(meta.is_file(), "{} 不是普通文件", path.display());
        let mut original = String::new();
        file.take(1_048_577).read_to_string(&mut original)?;
        ensure!(original.len() <= 1_048_576, "服务定义文件过大");
        let field = if manager == "systemd" {
            "PIDFile"
        } else {
            "pidfile"
        };
        let mut lines = original
            .lines()
            .filter(|s| s.split_once('=').is_some_and(|(k, _)| k.trim() == field));
        let line = lines.next().context("服务定义缺少 PID 文件路径")?;
        let updated = Self::pid_line(manager, &self.pid_file);
        ensure!(
            lines.next().is_none() && (line == Self::pid_line(manager, old) || line == updated),
            "服务定义中的 PID 文件路径与迁移目录不符"
        );
        if line == updated {
            return Ok(());
        }
        let mut content = String::new();
        for part in original.split_inclusive('\n') {
            if part.trim_end_matches(['\n', '\r']) == line {
                content.push_str(&updated);
                content.push_str(&part[line.len()..]);
            } else {
                content.push_str(part);
            }
        }
        let mode = meta.permissions().mode() & 0o777;
        atomic_write(path, content.as_bytes(), mode)?;
        if manager == "systemd"
            && let Err(e) = reload()
        {
            atomic_write(path, original.as_bytes(), mode)
                .with_context(|| format!("{e:#}，还原原服务定义失败"))?;
            reload().with_context(|| format!("{e:#}，原服务定义已还原，但重新加载失败"))?;
            return Err(e);
        }
        Ok(())
    }
    fn pid_line(manager: &str, pid: &str) -> String {
        if manager == "systemd" {
            format!("PIDFile={}", pid.replace('%', "%%"))
        } else {
            format!("pidfile='{}'", pid.replace('\'', "'\"'\"'"))
        }
    }
    pub fn prepare(&self) -> Result<()> {
        ensure!(
            !kind().is_empty(),
            "当前环境没有运行可用的 systemd 或 OpenRC 服务管理器"
        );
        ensure!(
            !self.pid_file.contains(['\r', '\n']),
            "服务 PID 文件路径包含换行符"
        );
        let path = self.path(kind());
        let (content, mode) = if kind() == "openrc" {
            (self.openrc_script(), 0o755)
        } else {
            (self.systemd_unit(), 0o644)
        };
        let unchanged = match fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
        {
            Ok(mut file) => {
                let m = file.metadata()?;
                ensure!(m.is_file(), "{} 不是普通文件，请手动修正", path.display());
                let mut buf = Vec::new();
                m.permissions().mode() & 0o777 == mode
                    && m.len() == content.len() as u64
                    && file.read_to_end(&mut buf)? == content.len()
                    && buf == content.as_bytes()
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        if !unchanged {
            atomic_write(path, content.as_bytes(), mode)
                .with_context(|| format!("写入系统服务 {}（需要 root 权限）", self.name))?;
        } else if kind() == "systemd"
            && checked(
                "systemctl",
                &[
                    "show",
                    "--property=NeedDaemonReload",
                    "--value",
                    &self.unit(),
                ],
            )
            .is_ok_and(|t| t == "no")
        {
            return Ok(());
        }
        if kind() == "systemd" {
            checked("systemctl", &["daemon-reload"])?;
        }
        Ok(())
    }
    pub fn control(&self, action: &str) -> Result<()> {
        if kind() == "openrc" {
            checked("rc-service", &[&self.name, action])?;
        } else {
            checked("systemctl", &[action, &self.unit()])?;
        }
        Ok(())
    }
    pub fn start(&self) -> Result<()> {
        self.prepare()?;
        let crashed = kind() == "openrc"
            && (!self.pid_file.is_empty() || self.run_to_completion)
            && command("rc-service", &[&self.name, "status"]).is_ok_and(|(rc, _)| rc == 32);
        let register = self.enable_on_start && !self.enabled();
        if register {
            self.change_boot(true)?;
        }
        if let Err(e) = self.control(if crashed { "restart" } else { "start" }) {
            if register && let Err(rollback) = self.change_boot(false) {
                bail!("{e:#}\n{rollback:#}")
            }
            return Err(e);
        }
        Ok(())
    }
    pub fn restart(&self) -> Result<()> {
        if self.enable_on_start {
            self.stop()?;
            return self.start();
        }
        self.prepare()?;
        self.control("restart")
    }
    pub fn stop(&self) -> Result<()> {
        if !self.installed()? {
            return Ok(());
        }
        self.control("stop")?;
        if self.enable_on_start {
            self.change_boot(false)?
        }
        Ok(())
    }
    pub fn state(&self) -> Result<String> {
        if !self.installed()? {
            return Ok("stopped".into());
        }
        if kind() == "openrc" {
            let (rc, msg) = command("rc-service", &[&self.name, "status"])?;
            return Ok(match rc {
                0 => "running",
                3 | 16 | 32 => "stopped",
                8 => "starting",
                4 => "stopping",
                _ => bail!("rc-service {} status: {rc}: {msg}", self.name),
            }
            .into());
        }
        let state = checked(
            "systemctl",
            &["show", "--property=ActiveState", "--value", &self.unit()],
        )?;
        Ok(match state.as_str() {
            "active" | "reloading" => "running",
            "activating" => "starting",
            "deactivating" => "stopping",
            "inactive" => "stopped",
            "failed" => "failed",
            _ => bail!("无法识别 {} 的服务状态 {:?}", self.name, state),
        }
        .into())
    }
    pub fn enabled(&self) -> bool {
        match kind() {
            "openrc" => Path::new("/etc/runlevels/default")
                .join(&self.name)
                .exists(),
            "systemd" => command("systemctl", &["is-enabled", &self.unit()])
                .is_ok_and(|(_, s)| s == "enabled"),
            _ => false,
        }
    }
    pub fn set_boot(&self, enable: bool) -> Result<()> {
        if enable {
            self.prepare()?;
            if self.enabled() {
                return Ok(());
            }
        } else if !self.installed()? {
            return Ok(());
        }
        self.change_boot(enable)
    }
    pub fn change_boot(&self, enable: bool) -> Result<()> {
        if kind() == "openrc" {
            if !enable && !self.enabled() {
                return Ok(());
            }
            checked(
                "rc-update",
                &[if enable { "add" } else { "del" }, &self.name, "default"],
            )?;
            return Ok(());
        }
        self.control(if enable { "enable" } else { "disable" })
    }
    pub fn remove(&self) -> Result<()> {
        if !self.installed()? {
            return Ok(());
        }
        self.control("stop")?;
        self.change_boot(false)?;
        if let Err(e) = fs::remove_file(self.path(kind()))
            && e.kind() != io::ErrorKind::NotFound
        {
            return Err(e.into());
        }
        if kind() == "systemd" {
            checked("systemctl", &["daemon-reload"])?;
        }
        Ok(())
    }

    pub fn systemd_unit(&self) -> String {
        if !self.custom_unit.is_empty() {
            return self.custom_unit.clone();
        }
        let mut out = format!(
            "[Unit]\nDescription={}\nAfter=network-online.target",
            self.description
        );
        if !self.after.is_empty() {
            out += &format!(" {0}.service {0}.socket", self.after)
        }
        out += "\nWants=network-online.target\n\n[Service]\n";
        if !self.pid_file.is_empty() {
            out += &format!(
                "Type=forking\n{}\nExecStop={HELPER_PATH} {}\nExecReload={HELPER_PATH} {}\n",
                Self::pid_line("systemd", &self.pid_file),
                self.stop,
                self.reload
            )
        } else if self.run_to_completion {
            out += "Type=exec\nKillMode=mixed\nTimeoutStopSec=6s\n"
        } else {
            out += "Type=exec\nRestart=on-failure\nRestartSec=2s\n"
        }
        out + &format!(
            "ExecStart={HELPER_PATH} {}\n\n[Install]\nWantedBy=multi-user.target\n",
            self.start
        )
    }
    pub fn openrc_script(&self) -> String {
        let mut out = format!(
            "#!/sbin/openrc-run\ndescription='{}'\n\ndepend() {{\n    use net\n",
            self.description
        );
        if !self.after.is_empty() {
            out += &format!("    after {}\n", self.after)
        }
        out += "}\n\n";
        if self.run_to_completion {
            out += &format!(
                "command={HELPER_PATH}\ncommand_args='{}'\ncommand_background=true\npidfile={}\nretry=TERM/5/KILL/1\n",
                self.start,
                self.openrc_pid()
            )
        } else if self.pid_file.is_empty() {
            out += &format!(
                "supervisor=supervise-daemon\ncommand={HELPER_PATH}\ncommand_args='{}'\nrespawn_delay=2\nrespawn_max=0\n",
                self.start
            )
        } else {
            out += &format!(
                r#"{}
extra_started_commands=reload
start() {{ {HELPER_PATH} {}; }}
stop() {{ {HELPER_PATH} {}; }}
reload() {{ {HELPER_PATH} {}; }}

status() {{
    if service_started && ! start-stop-daemon --stop --test --quiet --pidfile "$pidfile"; then
        eerror "status: crashed"
        return 32
    fi
    default_status
}}
"#,
                Self::pid_line("openrc", &self.pid_file),
                self.start,
                self.stop,
                self.reload
            )
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refresh_stopped_service_without_starting_or_changing_boot_policy() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let file = tmp.path().join("nginx");
        let old = Service {
            pid_file: "/old/run/nginx.pid".into(),
            ..Default::default()
        };
        let new = Service {
            pid_file: "/new path's %i/run/nginx.pid".into(),
            ..Default::default()
        };
        let previous = Path::new(&old.pid_file);
        let original = format!("# PIDFile={}\n{}", old.pid_file, old.systemd_unit());
        atomic_write(&file, original.as_bytes(), 0o644)?;
        let mut calls = 0;
        let result = new.refresh_pid(&file, "systemd", previous, || {
            calls += 1;
            if calls == 1 {
                bail!("reload failed")
            }
            assert_eq!(fs::read_to_string(&file)?, original);
            Ok(())
        });
        assert!(result.is_err());
        assert_eq!(calls, 2);
        assert_eq!(fs::read_to_string(&file)?, original);
        new.refresh_pid(&file, "systemd", previous, || Ok(()))?;
        let updated = fs::read_to_string(&file)?;
        assert_eq!(
            updated,
            format!("# PIDFile={}\n{}", old.pid_file, new.systemd_unit())
        );
        assert!(updated.contains("PIDFile=/new path's %%i/run/nginx.pid"));
        new.refresh_pid(&file, "systemd", previous, || panic!("already refreshed"))?;
        atomic_write(&file, old.openrc_script().as_bytes(), 0o755)?;
        new.refresh_pid(&file, "openrc", previous, || panic!("unexpected systemctl"))?;
        assert_eq!(fs::read_to_string(&file)?, new.openrc_script());
        assert_eq!(fs::metadata(&file)?.permissions().mode() & 0o777, 0o755);
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&file, &link)?;
        assert!(
            new.refresh_pid(&link, "openrc", previous, || Ok(()))
                .is_err()
        );
        Ok(())
    }
}
