use super::*;
use crate::local_ipc::{read_json_frame, write_json_frame};
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::PathBuf,
    process::{Child, Command, Stdio},
};
use tokio::net::TcpListener;

// russh 0.61.1's server clears partial_success for password authentication.
// Use an independent server so these tests exercise the actual SSH wire flag.
struct AuthServer(Child);

impl Drop for AuthServer {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn server_binary() -> &'static PathBuf {
    static BINARY: OnceLock<PathBuf> = OnceLock::new();
    BINARY.get_or_init(|| {
        let directory =
            std::env::temp_dir().join(format!("star-ssh-auth-fixture-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let binary = directory.join(format!("auth-server{}", std::env::consts::EXE_SUFFIX));
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let status = Command::new("go")
            .current_dir(manifest.join("tests/fixtures"))
            .arg("build")
            .arg("-o")
            .arg(&binary)
            .arg(manifest.join("tests/fixtures/auth_server.go"))
            .status()
            .expect("Go is required to build the SSH authentication fixture");
        assert!(
            status.success(),
            "could not build SSH authentication fixture"
        );
        binary
    })
}

struct Case {
    auth_type: &'static str,
    saved_password: &'static str,
    password_first: bool,
    password_only: bool,
    expected_success: bool,
    expected_password_attempts: usize,
    expected_interactive_attempts: usize,
    expected_prompts: Vec<&'static str>,
    cancel: bool,
    otp_response: &'static str,
    totp_secret: Option<&'static str>,
}

async fn check_authentication(case: Case) {
    let data_dir = std::env::temp_dir().join(format!("star-ssh-auth-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&data_dir).unwrap();
    let mut command = Command::new(server_binary());
    command
        .args([
            format!("-password-first={}", case.password_first),
            format!("-password-only={}", case.password_only),
            format!("-totp={}", case.totp_secret.is_some()),
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut server = AuthServer(command.spawn().unwrap());
    let mut output = BufReader::new(server.0.stdout.take().unwrap());
    let mut startup = String::new();
    output.read_line(&mut startup).unwrap();
    let startup: serde_json::Value = serde_json::from_str(&startup).unwrap();
    let port = startup["port"].as_u64().unwrap() as u16;
    let fingerprint = startup["fingerprint"].as_str().unwrap();
    fs::write(
        data_dir.join("_known_hosts.json"),
        serde_json::to_vec(&serde_json::json!({format!("[127.0.0.1]:{port}"): fingerprint}))
            .unwrap(),
    )
    .unwrap();

    let bridge = TcpListener::bind("127.0.0.1:0").await.unwrap();
    fs::write(
        data_dir.join("_keyboard_interactive_bridge_v2.json"),
        serde_json::to_vec(&serde_json::json!({"port": bridge.local_addr().unwrap().port(), "token": "test-token"})).unwrap(),
    ).unwrap();
    let shown_prompts = Arc::new(Mutex::new(Vec::new()));
    let captured_prompts = shown_prompts.clone();
    let bridge_task = tokio::spawn(async move {
        loop {
            let (mut stream, _) = bridge.accept().await.unwrap();
            let request: serde_json::Value = read_json_frame(&mut stream).await.unwrap();
            assert_eq!(request["token"], "test-token");
            assert_eq!(request["request"]["attemptId"], "interactive-test");
            let prompts = request["request"]["prompts"].as_array().unwrap();
            let mut responses = Vec::new();
            for prompt in prompts {
                let prompt = prompt["prompt"].as_str().unwrap();
                captured_prompts.lock().unwrap().push(prompt.to_string());
                responses.push(if prompt == "Password:" {
                    "fixed-secret"
                } else {
                    case.otp_response
                });
            }
            let reply = if case.cancel {
                serde_json::json!({"error": "SSH authentication cancelled"})
            } else {
                serde_json::json!({"responses": responses})
            };
            write_json_frame(&mut stream, &reply).await.unwrap();
        }
    });
    let params = SshConnectionParams {
        id: None,
        host: "127.0.0.1".to_string(),
        port,
        username: "tester".to_string(),
        auth_type: case.auth_type.to_string(),
        password: case.saved_password.to_string(),
        private_key: String::new(),
        private_key_passphrase: None,
        totp_secret: case.totp_secret.map(str::to_owned),
        enable_x11_forwarding: false,
        x11_display: String::new(),
    };
    let result = timeout(
        Duration::from_secs(10),
        connect_authenticated(
            &params,
            KeyboardInteractiveContext {
                data_dir: data_dir.clone(),
                from_ai: false,
                command: None,
                attempt_id: Some("interactive-test".into()),
                bridge: None,
            },
            None,
            Arc::default(),
        ),
    )
    .await;
    // Stop background tasks even when the authentication assertion fails.
    bridge_task.abort();
    drop(server);
    let mut events = String::new();
    output.read_to_string(&mut events).unwrap();
    let methods: Vec<String> = events
        .lines()
        .map(|line| {
            let event: serde_json::Value = serde_json::from_str(line).unwrap();
            event["method"].as_str().unwrap().to_string()
        })
        .collect();
    fs::remove_dir_all(&data_dir).unwrap();
    let result = result.expect("authentication timed out");
    assert_eq!(
        result.is_ok(),
        case.expected_success,
        "error: {:?}",
        result.as_ref().err()
    );
    if case.cancel {
        assert_eq!(
            result.as_ref().err().unwrap(),
            "SSH authentication cancelled"
        );
    }
    assert_eq!(
        methods
            .iter()
            .filter(|method| *method == "password")
            .count(),
        case.expected_password_attempts
    );
    assert_eq!(
        methods
            .iter()
            .filter(|method| *method == "keyboard-interactive")
            .count(),
        case.expected_interactive_attempts
    );
    assert_eq!(*shown_prompts.lock().unwrap(), case.expected_prompts);
}

fn run(case: Case) {
    tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(check_authentication(case));
}

fn password_first_case() -> Case {
    Case {
        auth_type: "keyboardInteractive",
        saved_password: "fixed-secret",
        password_first: true,
        password_only: false,
        expected_success: true,
        expected_password_attempts: 1,
        expected_interactive_attempts: 2,
        expected_prompts: vec!["Verification code:"],
        cancel: false,
        otp_response: "123456",
        totp_secret: None,
    }
}

#[test]
fn keyboard_interactive_continues_after_password_partial_success() {
    run(password_first_case());
}

#[test]
fn configured_totp_completes_ssh_authentication_without_a_prompt() {
    for password_first in [false, true] {
        run(Case {
            password_first,
            // Same RFC 6238 test vector as the Go authentication fixture.
            totp_secret: Some(concat!(
                "otpauth://totp/tester?secret=",
                "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
            )),
            expected_password_attempts: usize::from(password_first),
            expected_interactive_attempts: 1 + usize::from(password_first),
            expected_prompts: vec![],
            ..password_first_case()
        });
    }
}

#[test]
fn keyboard_interactive_requests_missing_fixed_password_before_2fa() {
    run(Case {
        saved_password: "",
        expected_prompts: vec!["Password:", "Verification code:"],
        ..password_first_case()
    });
}

#[test]
fn password_auth_continues_with_2fa() {
    run(Case {
        auth_type: "password",
        expected_interactive_attempts: 1,
        ..password_first_case()
    });
}

#[test]
fn keyboard_interactive_keeps_password_and_otp_in_same_method() {
    run(Case {
        password_first: false,
        expected_password_attempts: 0,
        expected_interactive_attempts: 1,
        ..password_first_case()
    });
}

#[test]
fn keyboard_interactive_does_not_retry_a_rejected_challenge_as_password() {
    run(Case {
        password_first: false,
        saved_password: "wrong",
        expected_success: false,
        expected_password_attempts: 0,
        expected_interactive_attempts: 1,
        expected_prompts: vec![],
        ..password_first_case()
    });
}

#[test]
fn rejected_password_does_not_start_2fa() {
    run(Case {
        saved_password: "wrong",
        expected_success: false,
        expected_interactive_attempts: 1,
        expected_prompts: vec![],
        ..password_first_case()
    });
}

#[test]
fn keyboard_interactive_accepts_password_only_server() {
    run(Case {
        password_only: true,
        expected_interactive_attempts: 1,
        expected_prompts: vec![],
        ..password_first_case()
    });
}

#[test]
fn cancelling_2fa_stops_authentication() {
    run(Case {
        cancel: true,
        expected_success: false,
        // The final method is still waiting for a reply when it is cancelled,
        // so the server has only logged the initial method rejection.
        expected_interactive_attempts: 1,
        ..password_first_case()
    });
}

#[test]
fn rejected_2fa_does_not_retry_the_password() {
    run(Case {
        otp_response: "wrong-code",
        expected_success: false,
        ..password_first_case()
    });
}

#[test]
fn ordinary_password_authentication_still_succeeds() {
    run(Case {
        auth_type: "password",
        password_only: true,
        expected_interactive_attempts: 0,
        expected_prompts: vec![],
        ..password_first_case()
    });
}
