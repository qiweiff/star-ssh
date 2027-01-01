//! Bound the entire child process group and both pipes, including children
//! inheriting a pipe after the CLI exits.
use anyhow::{Result, bail, ensure};
use std::{
    env, fs,
    io::{self, Read},
    os::unix::{fs::PermissionsExt, process::CommandExt},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
pub(super) fn executable(name: &str) -> Option<std::path::PathBuf> {
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .map(|dir| dir.join(name))
        .find(|path| {
            fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}
pub(super) fn exists(name: &str) -> bool {
    executable(name).is_some()
}
fn capture(mut reader: impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .by_ref()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        io::copy(&mut reader, &mut io::sink())?;
        bail!("Docker 输出过大")
    }
    Ok(bytes)
}
pub(super) fn execute<T: Send + 'static>(
    cmd: &mut Command,
    deadline: Instant,
    stdout: impl FnOnce(std::process::ChildStdout) -> Result<T> + Send + 'static,
    timeout: &str,
) -> Result<(bool, T, String)> {
    ensure!(Instant::now() < deadline, "{timeout}");
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    // Reader threads cannot be joined on timeout: a detached grandchild
    // could still hold a descriptor. Use owned threads with a deadline.
    let (send, recv) = std::sync::mpsc::channel();
    let tx = send.clone();
    thread::spawn(move || {
        let _ = tx.send(Ok(stdout(out)));
    });
    thread::spawn(move || {
        let _ = send.send(Err(capture(err, 4 << 20)));
    });
    let mut output = None;
    let mut errors = None;
    for _ in 0..2 {
        match recv.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Ok(v)) => output = Some(v),
            Ok(Err(v)) => errors = Some(v),
            Err(_) => break,
        }
    }
    if let (Some(result), Some(diagnostics)) = (output, errors) {
        while Instant::now() < deadline {
            if let Some(status) = child.try_wait()? {
                let bytes: Vec<u8> = diagnostics?;
                return Ok((
                    status.success(),
                    result?,
                    String::from_utf8_lossy(&bytes).trim().to_string(),
                ));
            }
            thread::sleep(Duration::from_millis(1));
        }
    }
    // The group leader has not been waited on yet, so its pid cannot
    // already belong to an unrelated process.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.wait();
    bail!("{timeout}")
}
pub(super) fn probe(
    name: &str,
    args: &[&str],
    deadline: Instant,
    msg: &str,
) -> Result<(bool, String)> {
    let Some(program) = executable(name) else {
        return Ok((false, format!("{name} executable not found in PATH")));
    };
    let mut cmd = Command::new(program);
    cmd.args(args)
        .env("LC_ALL", "C")
        .env("DOCKER_CLI_HINTS", "false");
    let (ok, bytes, err) = match execute(&mut cmd, deadline, |r| capture(r, 32 << 20), msg) {
        Err(e) if e.downcast_ref::<io::Error>().is_some() => return Ok((false, e.to_string())),
        r => r?,
    };
    Ok((
        ok,
        if ok {
            String::from_utf8_lossy(&bytes).trim().to_string()
        } else {
            err
        },
    ))
}
pub(super) fn output(args: &[&str]) -> Result<String> {
    let program = executable("docker").ok_or_else(|| {
        anyhow::anyhow!("DOCKER_NOT_INSTALLED: docker executable not found in PATH")
    })?;
    let mut cmd = Command::new(program);
    cmd.args(args)
        .env("DOCKER_CLI_HINTS", "false")
        .env("COMPOSE_ANSI", "never")
        .env("NO_COLOR", "1");
    let deadline = Instant::now()
        + Duration::from_secs(if args.starts_with(&["system", "df"]) {
            120
        } else {
            900
        });
    let (ok, bytes, err) = execute(
        &mut cmd,
        deadline,
        |r| capture(r, 64 << 20),
        "docker command timed out",
    )?;
    let out = String::from_utf8_lossy(&bytes);
    if !ok {
        let message = format!("{}\n{}", out.trim(), err);
        let message = message.trim();
        let lower = message.to_lowercase();
        if lower.contains("permission denied") {
            bail!("DOCKER_PERMISSION_DENIED: {message}")
        }
        if lower.contains("cannot connect") || lower.contains("is the docker daemon running") {
            bail!("DOCKER_DAEMON_UNAVAILABLE: {message}")
        }
        // Arguments may contain credentials, in particular --env.
        bail!("docker {} failed: {message}", args[0])
    }
    Ok(out.into_owned())
}
