use crate::{
    helper_transfer::shell_escape_arg,
    keyboard_interactive::KeyboardInteractiveContext,
    models::ConnectionConfig,
    paths::ensure_data_dir,
    pure_ssh::{
        connect_authenticated, connect_cached, connect_key_only, disconnect,
        exec_command_streaming, ExecOutput, SshConnectionParams,
    },
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use public_key_scope::{PublicKeyChange, PublicKeyScope};
use ring::{digest, rand::SecureRandom};
use russh::{
    keys::{
        decode_secret_key,
        ssh_key::{private::Ed25519Keypair, Cipher, Kdf, LineEnding},
        HashAlg, PrivateKey, PublicKey,
    },
    ChannelMsg,
};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tauri::AppHandle;
use tokio::time::timeout;
use uuid::Uuid;

const COMMON: &str = include_str!("ssh_management/remote.sh");
const AUTHORIZED_KEYS: &str = include_str!("ssh_management/authorized_keys.sh");
const LOGIN_RULES: &str = include_str!("ssh_management/login_rules.sh");
const LOGIN_STATUS: &str = include_str!("ssh_management/login_status.sh");
const PUBLIC_KEY_POLICY: &str = include_str!("ssh_management/public_key_policy.sh");
const PASSWORD_POLICY: &str = include_str!("ssh_management/password_policy.sh");
const COMMAND_TIMEOUT: Duration = Duration::from_secs(20);
const VERIFY_TIMEOUT: Duration = Duration::from_secs(15);
const CURRENT_MATCH_CONFLICT: u32 = 43;

mod key_library;
#[cfg(windows)]
pub(crate) mod private_file_windows;
mod public_key_scope;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalKey {
    id: Uuid,
    name: String,
    fingerprint: String,
    encrypted: bool,
}

#[derive(Serialize, Deserialize)]
struct KeyRecord {
    info: LocalKey,
    private_key: String,
    public_key: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuthorizedKey {
    path: String,
    fingerprint: String,
    algorithm: String,
    comment: String,
    permission_issue: Option<KeyPermissionIssue>,
}

#[derive(Clone, Serialize)]
struct KeyPermissionIssue {
    path: String,
    repairable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuthorizedKeys {
    using_default_paths: bool,
    install_path: Option<String>,
    keys: Vec<AuthorizedKey>,
}

struct KeyFile {
    path: String,
    content: Vec<u8>,
    permission_issue: Option<KeyPermissionIssue>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoginPolicy {
    login_uid: Option<u32>,
    permit_root_login: Option<String>,
    authentication_methods: Option<String>,
    password: Option<bool>,
    keyboard_interactive: Option<bool>,
    public_key: Option<bool>,
    public_key_scope: Option<PublicKeyScope>,
    host_based: Option<bool>,
    gssapi: Option<bool>,
    use_pam: Option<bool>,
    permit_empty_passwords: Option<bool>,
    refuse_connection: bool,
    startup_override: bool,
    config_only: bool,
    editable: bool,
    managed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoginRule {
    directive: String,
    value: String,
    path: Option<String>,
    line: Option<u32>,
    conditional: bool,
    match_condition: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum PasswordPolicyResult {
    Applied,
    CurrentMatchConflict { details: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeySelection {
    id: Uuid,
    #[serde(default)]
    passphrase: String,
}

fn key_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(ensure_data_dir(app)?.join("ssh-login-keys"))
}

fn local_key(app: &AppHandle, id: Uuid) -> Result<KeyRecord, String> {
    key_library::read(&key_dir(app)?, id)
}

#[tauri::command]
pub(crate) async fn ssh_management_local_keys(
    app: AppHandle,
) -> Result<key_library::KeyLibrary, String> {
    let dir = key_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || key_library::list(&dir))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn ssh_management_generate_key(
    app: AppHandle,
    name: String,
    passphrase: String,
) -> Result<LocalKey, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = name.trim();
        if name.is_empty() || name.len() > 200 || name.chars().any(char::is_control) {
            return Err("请输入有效的密钥名称".to_string());
        }
        let id = Uuid::new_v4();
        let rng = ring::rand::SystemRandom::new();
        let mut seed = [0; 32];
        rng.fill(&mut seed).map_err(|_| "生成随机密钥失败")?;
        let mut key = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
        key.set_comment(name);
        let public_key = key
            .public_key()
            .to_openssh()
            .map_err(|error| error.to_string())?;
        let fingerprint = fingerprint(key.public_key());
        let encrypted = !passphrase.is_empty();
        if encrypted {
            let mut salt = vec![0; 16];
            let mut check = [0; 4];
            rng.fill(&mut salt).map_err(|_| "生成密钥加密盐失败")?;
            rng.fill(&mut check).map_err(|_| "生成密钥校验值失败")?;
            key = key
                .encrypt_with(
                    Cipher::Aes256Ctr,
                    Kdf::Bcrypt { salt, rounds: 64 },
                    u32::from_ne_bytes(check),
                    passphrase.as_bytes(),
                )
                .map_err(|error| error.to_string())?;
        }
        let record = KeyRecord {
            info: LocalKey {
                id,
                name: name.to_string(),
                fingerprint,
                encrypted,
            },
            private_key: key
                .to_openssh(LineEnding::LF)
                .map_err(|error| error.to_string())?
                .to_string(),
            public_key,
        };
        let dir = key_dir(&app)?;
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let data = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
        let temp = dir.join(format!("{id}.tmp"));
        let destination = dir.join(format!("{id}.json"));
        write_new_key_file(&temp, &data, true)
            .map_err(|error| format!("保存本地 SSH 密钥失败：{error}"))?;
        if let Err(error) = fs::rename(&temp, destination) {
            let _ = fs::remove_file(&temp);
            return Err(format!("保存本地 SSH 密钥失败：{error}"));
        }
        Ok(record.info)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) fn ssh_management_export_key(
    app: AppHandle,
    id: Uuid,
    path: PathBuf,
    public: bool,
) -> Result<(), String> {
    let record = local_key(&app, id)?;
    let content = if public {
        format!("{}\n", record.public_key)
    } else {
        record.private_key
    };
    write_new_key_file(&path, content.as_bytes(), !public)
        .map_err(|error| format!("导出 SSH 密钥失败：{error}"))
}

fn write_new_key_file(path: &Path, content: &[u8], private: bool) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if private { 0o600 } else { 0o644 });
    }
    #[cfg(windows)]
    if private {
        private_file_windows::configure_open_options(&mut options);
    }
    let mut file = options.open(path)?;
    let result = (|| {
        #[cfg(windows)]
        if private {
            private_file_windows::restrict_to_current_user(&file)?;
        }
        file.write_all(content)
    })();
    drop(file);
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}

#[tauri::command]
pub(crate) fn ssh_management_delete_key(
    app: AppHandle,
    id: Uuid,
) -> Result<(), String> {
    key_library::delete(&key_dir(&app)?, id)
}

#[tauri::command]
pub(crate) fn ssh_management_connection_key(
    app: AppHandle,
    id: Uuid,
) -> Result<String, String> {
    Ok(local_key(&app, id)?.private_key)
}

fn shell_script(script: &str) -> String {
    shell_escape_arg(&format!("{COMMON}\n{script}").replace("\r\n", "\n"))
}

fn remote_command(script: &str, args: &[&str]) -> String {
    let script = shell_script(script);
    let args = args
        .iter()
        .map(|arg| shell_escape_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    format!("/bin/bash -c {script} star-ssh {args}")
}

fn policy_command(mode: &str) -> String {
    let invocation = policy_invocation(mode);
    format!(
        r#"if [ "$(id -u)" = 0 ]; then
  p=
else
  p="sudo -n --"
fi
exec $p {invocation}"#
    )
}

fn policy_invocation(mode: &str) -> String {
    let functions = if mode == "status" {
        LOGIN_STATUS
    } else {
        LOGIN_RULES
    };
    let key_policy = if matches!(mode, "status" | "enable-public-key") {
        PUBLIC_KEY_POLICY
    } else {
        ""
    };
    let script = shell_script(&format!("{functions}\n{key_policy}\n{PASSWORD_POLICY}"));
    // Command substitutions run in the login shell, before sudo changes the uid.
    format!(r#"/bin/bash -c {script} star-ssh {mode} "$(id -un)" "$SSH_CONNECTION" "$(id -u)""#)
}

async fn run_remote(
    connection: &ConnectionConfig,
    command: &str,
    input: Option<&str>,
) -> Result<String, String> {
    checked_output(remote_output(connection, command, input).await?)
}

async fn remote_output(
    connection: &ConnectionConfig,
    command: &str,
    input: Option<&str>,
) -> Result<ExecOutput, String> {
    let session = connect_cached(&SshConnectionParams::from(connection)).await?;
    exec_command_streaming(&session, command, input, COMMAND_TIMEOUT, || false, |_| {}).await
}

fn checked_output(output: ExecOutput) -> Result<String, String> {
    if output.exit_status == Some(0) {
        return Ok(output.stdout);
    }
    let error = output.stderr.trim();
    Err(if error.is_empty() {
        "远端 SSH 命令未成功完成".to_string()
    } else {
        error.to_string()
    })
}

fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

fn sha256(data: &[u8]) -> String {
    hex::encode(digest::digest(&digest::SHA256, data))
}

fn parse_authorized_key(line: &[u8]) -> Option<PublicKey> {
    let line = std::str::from_utf8(line).ok()?.trim_ascii();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    if let Some(key) = parse_public_key_fields(line) {
        return Some(key);
    }
    // An authorized_keys option may contain spaces inside a quoted argument.
    let (mut quoted, mut escaped) = (false, false);
    for (index, character) in line.char_indices() {
        if escaped {
            escaped = false;
        } else if quoted && character == '\\' {
            escaped = true;
        } else if character == '"' {
            quoted = !quoted;
        } else if !quoted && character.is_ascii_whitespace() {
            if line[..index]
                .split(',')
                .any(|option| option == "cert-authority")
            {
                return None;
            }
            return parse_public_key_fields(line[index..].trim_ascii_start());
        }
    }
    None
}

fn parse_public_key_fields(line: &str) -> Option<PublicKey> {
    if let Ok(key) = line.parse() {
        return Some(key);
    }
    let (algorithm, rest) = line.split_once(|c: char| c.is_ascii_whitespace())?;
    let rest = rest.trim_ascii_start();
    let (key, comment) = rest
        .split_once(|c: char| c.is_ascii_whitespace())
        .unwrap_or((rest, ""));
    format!("{algorithm} {key} {}", comment.trim_ascii_start())
        .parse()
        .ok()
}

async fn key_files(connection: &ConnectionConfig) -> Result<(bool, Vec<KeyFile>), String> {
    let output = run_remote(
        connection,
        &remote_command(AUTHORIZED_KEYS, &["list"]),
        None,
    )
    .await?;
    let mut lines = output.lines();
    let using_default_paths = match lines.next() {
        Some("default") => true,
        Some("configured") => false,
        _ => return Err("无法识别远端 SSH 公钥文件列表".to_string()),
    };
    let mut files = Vec::new();
    for line in lines {
        let mut fields = line.splitn(4, '\t');
        let (Some(path), Some(status), Some(issue_path), Some(encoded)) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            return Err("远端 SSH 公钥文件列表无效".to_string());
        };
        let permission_issue = match status {
            "ok" => None,
            "repairable" | "blocked" => Some(KeyPermissionIssue {
                path: issue_path.to_string(),
                repairable: status == "repairable",
            }),
            _ => return Err("远端 SSH 公钥文件权限状态无效".to_string()),
        };
        if encoded == "!" {
            return Err(format!("无法读取 SSH 公钥文件：{path}"));
        }
        let content = BASE64
            .decode(encoded)
            .map_err(|_| "远端 SSH 公钥文件内容无效")?;
        files.push(KeyFile {
            path: path.to_string(),
            content,
            permission_issue,
        });
    }
    Ok((using_default_paths, files))
}

#[tauri::command]
pub(crate) async fn ssh_management_authorized_keys(
    connection: ConnectionConfig,
) -> Result<AuthorizedKeys, String> {
    let (using_default_paths, files) = key_files(&connection).await?;
    let mut keys = Vec::new();
    for file in &files {
        let mut seen = std::collections::HashSet::new();
        for key in file
            .content
            .split(|byte| *byte == b'\n')
            .filter_map(parse_authorized_key)
        {
            let fingerprint = fingerprint(&key);
            if seen.insert(fingerprint.clone()) {
                keys.push(AuthorizedKey {
                    path: file.path.clone(),
                    fingerprint,
                    algorithm: key.algorithm().as_str().to_string(),
                    comment: key.comment().to_string(),
                    permission_issue: file.permission_issue.clone(),
                });
            }
        }
    }
    Ok(AuthorizedKeys {
        using_default_paths,
        install_path: files.first().map(|file| file.path.clone()),
        keys,
    })
}

async fn write_key_file(
    connection: &ConnectionConfig,
    file: &KeyFile,
    content: &[u8],
    operation: &str,
) -> Result<(), String> {
    let command = remote_command(
        AUTHORIZED_KEYS,
        &[
            operation,
            &file.path,
            &sha256(&file.content),
            &sha256(content),
        ],
    );
    run_remote(connection, &command, Some(&BASE64.encode(content))).await?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn ssh_management_install_key(
    app: AppHandle,
    connection: ConnectionConfig,
    id: Uuid,
    repair: Option<bool>,
) -> Result<(), String> {
    let local = local_key(&app, id)?;
    let (_, files) = key_files(&connection).await?;
    if let Some(file) = files
        .iter()
        .filter(|file| contains_key(file, &local.info.fingerprint))
        .min_by_key(|file| match &file.permission_issue {
            None => 0,
            Some(issue) if issue.repairable => 1,
            Some(_) => 2,
        })
    {
        return match &file.permission_issue {
            None => Ok(()),
            Some(issue) if issue.repairable => {
                write_key_file(&connection, file, &file.content, "repair").await
            }
            Some(issue) => Err(format!(
                "SSH 公钥路径的所有者或权限需要调整：{}",
                issue.path
            )),
        };
    }
    if repair == Some(true) {
        return Err("远端公钥记录已变化，请刷新后重试".to_string());
    }
    let file = files.first().ok_or("当前账号没有可管理的 SSH 公钥文件")?;
    let mut content = file.content.clone();
    if !content.is_empty() && !content.ends_with(b"\n") {
        content.push(b'\n');
    }
    content.extend_from_slice(local.public_key.as_bytes());
    content.push(b'\n');
    write_key_file(&connection, file, &content, "install").await
}

fn contains_key(file: &KeyFile, target: &str) -> bool {
    file.content
        .split(|byte| *byte == b'\n')
        .filter_map(parse_authorized_key)
        .any(|key| fingerprint(&key) == target)
}

fn selected_connection(
    app: &AppHandle,
    mut connection: ConnectionConfig,
    key: Option<KeySelection>,
) -> Result<ConnectionConfig, String> {
    if let Some(key) = key {
        let record = local_key(app, key.id)?;
        connection.auth_type = "privateKey".to_string();
        connection.password.clear();
        connection.private_key = record.private_key;
        connection.private_key_passphrase = Some(key.passphrase);
    }
    Ok(connection)
}

#[derive(Clone, Copy)]
enum Verification {
    CurrentCredential,
    Key,
    KeyWithPasswordDisabled,
}

async fn verify_connection(
    app: &AppHandle,
    connection: &ConnectionConfig,
    verification: Verification,
) -> Result<(), String> {
    let context = KeyboardInteractiveContext {
        data_dir: ensure_data_dir(app)?,
        from_ai: crate::management::in_managed_scope(),
        command: None,
        attempt_id: None,
        bridge: crate::keyboard_interactive::desktop_bridge(),
    };
    timeout(VERIFY_TIMEOUT, async {
        let session = if !matches!(verification, Verification::CurrentCredential)
            || connection.auth_type == "privateKey"
        {
            connect_key_only(
                connection,
                context,
                matches!(verification, Verification::KeyWithPasswordDisabled),
            )
            .await?
        } else {
            connect_authenticated(
                &SshConnectionParams::from(connection),
                context,
                None,
                Arc::default(),
            )
            .await?.0
        };
        disconnect(&session).await;
        Ok(())
    })
    .await
    .map_err(|_| "SSH 新连接验证超时".to_string())?
}

#[tauri::command]
pub(crate) async fn ssh_management_verify_key(
    app: AppHandle,
    connection: ConnectionConfig,
    key: Option<KeySelection>,
) -> Result<(), String> {
    let connection = selected_connection(&app, connection, key)?;
    verify_connection(&app, &connection, Verification::Key).await
}

#[tauri::command]
pub(crate) async fn ssh_management_revoke_key(
    app: AppHandle,
    connection: ConnectionConfig,
    path: String,
    fingerprint: String,
    key: Option<KeySelection>,
) -> Result<(), String> {
    let verification = selected_connection(&app, connection.clone(), key)?;
    if verification.auth_type == "privateKey" {
        let private_key = decode_secret_key(
            &verification.private_key,
            verification
                .private_key_passphrase
                .as_deref()
                .filter(|value| !value.is_empty()),
        )
        .map_err(|error| format!("无法读取验证用私钥：{error}"))?;
        if private_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string()
            == fingerprint
        {
            return Err("请选择另一把可登录的密钥后再撤销此公钥".to_string());
        }
    } else if verification.auth_type != "password" {
        return Err("请先选择另一把可登录的密钥".to_string());
    }
    let (_, files) = key_files(&connection).await?;
    let file = files
        .iter()
        .find(|file| file.path == path)
        .ok_or("找不到该 SSH 公钥文件，请刷新")?;
    let content: Vec<u8> = file
        .content
        .split_inclusive(|byte| *byte == b'\n')
        .filter(|line| {
            parse_authorized_key(line)
                .is_none_or(|key| key.fingerprint(HashAlg::Sha256).to_string() != fingerprint)
        })
        .flatten()
        .copied()
        .collect();
    if content == file.content {
        return Ok(());
    }
    verify_connection(&app, &verification, Verification::CurrentCredential)
        .await
        .map_err(|error| format!("备用登录方式验证失败，公钥未撤销：{error}"))?;
    write_key_file(&connection, file, &content, "write").await
}

#[tauri::command]
pub(crate) async fn ssh_management_login_policy(
    connection: ConnectionConfig,
) -> Result<LoginPolicy, String> {
    // Some accounts can run only sshd -T via sudo. Fall back if the shell
    // didn't start, but never hide an error reported by the policy reader.
    let result = remote_output(&connection, &policy_command("status"), None).await?;
    let output = if result.exit_status != Some(0) && !result.stdout.starts_with("loginuid ") {
        run_remote(&connection, &policy_invocation("status"), None).await?
    } else {
        checked_output(result)?
    };
    Ok(parse_login_policy(&output))
}

fn parse_login_policy(output: &str) -> LoginPolicy {
    let mut policy = LoginPolicy::default();
    for (name, value) in output.lines().filter_map(|line| line.split_once(' ')) {
        let enabled = match value {
            "yes" => Some(true),
            "no" => Some(false),
            _ => None,
        };
        match name {
            "loginuid" => policy.login_uid = value.parse().ok(),
            "permitrootlogin" => policy.permit_root_login = Some(value.to_owned()),
            "authenticationmethods" => policy.authentication_methods = Some(value.to_owned()),
            "passwordauthentication" => policy.password = enabled,
            "kbdinteractiveauthentication" => policy.keyboard_interactive = enabled,
            "pubkeyauthentication" => policy.public_key = enabled,
            "publickeyscope" => policy.public_key_scope = PublicKeyScope::parse(value),
            "hostbasedauthentication" => policy.host_based = enabled,
            "gssapiauthentication" => policy.gssapi = enabled,
            "usepam" => policy.use_pam = enabled,
            "permitemptypasswords" => policy.permit_empty_passwords = enabled,
            "refuseconnection" => policy.refuse_connection = enabled == Some(true),
            "startupoverride" => policy.startup_override = enabled == Some(true),
            "configonly" => policy.config_only = enabled == Some(true),
            "editable" => policy.editable = enabled == Some(true),
            "managed" => policy.managed = enabled == Some(true),
            _ => {}
        }
    }
    policy
}

#[tauri::command]
pub(crate) async fn ssh_management_scan_login_rules(
    connection: ConnectionConfig,
) -> Result<Vec<LoginRule>, String> {
    let trace = match run_remote(&connection, &policy_command("scan"), None).await {
        Ok(output) => output,
        Err(error) if error.starts_with("sudo:") || error.contains("exec: sudo:") => {
            run_remote(&connection, &policy_invocation("scan"), None).await?
        }
        Err(error) => return Err(error),
    };
    Ok(trace.lines().filter_map(parse_login_rule).collect())
}

fn parse_login_rule(line: &str) -> Option<LoginRule> {
    let fields: Vec<_> = line.strip_prefix("rule\t")?.splitn(7, '\t').collect();
    let [key, source_directive, value, path, line, conditional, condition] = fields.as_slice()
    else {
        return None;
    };
    let directive = match *key {
        "passwordauthentication" => "PasswordAuthentication",
        "kbdinteractiveauthentication" => "KbdInteractiveAuthentication",
        "pubkeyauthentication" => "PubkeyAuthentication",
        "permitrootlogin" => "PermitRootLogin",
        "authenticationmethods" => "AuthenticationMethods",
        _ => return None,
    };
    Some(LoginRule {
        directive: if source_directive.is_empty() {
            directive
        } else {
            source_directive
        }
        .to_string(),
        value: value.to_string(),
        path: (!path.is_empty()).then(|| path.to_string()),
        line: line.parse::<u32>().ok().filter(|line| *line > 0),
        conditional: *conditional == "1",
        match_condition: (!condition.is_empty()).then(|| condition.to_string()),
    })
}

#[tauri::command]
pub(crate) async fn ssh_management_set_password_policy(
    app: AppHandle,
    connection: ConnectionConfig,
    disable: bool,
    key: Option<KeySelection>,
    quick_close: Option<bool>,
) -> Result<PasswordPolicyResult, String> {
    let quick_close = quick_close.unwrap_or(false);
    let verification = selected_connection(&app, connection.clone(), key)?;
    verify_connection(&app, &verification, Verification::Key)
        .await
        .map_err(|error| format!("请先确认密钥可以独立登录：{error}"))?;
    let mode = match (disable, quick_close) {
        (true, true) => "disable-current",
        (true, false) => "disable",
        (false, _) => "restore",
    };
    let requirement = if disable {
        Verification::KeyWithPasswordDisabled
    } else {
        Verification::Key
    };
    apply_login_policy(&app, &connection, &verification, mode, requirement, None).await
}

#[tauri::command]
pub(crate) async fn ssh_management_enable_public_key(
    app: AppHandle,
    connection: ConnectionConfig,
    key: Option<KeySelection>,
    scope: PublicKeyChange,
) -> Result<(), String> {
    let verification = selected_connection(&app, connection.clone(), key)?;
    if verification.auth_type != "privateKey" {
        return Err("请选择一把已授权的密钥验证登录".into());
    }
    decode_secret_key(
        &verification.private_key,
        verification
            .private_key_passphrase
            .as_deref()
            .filter(|value| !value.is_empty()),
    )
    .map_err(|error| format!("无法读取验证用私钥：{error}"))?;
    apply_login_policy(
        &app,
        &connection,
        &verification,
        "enable-public-key",
        Verification::Key,
        Some(scope),
    )
    .await
    .map(|_| ())
}

async fn apply_login_policy(
    app: &AppHandle,
    connection: &ConnectionConfig,
    verification: &ConnectionConfig,
    mode: &str,
    requirement: Verification,
    scope: Option<PublicKeyChange>,
) -> Result<PasswordPolicyResult, String> {
    let mut command = policy_command(mode);
    if let Some(change) = scope {
        command.push(' ');
        command.push_str(&change.arguments()?);
    }
    let session = connect_cached(&SshConnectionParams::from(connection)).await?;
    let mut channel = timeout(COMMAND_TIMEOUT, async {
        let channel = session.channel_open_session().await?;
        channel.exec(true, command.into_bytes()).await?;
        Ok::<_, russh::Error>(channel)
    })
    .await
    .map_err(|_| "启动 SSH 配置操作超时")?
    .map_err(|error| error.to_string())?;

    let mut stderr = Vec::new();
    let operation = async {
        let mut stdout = Vec::new();
        let mut status = None;
        let mut verified = false;
        let mut verification_error = None;
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => {
                    stdout.extend_from_slice(&data);
                    if !verified
                        && verification_error.is_none()
                        && stdout.ends_with(b"STAR_SSH_READY\n")
                    {
                        stdout.clear();
                        let mut result = verify_connection(app, verification, requirement).await;
                        if result.is_err() {
                            // ExecReload can return before sshd has finished re-executing.
                            tokio::time::sleep(Duration::from_millis(400)).await;
                            result = verify_connection(app, verification, requirement).await;
                        }
                        verified = result.is_ok();
                        let decision = if result.is_ok() {
                            b"commit\n".as_slice()
                        } else {
                            b"rollback\n".as_slice()
                        };
                        verification_error = result.err();
                        channel
                            .data_bytes(decision.to_vec())
                            .await
                            .map_err(|error| error.to_string())?;
                        channel.eof().await.map_err(|error| error.to_string())?;
                    }
                }
                ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        if status == Some(0) && verified {
            return Ok(PasswordPolicyResult::Applied);
        }
        let detail = String::from_utf8_lossy(&stderr);
        if status == Some(CURRENT_MATCH_CONFLICT) && mode == "disable" {
            return Ok(PasswordPolicyResult::CurrentMatchConflict {
                details: detail.trim().to_string(),
            });
        }
        let reason = verification_error
            .map(|error| format!("新连接验证失败：{error}\n"))
            .unwrap_or_default();
        Err(format!(
            "{reason}{}",
            if detail.trim().is_empty() {
                "远端 SSH 配置操作未完成，请刷新状态"
            } else {
                detail.trim()
            }
        ))
    };
    match timeout(Duration::from_secs(65), operation).await {
        Ok(result) => result,
        Err(_) => {
            let _ = timeout(Duration::from_secs(1), channel.close()).await;
            Err("等待 SSH 配置操作超时，请刷新状态".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_keeps_login_identity_and_complete_method_lists() {
        let command = policy_command("status");
        assert!(command.ends_with(r#"star-ssh status "$(id -un)" "$SSH_CONNECTION" "$(id -u)""#));
        let result = parse_login_policy(
            "loginuid 1000\npermitrootlogin without-password\npasswordauthentication yes\n\
             kbdinteractiveauthentication no\npubkeyauthentication yes\nstartupoverride yes\nusepam no\n\
             authenticationmethods publickey,password publickey,keyboard-interactive:pam\n",
        );
        assert_eq!(result.login_uid, Some(1000));
        assert_eq!(result.permit_root_login.as_deref(), Some("without-password"));
        assert_eq!(result.password, Some(true));
        assert_eq!(result.keyboard_interactive, Some(false));
        assert_eq!(result.public_key, Some(true));
        assert_eq!(result.use_pam, Some(false));
        assert!(result.startup_override);
        assert_eq!(
            result.authentication_methods.as_deref(),
            Some("publickey,password publickey,keyboard-interactive:pam")
        );
    }

    #[test]
    fn policy_does_not_assume_identity_or_permission_for_missing_values() {
        let policy = parse_login_policy("loginuid unknown\npasswordauthentication invalid\n");
        assert_eq!(policy.login_uid, None);
        assert_eq!(policy.password, None);
        assert_eq!(policy.public_key, None);
        assert_eq!(policy.authentication_methods, None);
        assert!(!policy.editable);
    }

    #[test]
    fn recognizes_restricted_login_keys_and_preserves_certificate_authorities() {
        let key = PrivateKey::from(Ed25519Keypair::from_seed(&[7; 32]));
        let public = key.public_key().to_openssh().unwrap();
        let public_with_tab = public.replacen(' ', "\t", 1);
        let line = format!(r#"command="echo hello world",no-pty {public_with_tab} office laptop"#);
        let listed = parse_authorized_key(line.as_bytes()).unwrap();
        assert_eq!(fingerprint(&listed), fingerprint(key.public_key()));
        assert_eq!(listed.comment().to_string(), "office laptop");
        assert!(parse_authorized_key(format!("cert-authority {public}").as_bytes()).is_none());
    }

    #[test]
    fn private_export_creates_a_readable_file_without_replacing_existing_data() {
        let path = std::env::temp_dir().join(format!("star-ssh-key-test-{}", Uuid::new_v4()));
        write_new_key_file(&path, b"private key", true).unwrap();
        let content = fs::read(&path);
        let collision = write_new_key_file(&path, b"replacement", true);
        fs::remove_file(path).unwrap();
        assert_eq!(content.unwrap(), b"private key");
        assert_eq!(collision.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
    }
}
