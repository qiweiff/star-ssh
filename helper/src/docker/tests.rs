use super::{engine::Request, *};
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    process::Command,
    time::{Duration, Instant},
};

#[test]
fn parser_boundaries() -> Result<()> {
    let rows = services(
        "warning [note]\n[+] RUNNING 3/3\n[{\"Name\":\"web\",\"Service\":\"w\",\"Publishers\":[{\"PublishedPort\":\"8080\",\"TargetPort\":80,\"Protocol\":\"tcp\"}]}]\n{\"Name\":\"s2\"}\n{\"Name\":\"s3\"}",
        true,
    );
    assert_eq!(array(&rows).len(), 3);
    assert_eq!(rows[0]["ports"], json!(["8080:80/tcp"]));
    assert_eq!(services("time=now level=warning", false), json!([]));
    let c = container_rows(
        r#"{"Names":"web","CreatedAt":"2022-02-22 21:30:45 +0800 CST","Ports":"a->b,c","Labels":"com.docker.compose.service=app"}"#,
        r#"{"Name":"web","CPUPerc":"1.5%","MemUsage":"1M / 2M"}"#,
    );
    assert_eq!(c[0]["createdAt"], "2022-02-22T13:30:45Z");
    assert_eq!(c[0]["composeService"], "app");
    assert_eq!(c[0]["cpuPercent"], 1.5);
    assert_eq!(c[0]["memLimit"], "2M");
    let d = detail(
        "container",
        &json!({"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"::","HostPort":"8888"}]}}}),
    );
    assert_eq!(d["ports"][0]["host"], "[::]:8888");
    assert_eq!(d["env"], json!([]));
    assert_eq!(d["mounts"], json!([]));
    assert_eq!(d["networks"], json!([]));
    Ok(())
}
#[test]
fn compose_and_create_args() -> Result<()> {
    let args = |a: &str| a.split_whitespace().map(String::from).collect::<Vec<_>>();
    assert_eq!(
        compose_args(
            "compose-control",
            &args("/opt/a,/opt/b --project demo --action up --service api")
        )?,
        [
            "compose", "-p", "demo", "-f", "/opt/a", "-f", "/opt/b", "up", "-d", "api"
        ]
    );
    for input in [
        "--project demo --action down --service api",
        "--project demo --action prune",
        "--project demo --action up --service --build",
        "--action stop",
    ] {
        assert!(compose_args("compose-control", &args(input)).is_err())
    }
    let app = json!({"image":"test","command":["sleep","1"],"env":["NAME=hello world"],"volumes":["/a:/b"],"ports":["123:80"]});
    assert_eq!(
        create_args(&app, true)?,
        [
            "run",
            "-d",
            "-p",
            "123:80",
            "-e",
            "NAME=hello world",
            "-v",
            "/a:/b",
            "test",
            "sleep",
            "1"
        ]
    );
    assert!(create_args(&json!({"image":"--privileged"}), true).is_err());
    assert!(create_args(&json!({"name":"--help"}), false).is_err());
    Ok(())
}
#[test]
fn engine_requests() {
    for valid in [
        r#"{"action":"install","version":"29.10.1","boot":true,"mirrors":["https://mirror.example.org:8443"],"dataRoot":"/srv/data"}"#,
        r#"{"action":"start"}"#,
        r#"{"action":"compose","mirrors":null}"#,
    ] {
        assert!(Request::read(valid.as_bytes()).is_ok())
    }
    for invalid in [
        r#"{"action":"start"}{}"#,
        r#"{"action":"install","version":"1.2.3 --foo"}"#,
        r#"{"action":"start","boot":true}"#,
        r#"{"action":"install","dataRoot":"/data/../etc"}"#,
        r#"{"action":"install","dataRoot":"/"}"#,
        r#"{"action":"compose","command":"ls"}"#,
    ] {
        assert!(Request::read(invalid.as_bytes()).is_err())
    }
    for mirror in [
        "http://bad",
        "https://a@host",
        "https://host/a",
        "https://host?query",
        "https://host/path/..",
    ] {
        assert!(
            Request::read(
                json!({"action":"install","mirrors":[mirror]})
                    .to_string()
                    .as_bytes()
            )
            .is_err()
        )
    }
    assert!(
        Request::read(format!(r#"{{"action":"install"}}{}"#, " ".repeat(8192)).as_bytes()).is_err()
    );
}
#[test]
fn apt_origin_and_selection() -> Result<()> {
    let p = engine::Platform {
        distro: "debian".into(),
        codename: "trixie".into(),
        arch: "amd64",
        name: String::new(),
    };
    let mut index = String::new();
    let mut raw = String::new();
    for name in [
        "docker-ce",
        "docker-ce-cli",
        "containerd.io",
        "docker-compose-plugin",
        "docker-buildx-plugin",
    ] {
        for ver in ["29.10.2", "29.9.0", "29.9.0"] {
            index += &format!(
                "{name} | 5:{ver}-1~debian.13~trixie | https://download.docker.com/linux/debian trixie/stable amd64 Packages\n"
            );
            raw += &format!("Package: {name}\nVersion: 5:{ver}-1~debian.13~trixie\n\n");
        }
    }
    assert_eq!(apt::choices(&raw)?, json!(["29.10.2", "29.9.0"]));
    assert_eq!(apt::packages(&p, "", &index, false)?.len(), 5);
    assert_eq!(apt::packages(&p, "", &index, true)?.len(), 1);
    assert!(apt::packages(&p, "29.9.0", &index, false)?[2].contains("29.9.0"));
    for bad in [
        "docker-ce-cli | 5:29.9.0",
        "trixie/stable",
        "amd64",
        "https://download.docker.com/",
    ] {
        assert!(apt::packages(&p, "29.9.0", &index.replace(bad, "other"), false).is_err())
    }
    Ok(())
}
#[test]
fn preserve_existing_and_replaced_configs() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let file = temp.path().join("daemon.json");
    let link = temp.path().join("link");
    let mut files = apt::Created::default();
    files.create(&file, b"source".to_vec())?;
    symlink(&file, &link)?;
    for path in [&link, &file] {
        assert!(files.create(path, vec![]).is_err());
    }
    files.rollback()?;
    assert!(!file.exists());
    let mut files = apt::Created::default();
    files.create(&file, b"source".to_vec())?;
    fs::write(&file, "changed")?;
    assert!(files.rollback().is_err());
    assert_eq!(fs::read_to_string(&file)?, "changed");
    crate::atomic_write(&file, b"source", 0o600)?;
    assert!(files.rollback().is_err());
    Ok(())
}
#[test]
fn bound_inherited_pipes() {
    for command in ["sleep 3 & wait", "sleep 3 & exit 0"] {
        let start = Instant::now();
        let result = apt::system("sh", &["-c", command], start + Duration::from_millis(70));
        assert!(result.unwrap_err().to_string().contains("超时"));
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}

#[test]
fn install_diagnostics_bound_long_lines_and_redact_repository_credentials() {
    let result = apt::system(
        "sh",
        &[
            "-c",
            r#"printf '%070000d\nhttps://%05000dPRIVATE\n' 0 0; echo "error https://PRIVATE@example.test/" >&2; exit 2"#,
        ],
        Instant::now() + Duration::from_secs(5),
    );
    let message = result.unwrap_err().to_string();
    assert!(message.contains("error [软件源]"));
    assert!(!message.contains("PRIVATE"));
    assert!(message.len() < 1000);
}

// Run command dispatch against private executable fixtures in a subprocess.
// No process-global PATH mutations, socket access or host package changes.
#[test]
fn cli_matrix() -> Result<()> {
    if std::env::var_os("STARSSH_DOCKER_CLI_TEST").is_none() {
        let temp = tempfile::tempdir()?;
        let script = r#"#!/bin/sh
case "$1" in
context) echo unix:///var/run/docker.sock;;
version) case "$DOCKER_TEST_MODE" in stopped) exit 99;; deny) echo "permission denied" >&2;exit 1;; *) echo 29.10.1;; esac;;
ps) case "$*" in *State*) printf 'running\nexited\n';; *) echo '{"ID":"abc","Names":"app"}';; esac;;
images) echo '{"ID":"image1"}';;
compose) case "$2" in version) echo v5.8.1;; *) echo '[{"Name":"app","Status":"running(1)"}]';; esac;;
network|volume) if test "$2" = inspect;then echo '[{"Name":"web"}]';else echo '{"Name":"item"}';fi;;
inspect) echo '[{"Name":"app"}]';;
system) echo '{"Type":"Images","TotalCount":"3"}';;
*) echo ok;;
esac"#;
        for (name, contents) in [
            ("docker", script),
            (
                "systemctl",
                "#!/bin/sh\necho LoadState=loaded; if test \"$DOCKER_TEST_MODE\" = stopped; then echo ActiveState=inactive; else echo ActiveState=active; fi",
            ),
        ] {
            let file = temp.path().join(name);
            fs::write(&file, contents)?;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755))?;
        }
        for mode in ["stopped", "deny", "normal"] {
            let status = Command::new(std::env::current_exe()?)
                .args(["--exact", "docker::tests::cli_matrix"])
                .env_clear()
                .env("PATH", temp.path())
                .env("STARSSH_DOCKER_CLI_TEST", "yes")
                .env("DOCKER_TEST_MODE", mode)
                .env("DOCKER_CONFIG", temp.path())
                .status()?;
            assert!(status.success());
        }
        return Ok(());
    }
    let dir = std::env::var("DOCKER_CONFIG")?;
    assert_eq!(std::env::var("PATH")?, dir);
    assert!(
        fs::read_to_string(std::path::Path::new(&dir).join("docker"))?.contains("DOCKER_TEST_MODE")
    );
    let status = inspect_engine()?.0;
    match std::env::var("DOCKER_TEST_MODE")?.as_str() {
        "stopped" => {
            assert_eq!(status["state"], "stopped");
            return Ok(());
        }
        "deny" => {
            assert_eq!(status["state"], "permission");
            return Ok(());
        }
        _ => assert_eq!(status["compose"], "5.8.1"),
    }
    assert!(default_context());
    let cfg = std::path::PathBuf::from(std::env::var("DOCKER_CONFIG")?).join("config.json");
    let path = std::ffi::CString::new(cfg.as_os_str().as_encoded_bytes())?;
    // SAFETY: path is a valid, NUL-terminated path inside the private fixture.
    assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
    assert!(!default_context());
    fs::remove_file(&cfg)?;
    fs::File::create(&cfg)?.set_len((1 << 20) + 1)?;
    assert!(!default_context());
    fs::write(cfg, r#"{"currentContext":"other"}"#)?;
    assert!(!default_context());
    let call = |s: &str| run(&s.split_whitespace().map(String::from).collect::<Vec<_>>());
    assert_eq!(
        call("dashboard")?,
        json!({"containerTotal":2,"containerRunning":1,"imageCount":1,"networkCount":1,"volumeCount":1,"composeCount":1})
    );
    assert_eq!(call("system-df")?["images"]["total"], 3);
    for cmd in [
        "container-list",
        "container-list --no-stats",
        "container-inspect app",
        "container-logs app",
        "container-control app --action restart",
        "container-delete app --force",
        r#"container-run {"image":"xxx"}"#,
        "image-list",
        "image-delete app",
        "image-prune",
        "compose-list",
        "compose-ps /tmp/file",
        "compose-ps --project test",
        "compose-control --project demo --action restart",
        "compose-logs --project demo",
        "prune --kind images",
        "network-list",
        "network-inspect web",
        r#"network-create {"name":"xxx"}"#,
        "network-delete web",
        "network-connect web --container app",
        "network-disconnect web --container app",
        "volume-list",
        "volume-inspect data",
        "volume-create data --driver local",
        "volume-delete data",
    ] {
        call(cmd)?;
    }
    for bad in [
        "unknown",
        "prune --kind all",
        "network-connect web",
        "container-control x --action run",
        "volume-delete --force",
        "compose-control --action up",
    ] {
        assert!(call(bad).is_err())
    }
    Ok(())
}
