use super::*;
use std::os::{
    fd::{AsRawFd, RawFd},
    unix::process::CommandExt,
};
use std::process::ExitStatus;

/// Retain only the last bytes of diagnostic output and drain both streams
/// concurrently. Docker progress and user logs are unbounded. Dumps use a
/// dedicated file descriptor without copying the database into memory.
pub(super) struct Output {
    pub status: ExitStatus,
    pub out: String,
    pub truncated: bool,
    pub err: String,
}
struct Pipe {
    fd: RawFd,
    bytes: Vec<u8>,
    truncated: bool,
    limit: usize,
}
impl Pipe {
    fn new(fd: RawFd, limit: usize) -> io::Result<Self> {
        // SAFETY: capture retains both child pipe handles until draining ends.
        if fd >= 0 && unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            fd,
            bytes: Vec::new(),
            truncated: false,
            limit,
        })
    }
    fn drain(&mut self) -> io::Result<()> {
        if self.fd < 0 {
            return Ok(());
        }
        let mut buf = [0u8; 8192];
        for _ in 0..32 {
            // SAFETY: buf is writable for its entire length and fd is live.
            let n = unsafe { libc::read(self.fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n == 0 {
                self.fd = -1;
                break;
            }
            if n < 0 {
                let e = io::Error::last_os_error();
                match e.kind() {
                    io::ErrorKind::WouldBlock => break,
                    io::ErrorKind::Interrupted => continue,
                    _ => return Err(e),
                }
            }
            self.bytes.extend_from_slice(&buf[..n as usize]);
            let skip = self.bytes.len().saturating_sub(self.limit);
            self.truncated |= skip > 0;
            self.bytes.drain(..skip);
        }
        Ok(())
    }
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).trim().to_owned()
    }
}
pub(super) fn capture(
    cmd: &mut Command,
    until: Instant,
    limit: usize,
    file: Option<File>,
) -> Result<Output> {
    ensure!(until > Instant::now(), "操作超时");
    let mut child = cmd
        .process_group(0)
        .stderr(Stdio::piped())
        .stdout(file.map(Stdio::from).unwrap_or_else(Stdio::piped))
        .spawn()?;
    let mut reaped = false;
    let result = (|| {
        let mut out = Pipe::new(child.stdout.as_ref().map_or(-1, AsRawFd::as_raw_fd), limit)?;
        let mut err = Pipe::new(child.stderr.as_ref().unwrap().as_raw_fd(), 4096)?;
        loop {
            out.drain()?;
            err.drain()?;
            if let Some(status) = child.try_wait()? {
                reaped = true;
                out.drain()?;
                err.drain()?;
                return Ok(Output {
                    status,
                    out: out.text(),
                    truncated: out.truncated,
                    err: err.text(),
                });
            }
            ensure!(Instant::now() < until, "操作超时");
            let mut fds = [out.fd, err.fd].map(|fd| libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
            let wait = if out.fd < 0 && err.fd < 0 { 1 } else { 100 };
            let wait = until
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(wait) as i32;
            // SAFETY: poll may write revents on these two live pollfd values.
            if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, wait) } < 0 {
                let e = io::Error::last_os_error();
                if e.kind() != io::ErrorKind::Interrupted {
                    return Err(e.into());
                }
            }
        }
    })();
    if result.is_err() && !reaped {
        // SAFETY: the unreaped child leads its own group, keeping its PID
        // unavailable for reuse until wait completes below.
        unsafe {
            libc::kill(-(child.id() as i32), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

pub(super) fn docker(dir: Option<&Path>, args: &[&str]) -> Command {
    let mut cmd = Command::new("docker");
    for (k, _) in std::env::vars_os() {
        if k.as_encoded_bytes().starts_with(b"COMPOSE_") {
            cmd.env_remove(k);
        }
    }
    if let Some(dir) = dir {
        cmd.current_dir(dir);
    }
    cmd.env("COMPOSE_DISABLE_ENV_FILE", "1")
        .env("DOCKER_CLI_HINTS", "false")
        .env("DOCKER_CONTEXT", "default")
        .stdin(Stdio::null())
        .args(args);
    cmd
}
