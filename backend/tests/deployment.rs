use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs,
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(dir: &Path, key: Option<&str>) -> Server {
    let mut command = Command::new(env!("CARGO_BIN_EXE_star-ssh-sync"));
    command
        .current_dir(dir)
        .env_remove("STAR_SSH_SYNC_DATA_DIR")
        .env_remove("STAR_SSH_SYNC_LOG_DIR")
        .env_remove("STAR_SSH_SYNC_MASTER_KEY")
        .env("STAR_SSH_SYNC_ADDR", "127.0.0.1:0")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(value) = key {
        command.env("STAR_SSH_SYNC_MASTER_KEY", value);
    }
    Server(command.spawn().unwrap())
}

fn wait(mut probe: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(10);
    while !probe() {
        assert!(
            Instant::now() < until,
            "server did not reach expected state"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn legacy_dotenv_and_external_key_never_fall_back_to_an_empty_store() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let log = root.join("my logs/star-ssh-sync.log");
    fs::write(
        root.join(".env"),
        "ROOT: my server\r\nSTAR_SSH_SYNC_DATA_DIR=old\r\n\
         export STAR_SSH_SYNC_DATA_DIR = $ROOT\r\n\
         STAR_SSH_SYNC_LOG_DIR='my logs'\r\nSTAR_SSH_SYNC_ADDR=invalid\r\n",
    )
    .unwrap();
    let key = STANDARD.encode([17; 32]);
    let wrapped = format!("{}\r\n{}", &key[..16], &key[16..]);
    {
        let mut server = start(root, Some(&wrapped));
        wait(|| {
            assert!(server.0.try_wait().unwrap().is_none());
            fs::read_to_string(&log)
                .is_ok_and(|s| s.contains("listening on 127.0.0.1:") && !s.contains(&key))
        });
    }
    assert!(root.join("my server/v2/sync.sqlite").is_file());
    let wrong = STANDARD.encode([18; 32]);
    for bad in [None, Some("invalid"), Some(wrong.as_str())] {
        let mut server = start(root, bad);
        wait(|| server.0.try_wait().unwrap().is_some());
        assert!(!server.0.wait().unwrap().success());
        assert!(!root.join("my server/v2_master_key").exists());
    }
    assert!(!root.join("old").exists());
    assert!(!root.join("data").exists());
}
