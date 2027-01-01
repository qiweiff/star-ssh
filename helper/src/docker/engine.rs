use super::{
    apt,
    command::{exists, probe},
    rows::string,
};
use anyhow::{Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{self, Read},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    time::{Duration, Instant},
};
pub(super) struct Platform {
    pub distro: String,
    pub codename: String,
    pub arch: &'static str,
    pub name: String,
}
impl Platform {
    pub fn current() -> Self {
        let release = fs::read_to_string("/etc/os-release").unwrap_or_default();
        let value = |key: &str| {
            release
                .lines()
                .find_map(|line| line.strip_prefix(key))
                .unwrap_or_default()
                .trim_matches(['"', '\''])
                .to_string()
        };
        Self {
            distro: value("ID="),
            codename: value("VERSION_CODENAME="),
            name: value("PRETTY_NAME="),
            arch: match env::consts::ARCH {
                "x86_64" => "amd64",
                "aarch64" => "arm64",
                a => a,
            },
        }
    }
    pub fn supported(&self) -> bool {
        matches!(self.distro.as_str(), "debian" | "ubuntu")
            && matches!(self.arch, "amd64" | "arm64")
            && (2..=32).contains(&self.codename.len())
            && self.codename.bytes().all(|c| c.is_ascii_lowercase())
    }
    pub fn base(&self) -> String {
        format!("https://download.docker.com/linux/{}", self.distro)
    }
}
fn root() -> bool {
    unsafe { libc::geteuid() == 0 }
}
fn env_val(name: &str) -> String {
    env::var(name).unwrap_or_default()
}
fn local_socket(host: &str) -> bool {
    matches!(
        host,
        "unix:///var/run/docker.sock" | "unix:///run/docker.sock"
    )
}
pub(crate) fn default_context() -> bool {
    let context = env_val("DOCKER_CONTEXT");
    if !matches!(context.as_str(), "" | "default") {
        return false;
    }
    let host = env_val("DOCKER_HOST");
    if !host.is_empty() {
        return local_socket(&host);
    }
    if context == "default" {
        return true;
    }
    let mut dir = PathBuf::from(env_val("DOCKER_CONFIG"));
    if dir.as_os_str().is_empty() {
        let home = env_val("HOME");
        if home.is_empty() {
            return false;
        }
        dir = PathBuf::from(home).join(".docker");
    }
    let file = match File::options()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(dir.join("config.json"))
    {
        Ok(f) => f,
        Err(e) => return e.kind() == io::ErrorKind::NotFound,
    };
    if !file
        .metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() <= 1 << 20)
    {
        return false;
    }
    serde_json::from_reader::<_, Value>(file.take(1 << 20)).is_ok_and(|v| {
        v.is_object()
            && (v.get("currentContext").is_none()
                || matches!(v["currentContext"].as_str(), Some("" | "default")))
    })
}
fn conflict(packages: &str) -> Option<String> {
    for l in packages.lines() {
        let (pkg, status) = l.split_once(' ').unwrap_or((l, ""));
        if matches!(status, "config-files" | "not-installed") {
            continue;
        }
        if matches!(
            pkg,
            "docker.io"
                | "docker-ce"
                | "docker-ce-cli"
                | "docker-compose"
                | "docker-compose-v2"
                | "docker-doc"
                | "docker-buildx"
                | "podman-docker"
                | "containerd"
                | "containerd.io"
                | "runc"
        ) {
            return Some(format!(
                "检测到已有软件包 {pkg}。请先核对现有容器环境，StarSSH 不会自动替换或移除它。"
            ));
        }
    }
    None
}
fn check_install(p: &Platform, compose: bool) -> Result<()> {
    ensure!(root(), "安装需要 root 权限，请使用有权限的账号重新连接。");
    ensure!(
        p.supported(),
        "目前支持在 Debian 和 Ubuntu 的 amd64、arm64 服务器上通过官方 APT 源安装。"
    );
    let quick = |cmd: &str, args: &[&str]| {
        probe(
            cmd,
            args,
            Instant::now() + Duration::from_secs(6),
            "检查 Docker 环境超时",
        )
    };
    let (ok, state) = quick("systemctl", &["show", "--property=SystemState", "--value"])?;
    ensure!(
        ok && !matches!(state.as_str(), "" | "offline"),
        "安装需要运行中的 systemd。"
    );
    let (ok, arch) = quick("dpkg", &["--print-architecture"])?;
    ensure!(ok && arch == p.arch, "无法确认服务器的 APT 架构。");
    ensure!(exists("apt-get"), "未找到 apt-get。");
    ensure!(
        fs::metadata("/etc/ssl/certs/ca-certificates.crt").is_ok(),
        "请先安装 ca-certificates，以便安全访问 Docker 官方源。"
    );
    if compose {
        let (ok, status) = quick("dpkg-query", &["-W", "-f=${db:Status-Status}", "docker-ce"])?;
        ensure!(
            ok && status == "installed",
            "请使用现有 Docker 的安装来源补装 Compose 插件。"
        );
    } else {
        ensure!(
            !exists("dockerd"),
            "检测到已有 dockerd，请先检查 Docker 命令和 PATH。"
        );
        let (ok, packages) = quick(
            "dpkg-query",
            &["-W", "-f=${Package} ${db:Status-Status}\\n"],
        )?;
        ensure!(ok, "无法检查系统已安装的软件包。");
        if let Some(message) = conflict(&packages) {
            bail!(message)
        }
    }
    Ok(())
}
pub(crate) fn inspect_engine() -> Result<(Value, bool)> {
    inspect_by(Instant::now() + Duration::from_secs(24))
}
fn inspect_by(end: Instant) -> Result<(Value, bool)> {
    let p = Platform::current();
    let mut s =
        json!({"state":"missing","platform":p.name,"arch":p.arch,"version":"","compose":""});
    if !exists("docker") {
        if !default_context() {
            s["blocked"] = json!(
                "当前 Docker 上下文未指向本机默认服务，请先检查 DOCKER_HOST 和 DOCKER_CONTEXT。"
            )
        } else if let Err(e) = check_install(&p, false) {
            s["blocked"] = json!(e.to_string())
        } else {
            s["action"] = json!("install")
        }
        return Ok((s, false));
    }
    let (ok, endpoint) = probe(
        "docker",
        &[
            "context",
            "inspect",
            "--format",
            "{{.Endpoints.docker.Host}}",
        ],
        end,
        "检查 Docker 上下文超时，请重试",
    )?;
    let host = env_val("DOCKER_HOST");
    let local = if !host.is_empty() && env_val("DOCKER_CONTEXT").is_empty() {
        local_socket(&host)
    } else {
        ok && local_socket(&endpoint)
    };
    if local {
        let (ok, unit) = probe(
            "systemctl",
            &[
                "show",
                "docker.service",
                "-p",
                "LoadState",
                "-p",
                "ActiveState",
            ],
            end,
            "检查 Docker 服务状态超时，请重试",
        )?;
        ensure!(
            ok || fs::metadata("/run/systemd/system").is_err(),
            "无法读取 docker.service 状态，请检查 systemd 后重试"
        );
        // Probing the socket itself might start an inactive service.
        if ok
            && unit.contains("LoadState=loaded")
            && (unit.contains("ActiveState=inactive") || unit.contains("ActiveState=failed"))
        {
            s["state"] = json!("stopped");
            if root() {
                s["action"] = json!("start")
            } else {
                s["blocked"] = json!("请联系管理员启动 Docker 服务。")
            }
            return Ok((s, true));
        }
    }
    let (ok, version) = probe(
        "docker",
        &["version", "--format", "{{.Server.Version}}"],
        end,
        "检测 Docker 引擎超时，请重试",
    )?;
    if !ok || version.is_empty() {
        if version.to_lowercase().contains("permission denied") {
            s["state"] = json!("permission");
            s["blocked"] = json!(
                "当前 SSH 账号无法访问 Docker。请使用已有 Docker 权限的账号连接，或联系管理员授权后重新登录。"
            );
        } else {
            s["state"] = json!("unreachable");
            s["blocked"] = json!(
                "已检测到 Docker 命令，但无法连接到引擎。请检查当前 Docker 上下文和服务状态。"
            );
        }
        return Ok((s, local));
    }
    s["state"] = json!("running");
    s["version"] = json!(version.trim_start_matches('v'));
    let (ok, version) = probe(
        "docker",
        &["compose", "version", "--short"],
        end,
        "检测 Compose 插件超时，请重试",
    )?;
    if ok && !version.is_empty() {
        s["compose"] = json!(version.trim_start_matches('v'))
    } else if !local {
        s["blocked"] = json!("请为当前 Docker 客户端安装 Compose 插件。")
    } else if let Err(e) = check_install(&p, true) {
        s["blocked"] = json!(e.to_string())
    } else {
        s["action"] = json!("compose")
    }
    Ok((s, local))
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Request {
    pub action: String,
    pub version: String,
    pub data_root: String,
    pub mirrors: Option<Vec<String>>,
    pub boot: bool,
}
impl Request {
    pub fn read(r: impl Read) -> Result<Self> {
        let mut bytes = vec![];
        r.take(8193).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 8192, "无效的 Docker 安装请求");
        let req: Self = serde_json::from_slice(&bytes)
            .map_err(|_| anyhow::anyhow!("无效的 Docker 安装请求"))?;
        if req.action == "install" {
            req.validate()?
        } else {
            ensure!(
                matches!(req.action.as_str(), "compose" | "start")
                    && req.version.is_empty()
                    && req.data_root.is_empty()
                    && req.mirrors.as_deref().unwrap_or_default().is_empty()
                    && !req.boot,
                "无效的 Docker 操作"
            );
        }
        Ok(req)
    }
    fn validate(&self) -> Result<()> {
        ensure!(
            self.version.is_empty()
                || regex::Regex::new(r"^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$")?
                    .is_match(&self.version),
            "无效的 Docker 版本"
        );
        let path = &self.data_root;
        if let Some(abs) = path.strip_prefix('/') {
            ensure!(
                path.len() <= 512
                    && !path.contains(['\0', '\r', '\n'])
                    && abs.split('/').all(|part| !matches!(part, "" | "." | "..")),
                "数据目录必须是规范的绝对路径"
            );
        } else {
            ensure!(path.is_empty(), "数据目录必须是规范的绝对路径")
        }
        let mirrors = self.mirrors.as_deref().unwrap_or_default();
        ensure!(mirrors.len() <= 8, "最多可配置 8 个镜像加速地址");
        for s in mirrors {
            let valid = s.len() <= 512
                && !s.contains(['?', '#', '@', '\\'])
                && !s.chars().any(char::is_whitespace)
                && s.strip_prefix("https://")
                    .is_some_and(|a| !a.strip_suffix('/').unwrap_or(a).contains('/'))
                && url::Url::parse(s).is_ok_and(|u| u.host().is_some() && u.path() == "/");
            ensure!(valid, "镜像加速地址应为 HTTPS 站点，不含账号、路径或参数");
        }
        Ok(())
    }
}
pub(super) fn progress(percent: u8, label: &str) {
    eprintln!(
        "starssh-progress:{}",
        json!({"percent":percent,"label":label})
    );
}
pub(super) fn apply() -> Result<Value> {
    let req = Request::read(io::stdin().lock())?;
    ensure!(root(), "需要 root 权限");
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open("/run/star-ssh-docker.lock")?;
    lock.try_lock()
        .map_err(|_| anyhow::anyhow!("已有 Docker 操作正在执行，请稍后重试"))?;
    progress(5, "检查 Docker 环境");
    let s = inspect_engine()?.0;
    if s["action"] != req.action {
        bail!(
            "{}",
            s["blocked"]
                .as_str()
                .unwrap_or("Docker 状态已改变，请重新检测")
        )
    }
    let end = Instant::now() + Duration::from_secs(720);
    if req.action != "start" {
        apt::install(&req, end)?;
    }
    if req.action == "install" {
        progress(82, "设置 Docker 开机启动策略");
        apt::system(
            "systemctl",
            &[
                if req.boot { "enable" } else { "disable" },
                "docker.service",
                "docker.socket",
            ],
            end,
        )?;
    }
    if req.action != "compose" {
        progress(90, "启动 Docker 服务");
        apt::system("systemctl", &["start", "docker.service"], end)?;
    }
    progress(96, "验证 Docker Engine 和 Compose");
    let verify = Instant::now() + Duration::from_secs(90);
    let (s, local) = inspect_by(verify)?;
    ensure!(
        local && s["state"] == "running",
        "Docker 尚未就绪，请检查 docker.service 日志后重新检测"
    );
    ensure!(
        req.version.is_empty() || s["version"] == req.version,
        "实际运行的 Docker 版本与所选版本不同，请检查服务和安装来源"
    );
    if req.action != "start" {
        ensure!(
            !string(&s["compose"]).is_empty(),
            "Docker 已运行，但 Compose 插件不可用，请检查插件安装情况"
        );
    }
    if req.action == "install" {
        ensure!(
            probe(
                "docker",
                &["buildx", "version"],
                verify,
                "检测 Buildx 插件超时"
            )?
            .0,
            "Docker 已运行，但 Buildx 插件不可用"
        );
    }
    progress(100, "验证完成");
    Ok(s)
}
