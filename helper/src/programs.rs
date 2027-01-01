use crate::{
    common::*,
    service::{self, Service},
};
use anyhow::{Context, Result, bail, ensure};
use chrono::{Local, SecondsFormat};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    os::fd::AsRawFd,
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
const LOG_DIR: &str = "/var/log/star-ssh-programs";
const MAX_SIZE: u64 = 128 * 1024;
const LOG_SIZE: u64 = 2 << 20;
const TAIL: u64 = 64 << 10;

#[derive(Debug, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct Definition {
    name: String,
    command: String,
    working_directory: String,
    note: String,
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
            }
        })
}
fn unit(id: &str) -> Service {
    Service {
        name: format!("star-ssh-program-{id}"),
        description: format!("StarSSH managed program {id}"),
        start: format!("programs run {id}"),
        run_to_completion: true,
        enable_on_start: true,
        ..Default::default()
    }
}
fn decode(input: impl Read) -> Result<Definition> {
    let mut data = Vec::new();
    input.take(MAX_SIZE + 1).read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= MAX_SIZE, "程序配置过大");
    let mut p: Definition = serde_json::from_slice(&data)?;
    p.name = p.name.trim().to_string();
    p.working_directory = p.working_directory.trim().to_string();
    ensure!(
        (1..=128).contains(&p.name.chars().count()),
        "程序名称需要 1 至 128 个字符"
    );
    ensure!(
        !p.command.trim().is_empty() && p.command.len() <= 32768 && !p.command.contains('\0'),
        "请输入有效的启动命令（最多 32 KiB）"
    );
    ensure!(
        p.working_directory.is_empty()
            || (Path::new(&p.working_directory).is_absolute()
                && !p.working_directory.contains('\0')),
        "工作目录需要使用绝对路径"
    );
    ensure!(p.note.chars().count() <= 2048, "备注最多 2048 个字符");
    Ok(p)
}
fn regular(file: File) -> Result<File> {
    let m = file.metadata()?;
    ensure!(
        m.is_file() && trusted(&m) && m.mode() & 0o022 == 0,
        "程序配置权限不安全"
    );
    Ok(file)
}
fn open(path: &Path) -> Result<File> {
    regular(
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?,
    )
}
fn read(dir: &Path, id: &str) -> Result<Definition> {
    decode(open(&dir.join(format!("{id}.json")))?)
}
fn save(dir: &Path, id: &str, input: impl Read, create: bool) -> Result<()> {
    let p = decode(input)?;
    match read(dir, id) {
        Ok(prev) if prev == p => return Ok(()),
        Ok(_) if create => bail!("程序 ID 已存在，请重新创建"),
        Err(e) if !create || !missing(&e) => return Err(e),
        _ => (),
    }
    atomic_write(
        dir.join(format!("{id}.json")),
        &serde_json::to_vec(&p)?,
        0o600,
    )
}
fn directory(create: bool) -> Result<PathBuf> {
    managed_data_directory(remote_data_dir(), layout("programs"), create)
}
fn list(dir: &Path) -> Result<Vec<Value>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir)? {
        let name = entry?.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|s| s.strip_suffix(".json"))
            .filter(|s| valid_id(s))
        else {
            continue;
        };
        let p = match read(dir, id) {
            Err(e) if missing(&e) => continue,
            r => r?,
        };
        let mut row = serde_json::to_value(p)?;
        row["id"] = id.into();
        row["state"] = "unknown".into();
        if !service::kind().is_empty() {
            match unit(id).state() {
                Ok(s) => row["state"] = s.into(),
                Err(e) => row["stateError"] = e.to_string().into(),
            }
        }
        entries.push(row);
    }
    entries.sort_by(|a, b| {
        (a["name"].as_str(), a["id"].as_str()).cmp(&(b["name"].as_str(), b["id"].as_str()))
    });
    Ok(entries)
}
pub fn run(args: &[String]) -> Result<Value> {
    let is_root = unsafe { libc::geteuid() } == 0;
    if args == ["list"] {
        let entries = if is_root {
            match directory(false) {
                Err(e) if missing(&e) => vec![],
                d => list(&d?)?,
            }
        } else {
            vec![]
        };
        return Ok(json!({"manager":service::kind(),"canManage":is_root,"programs":entries}));
    }
    ensure!(args.len() == 2 && valid_id(&args[1]), "需要有效的程序 ID");
    ensure!(is_root, "管理系统程序需要 root 权限");
    let (action, id) = (args[0].as_str(), args[1].as_str());
    let service = unit(id);
    if action == "run" {
        ensure!(
            !service::kind().is_empty() && service.invoked_by_init(),
            "请通过服务管理器启动程序"
        );
        managed(&service, id)?;
        return Ok(Value::Null);
    }
    let dir = directory(action == "create")?;
    let logs = Path::new(LOG_DIR);
    if action == "logs" {
        read(&dir, id)?;
        return Ok(json!({"text":tail(logs,id)?}));
    }
    ensure!(
        !service::kind().is_empty(),
        "当前环境没有运行可用的 systemd 或 OpenRC 服务管理器"
    );
    let _guard = lock_config_file(dir.join(".lock"))?;
    if matches!(action, "create" | "update") {
        save(&dir, id, io::stdin().lock(), action == "create")?;
        return Ok(json!({"id":id}));
    }
    let p = match read(&dir, id) {
        Err(e) if action == "delete" && missing(&e) => return Ok(json!({"ok":true})),
        r => r?,
    };
    match action {
        "start" | "restart" => {
            if !p.working_directory.is_empty() {
                ensure!(
                    fs::metadata(&p.working_directory)
                        .context("无法访问工作目录")?
                        .is_dir(),
                    "工作目录必须是目录"
                )
            }
            if action == "start" {
                service.start()?
            } else {
                service.restart()?
            }
        }
        "stop" => service.stop()?,
        "delete" => {
            service.remove()?;
            if has_logs(logs)? {
                for suffix in ["log", "log.1"] {
                    if let Err(e) = fs::remove_file(logs.join(format!("{id}.{suffix}")))
                        && e.kind() != io::ErrorKind::NotFound
                    {
                        return Err(e.into());
                    }
                }
            }
            fs::remove_file(dir.join(format!("{id}.json")))?;
        }
        _ => bail!("未知程序操作 {action:?}"),
    }
    Ok(json!({"ok":true}))
}

fn has_logs(dir: &Path) -> Result<bool> {
    match private_program_directory(dir, false) {
        Ok(()) => Ok(true),
        Err(e) if missing(&e) => Ok(false),
        Err(e) => Err(e),
    }
}
struct Log {
    path: PathBuf,
    file: File,
    size: u64,
}
impl Log {
    fn new(dir: &Path, id: &str) -> Result<Self> {
        private_program_directory(dir, true)?;
        let path = dir.join(format!("{id}.log"));
        Self::open(path)
    }
    fn open(path: PathBuf) -> Result<Self> {
        let file = regular(
            OpenOptions::new()
                .create(true)
                .append(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&path)?,
        )?;
        let size = file.metadata()?.len();
        Ok(Self { path, file, size })
    }
    fn append(&mut self, mut bytes: &[u8]) -> Result<()> {
        while !bytes.is_empty() {
            if self.size >= LOG_SIZE {
                fs::rename(&self.path, self.path.with_extension("log.1"))?;
                *self = Self::open(self.path.clone())?;
            }
            let n = bytes.len().min((LOG_SIZE - self.size) as usize);
            self.file.write_all(&bytes[..n])?;
            self.size += n as u64;
            bytes = &bytes[n..];
        }
        Ok(())
    }
    fn event(&mut self, msg: &str) -> Result<()> {
        self.append(
            format!(
                "\n[{}] {msg}\n",
                Local::now().to_rfc3339_opts(SecondsFormat::Secs, true)
            )
            .as_bytes(),
        )
    }
}
fn tail(dir: &Path, id: &str) -> Result<String> {
    if !has_logs(dir)? {
        return Ok(String::new());
    }
    let mut out = Vec::new();
    for suffix in ["log", "log.1"] {
        let mut f = match open(&dir.join(format!("{id}.{suffix}"))) {
            Err(e) if missing(&e) => continue,
            r => r?,
        };
        let limit = TAIL - out.len() as u64;
        if limit == 0 {
            break;
        }
        f.seek(SeekFrom::Start(f.metadata()?.len().saturating_sub(limit)))?;
        let mut data = Vec::new();
        f.take(limit).read_to_end(&mut data)?;
        data.append(&mut out);
        out = data;
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}
fn managed(service: &Service, id: &str) -> Result<()> {
    let stop = Arc::new(AtomicBool::new(false));
    for sig in [libc::SIGTERM, libc::SIGINT] {
        signal_hook::flag::register(sig, stop.clone())?;
    }
    let mut interrupted = false;
    let result = (|| -> Result<()> {
        let mut log = Log::new(Path::new(LOG_DIR), id)?;
        let run = (|| -> Result<()> {
            let p = read(&directory(false)?, id)?;
            if !service.enabled() {
                service.change_boot(true)?
            }
            log.event(&format!("启动 {}", p.name))?;
            interrupted = execute(p, &mut log, &stop)?;
            log.event(if interrupted {
                "程序已停止"
            } else {
                "程序已退出，退出码 0"
            })
        })();
        if let Err(e) = &run {
            let _ = log.event(&format!("运行失败：{e:#}"));
        }
        run
    })();
    if (!interrupted || !service::shutting_down())
        && let Err(e) = service.set_boot(false)
    {
        if let Err(r) = result {
            bail!("{r:#}\n{e:#}")
        }
        return Err(e);
    }
    result
}

// Keep the group leader waitable until the final group signal has been sent.
// Reaping it early would allow Linux to reuse a now-empty process group ID.
fn exited_unreaped(pid: u32) -> io::Result<bool> {
    // SAFETY: waitid writes a siginfo_t, and WNOHANG leaves si_pid zero if
    // there is no exit to report. WNOWAIT reserves the child's PID until wait.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        if libc::waitid(
            libc::P_PID,
            pid,
            &mut info,
            libc::WNOWAIT | libc::WNOHANG | libc::WEXITED,
        ) < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(info.si_pid() != 0)
    }
}

fn execute(p: Definition, log: &mut Log, stop: &AtomicBool) -> Result<bool> {
    if stop.load(Ordering::Relaxed) {
        return Ok(true);
    }
    let (mut reader, writer) = io::pipe()?;
    let fd = reader.as_raw_fd();
    // The reader alone is nonblocking. A writer must never lose log data to EAGAIN.
    if unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error().into());
    }
    let mut child = Command::new("/bin/sh")
        .args(["-c", &p.command])
        .current_dir(if p.working_directory.is_empty() {
            "/"
        } else {
            &p.working_directory
        })
        .stdin(Stdio::null())
        .stdout(writer.try_clone()?)
        .stderr(writer)
        .process_group(0)
        .spawn()?;
    let group = -(child.id() as i32);
    let mut stopping = None;
    let mut exited = None;
    let mut buf = [0; 16384];
    let result = (|| -> Result<bool> {
        loop {
            if stop.load(Ordering::Relaxed) && stopping.is_none() && exited.is_none() {
                stopping = Some(Instant::now());
                unsafe {
                    libc::kill(group, libc::SIGTERM);
                }
            }
            if stopping.is_some_and(|t| t.elapsed() >= Duration::from_secs(3)) {
                return Ok(true);
            }
            if exited.is_none() && exited_unreaped(child.id())? {
                exited = Some(Instant::now());
            }
            let mut ready = false;
            match reader.read(&mut buf) {
                Ok(0) => (),
                Ok(n) => {
                    log.append(&buf[..n])?;
                    ready = true;
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(e) => return Err(e.into()),
            }
            if let Some(at) = exited
                && (!ready || at.elapsed() > Duration::from_secs(1))
            {
                return Ok(stopping.is_some());
            }
            if !ready {
                let mut pfd = libc::pollfd {
                    fd,
                    events: libc::POLLIN,
                    revents: 0,
                };
                unsafe {
                    libc::poll(&mut pfd, 1, 100);
                }
                if pfd.revents & libc::POLLHUP != 0 {
                    std::thread::sleep(Duration::from_millis(10))
                }
            }
        }
    })();
    unsafe {
        libc::kill(group, libc::SIGKILL);
    }
    let status = child.wait()?;
    let interrupted = result?;
    ensure!(interrupted || status.success(), "{status}");
    Ok(interrupted)
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "12345678-1234-4567-89ab-123456789abc";
    #[test]
    fn definitions_and_permissions() -> Result<()> {
        let d = tempfile::tempdir()?;
        let dir = managed_data_directory(d.path(), "programs", true)?;
        let data = r#"{"name":"  日报  ","command":"echo 'a'","workingDirectory":"/srv/app data"}"#;
        for _ in 0..2 {
            save(&dir, ID, data.as_bytes(), true)?
        }
        assert_eq!(read(&dir, ID)?.name, "日报");
        let next = data.replace("日报", "中文");
        assert!(save(&dir, ID, next.as_bytes(), true).is_err());
        save(&dir, ID, next.as_bytes(), false)?;
        assert_eq!(list(&dir)?[0]["name"], "中文");
        for text in [unit(ID).systemd_unit(), unit(ID).openrc_script()] {
            assert!(text.contains(&format!("programs run {ID}")));
            assert!(
                !text.contains("echo")
                    && !text.contains("Restart=on-failure")
                    && !text.contains("supervise-daemon")
            );
        }
        for bad in ["..", "../../etc", "12345678-1234-4567-89ab-123456789abZ"] {
            assert!(!valid_id(bad))
        }
        for bad in [
            data.replace("/srv", "srv"),
            data.replace("日报", &"a".repeat(129)),
            data.replace("echo", "\\u0000"),
            "x".repeat(MAX_SIZE as usize + 1),
        ] {
            assert!(decode(bad.as_bytes()).is_err())
        }
        let file = dir.join(format!("{ID}.json"));
        fs::remove_file(&file)?;
        std::os::unix::fs::symlink("/dev/null", file)?;
        assert!(read(&dir, ID).is_err());
        Ok(())
    }
    #[test]
    fn rotate_and_tail() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut l = Log::new(dir.path(), ID)?;
        l.append(&vec![b'x'; 2 * LOG_SIZE as usize + 123])?;
        l.append(b"last line\n")?;
        let txt = tail(dir.path(), ID)?;
        assert_eq!(txt.len(), TAIL as usize);
        assert!(txt.ends_with("last line\n"));
        assert_eq!(fs::read_dir(dir.path())?.count(), 2);
        Ok(())
    }
    #[test]
    fn natural_exit_and_stop() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut l = Log::new(dir.path(), ID)?;
        let cmd = |s: &str| Definition {
            command: s.into(),
            working_directory: dir.path().display().to_string(),
            ..Default::default()
        };
        let stop = Arc::new(AtomicBool::new(false));
        assert!(execute(cmd("pwd; echo second-stream >&2; exit 7"), &mut l, &stop).is_err());
        assert!(
            tail(dir.path(), ID)?.contains(&format!("{}\nsecond-stream\n", dir.path().display()))
        );
        let trigger = stop.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            trigger.store(true, Ordering::Relaxed);
        });
        assert!(execute(
            cmd("echo $$ > child.pid; exec sleep 15"),
            &mut l,
            &stop
        )?);
        t.join().unwrap();
        let pid = fs::read_to_string(dir.path().join("child.pid"))?;
        assert!(!Path::new("/proc").join(pid.trim()).exists());
        Ok(())
    }
}
