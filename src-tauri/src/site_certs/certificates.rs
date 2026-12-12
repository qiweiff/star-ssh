use super::{
    ca::{ca_id, cert_not_after_timestamp, read_ca_material, sign_csr_with_ca},
    nginx::format_nginx_config_error,
    progress::{run_cert_remote_command_progress, CertIssueState},
    run_site_certs_helper_json_timeout, run_site_certs_helper_parsed,
    websites::{website_domains, website_http_enabled, WebsiteRecord},
    SiteCertsConnectionRequest,
};
use crate::{
    helper_transfer::{
        chmod_remote_file, install_helper_with_session, run_helper_json, shell_escape_arg,
        write_remote_file, HELPER_TIMEOUT,
    },
    models::ConnectionConfig,
    paths::{current_timestamp, sanitize_file_segment},
    pure_ssh::{
        connect_cached, invalidate_cached_session_if_closed, open_sftp, SshConnectionParams,
    },
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tauri::{AppHandle, State};

const ACME_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);

const CLOUDFLARE_ORIGIN_CA: &str = "cloudflare-origin";
const CLOUDFLARE_DNS_CA: &str = "letsencrypt-cloudflare";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertIssueRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    pub(crate) hosts: Vec<String>,
    pub(crate) ca_id: Option<String>,
    pub(crate) previous_ca_cert_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalCertSaveRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    pub(crate) cert_path: String,
    pub(crate) key_path: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertCsrResult {
    pub(crate) cert_dir: String,
    pub(crate) key_path: String,
    pub(crate) csr_path: String,
    pub(crate) csr_pem: String,
    pub(crate) hosts: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertIssueResult {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) hosts: Vec<String>,
    pub(crate) connection_host: String,
    pub(crate) connection_port: u16,
    pub(crate) connection_username: String,
    pub(crate) cert_dir: String,
    pub(crate) key_path: String,
    pub(crate) cert_path: String,
    pub(crate) ca_cert_path: String,
    pub(crate) cert_type: String,
    pub(crate) expires_at: Option<u64>,
    pub(crate) issued_at: u64,
    pub(crate) updated_at: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IssuedCertRecord {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) hosts: Vec<String>,
    pub(crate) connection_host: String,
    pub(crate) connection_port: u16,
    pub(crate) connection_username: String,
    pub(crate) cert_dir: String,
    pub(crate) key_path: String,
    pub(crate) cert_path: String,
    pub(crate) ca_cert_path: String,
    #[serde(default)]
    pub(crate) cert_type: String,
    #[serde(default)]
    pub(crate) expires_at: Option<u64>,
    pub(crate) issued_at: u64,
    pub(crate) updated_at: u64,
    #[serde(default)]
    pub(crate) auto_renew_enabled: bool,
    #[serde(default)]
    pub(crate) renew_before_days: u16,
    #[serde(default)]
    pub(crate) renewal_http_port: u16,
    #[serde(default)]
    pub(crate) acme_staging: bool,
    #[serde(default)]
    pub(crate) acme_ca: String,
    #[serde(default)]
    pub(crate) acme_email: String,
    #[serde(default)]
    pub(crate) cloudflare_dns: bool,
    #[serde(default)]
    pub(crate) last_renew_attempt_at: Option<u64>,
    #[serde(default)]
    pub(crate) last_renew_error: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteCertListResult {
    records: Vec<RemoteIssuedCertRecord>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RemoteIssuedCertRecord {
    id: String,
    name: String,
    hosts: Vec<String>,
    cert_dir: String,
    key_path: String,
    cert_path: String,
    ca_cert_path: String,
    cert_type: String,
    expires_at: Option<u64>,
    issued_at: u64,
    updated_at: u64,
    #[serde(default)]
    auto_renew_enabled: bool,
    #[serde(default)]
    renew_before_days: u16,
    #[serde(default)]
    renewal_http_port: u16,
    #[serde(default)]
    acme_staging: bool,
    #[serde(default)]
    acme_ca: String,
    #[serde(default)]
    acme_email: String,
    #[serde(default)]
    cloudflare_dns: bool,
    #[serde(default)]
    last_renew_attempt_at: Option<u64>,
    #[serde(default)]
    last_renew_error: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertRecordRemoteRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) record: IssuedCertRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertAutoRenewSaveRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) record: IssuedCertRecord,
    pub(crate) enabled: bool,
    pub(crate) renew_before_days: u16,
    pub(crate) http_port: u16,
    #[serde(default)]
    pub(crate) cloudflare_token: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertFileStatus {
    pub(crate) exists: bool,
    pub(crate) path: String,
    pub(crate) size: Option<i64>,
    pub(crate) modified_at: Option<String>,
    pub(crate) sha256: Option<String>,
    pub(crate) not_before: Option<String>,
    pub(crate) not_after: Option<String>,
    pub(crate) error_message: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertStatusResult {
    pub(crate) cert_dir: String,
    pub(crate) ok: bool,
    pub(crate) files: std::collections::HashMap<String, CertFileStatus>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicCertIssueRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) website: WebsiteRecord,
    #[serde(default)]
    pub(crate) staging: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirectPublicCertIssueRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    pub(crate) domains: Vec<String>,
    pub(crate) http_port: u16,
    pub(crate) cert_dir: String,
    #[serde(default)]
    pub(crate) staging: bool,
    #[serde(default)]
    pub(crate) auto_renew_enabled: bool,
    #[serde(default)]
    pub(crate) renew_before_days: u16,
    #[serde(default)]
    pub(crate) ca: String,
    #[serde(default)]
    pub(crate) email: String,
    #[serde(default)]
    pub(crate) eab_kid: String,
    #[serde(default)]
    pub(crate) eab_hmac: String,
    #[serde(default)]
    pub(crate) cloudflare_token: Option<String>,
    #[serde(default)]
    pub(crate) task_id: Option<String>,
}

#[tauri::command]
pub(crate) async fn site_certs_cert_issue(
    app: AppHandle,
    request: CertIssueRequest,
) -> Result<CertIssueResult, String> {
    let hosts = request
        .hosts
        .iter()
        .map(|host| host.trim().to_string())
        .filter(|host| !host.is_empty())
        .collect::<Vec<_>>();
    if request.name.trim().is_empty() {
        return Err("Certificate name is required".to_string());
    }
    if hosts.is_empty() {
        return Err("At least one host is required".to_string());
    }

    let now = current_timestamp()?;
    let params = SshConnectionParams::from(&request.connection);
    let session = connect_cached(&params).await?;
    let result = async {
        let previous_ca_id = if request.ca_id.is_none() {
            if let Some(path) = request
                .previous_ca_cert_path
                .as_deref()
                .filter(|path| !path.is_empty())
            {
                let sftp = open_sftp(&session).await?;
                let cert = sftp.read(path).await.map_err(|error| {
                    format!("无法读取原签发 CA：{error}。可在签发表单中指定签发 CA。")
                })?;
                Some(ca_id(&cert)?)
            } else {
                None
            }
        } else {
            None
        };
        let ca = read_ca_material(&app, request.ca_id.as_deref().or(previous_ca_id.as_deref()))?;
        install_helper_with_session(&session).await?;
        let csr = run_cert_csr_gen(&session, &request.name, &hosts).await?;
        let cert_pem = sign_csr_with_ca(&csr.csr_pem, &ca.cert_pem, &ca.key_pem)?;
        let expires_at = cert_not_after_timestamp(&cert_pem);
        let cert_path = format!("{}/server.crt", csr.cert_dir);
        let ca_cert_path = format!("{}/ca.crt", csr.cert_dir);
        let sftp = open_sftp(&session).await?;
        write_remote_file(&sftp, &cert_path, cert_pem.as_bytes()).await?;
        chmod_remote_file(&sftp, &cert_path, 0o600).await?;
        write_remote_file(&sftp, &ca_cert_path, ca.cert_pem.as_bytes()).await?;
        chmod_remote_file(&sftp, &ca_cert_path, 0o600).await?;

        let record = IssuedCertRecord {
            id: sanitize_file_segment(&request.name),
            name: request.name,
            hosts: csr.hosts,
            connection_host: request.connection.host,
            connection_port: request.connection.port,
            connection_username: request.connection.username,
            cert_dir: csr.cert_dir,
            key_path: csr.key_path,
            cert_path,
            ca_cert_path,
            cert_type: "selfSigned".to_string(),
            expires_at,
            issued_at: now,
            updated_at: now,
            auto_renew_enabled: false,
            renew_before_days: 0,
            renewal_http_port: 0,
            acme_staging: false,
            acme_ca: String::new(),
            acme_email: String::new(),
            cloudflare_dns: false,
            last_renew_attempt_at: None,
            last_renew_error: String::new(),
        };
        save_remote_cert_record(&session, &record).await?;
        Ok(CertIssueResult {
            id: record.id,
            name: record.name,
            hosts: record.hosts,
            connection_host: record.connection_host,
            connection_port: record.connection_port,
            connection_username: record.connection_username,
            cert_dir: record.cert_dir,
            key_path: record.key_path,
            cert_path: record.cert_path,
            ca_cert_path: record.ca_cert_path,
            cert_type: record.cert_type,
            expires_at: record.expires_at,
            issued_at: record.issued_at,
            updated_at: record.updated_at,
        })
    }
    .await;
    if result.is_err() {
        invalidate_cached_session_if_closed(&params, &session).await;
    }
    result
}

#[tauri::command]
pub(crate) async fn site_certs_cert_issue_public(
    _app: AppHandle,
    request: PublicCertIssueRequest,
) -> Result<CertIssueResult, String> {
    let hosts = website_domains(&request.website);
    if hosts.is_empty() {
        return Err("Website domain is required".to_string());
    }
    if !website_http_enabled(&request.website) || request.website.http_port.is_none() {
        return Err("HTTP entry is required for HTTP-01 certificate validation".to_string());
    }
    if request.website.cert_dir.trim().is_empty() {
        return Err("Website certificate directory is required".to_string());
    }
    if hosts.iter().any(|host| host.starts_with("*.")) {
        return Err("Wildcard certificates require DNS-01 and are not supported yet".to_string());
    }

    let http_port = request.website.http_port.unwrap_or_default();
    let arguments = format!(
        "issue-public --name {} --domains {} --http-port {} {} --auto-renew --renew-before-days 30",
        shell_escape_arg(&request.website.name),
        shell_escape_arg(&hosts.join(",")),
        http_port,
        if request.staging { "--staging" } else { "" },
    );
    let record: RemoteIssuedCertRecord =
        run_cert_remote_command_timeout(request.connection.clone(), &arguments, ACME_TIMEOUT, None)
            .await?;
    Ok(remote_cert_record_to_issue_result(
        remote_cert_record_to_issued(record, &request.connection),
    ))
}

#[tauri::command]
pub(crate) async fn site_certs_cert_issue_public_direct(
    app: AppHandle,
    state: State<'_, CertIssueState>,
    request: DirectPublicCertIssueRequest,
) -> Result<CertIssueResult, String> {
    let name = request.name.trim().to_string();
    let hosts = request
        .domains
        .iter()
        .map(|domain| domain.trim().to_string())
        .filter(|domain| !domain.is_empty())
        .collect::<Vec<_>>();
    let cloudflare_origin = request.ca.trim().eq_ignore_ascii_case(CLOUDFLARE_ORIGIN_CA);
    let cloudflare_dns = request.ca.trim().eq_ignore_ascii_case(CLOUDFLARE_DNS_CA);
    let http_validation = !cloudflare_origin && !cloudflare_dns;
    if name.is_empty() {
        return Err("Certificate name is required".to_string());
    }
    if hosts.is_empty() {
        return Err("At least one domain is required".to_string());
    }
    if http_validation && request.http_port == 0 {
        return Err("HTTP entry port is required".to_string());
    }
    if request.cert_dir.trim().is_empty() {
        return Err("Certificate directory is required".to_string());
    }
    if !request.cert_dir.trim().starts_with('/') {
        return Err("Certificate directory must be an absolute remote path".to_string());
    }
    if http_validation && hosts.iter().any(|host| host.starts_with("*.")) {
        return Err("通配符证书需要 DNS-01，请选择 Let's Encrypt（Cloudflare DNS）".to_string());
    }

    let renew_before_days = if request.renew_before_days == 0 {
        30
    } else {
        request.renew_before_days
    };
    let command = if cloudflare_origin {
        "issue-origin"
    } else if cloudflare_dns {
        "issue-dns"
    } else {
        "issue-public"
    };
    let mut arguments = format!(
        "{command} --name {} --domains {} {} --renew-before-days {}",
        shell_escape_arg(&name),
        shell_escape_arg(&hosts.join(",")),
        if request.auto_renew_enabled {
            "--auto-renew"
        } else {
            ""
        },
        renew_before_days,
    );
    let token = request
        .cloudflare_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let stdin = if http_validation { None } else { token };
    if stdin.is_some() {
        arguments.push_str(" --cloudflare-token-stdin");
    }
    if !cloudflare_origin {
        if http_validation {
            arguments.push_str(&format!(" --http-port {}", request.http_port));
        }
        if request.staging {
            arguments.push_str(" --staging");
        }
        for (flag, value) in [
            ("--ca", &request.ca),
            ("--email", &request.email),
            ("--eab-kid", &request.eab_kid),
            ("--eab-hmac", &request.eab_hmac),
        ] {
            if !value.trim().is_empty() && (http_validation || flag == "--email") {
                arguments.push_str(&format!(" {flag} {}", shell_escape_arg(value.trim())));
            }
        }
    }
    let task_id = request.task_id.clone();
    let cancelled = state.register(task_id.as_deref());
    let result = run_cert_remote_command_progress(
        app,
        request.connection.clone(),
        &arguments,
        stdin,
        task_id.clone(),
        cancelled,
        ACME_TIMEOUT,
    )
    .await;
    state.finish(task_id.as_deref());
    let record = result?;
    Ok(remote_cert_record_to_issue_result(
        remote_cert_record_to_issued(record, &request.connection),
    ))
}

#[tauri::command]
pub(crate) async fn site_certs_cert_list(
    request: SiteCertsConnectionRequest,
) -> Result<Vec<IssuedCertRecord>, String> {
    let connection = request.connection.clone();
    let result: RemoteCertListResult = run_cert_remote_command(request.connection, "list").await?;
    let mut records = result
        .records
        .into_iter()
        .map(|record| remote_cert_record_to_issued(record, &connection))
        .collect::<Vec<_>>();
    records.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
    Ok(records)
}

#[tauri::command]
pub(crate) async fn site_certs_cert_external_save(
    request: ExternalCertSaveRequest,
) -> Result<IssuedCertRecord, String> {
    let name = request.name.trim();
    let cert_path = request.cert_path.trim();
    let key_path = request.key_path.trim();
    if name.is_empty() || cert_path.is_empty() || key_path.is_empty() {
        return Err(
            "Certificate name, certificate path and private key path are required".to_string(),
        );
    }
    if !cert_path.starts_with('/') || !key_path.starts_with('/') {
        return Err("Certificate and private key paths must be absolute remote paths".to_string());
    }
    let arguments = format!(
        "external-save --name {} --cert-path {} --key-path {}",
        shell_escape_arg(name),
        shell_escape_arg(cert_path),
        shell_escape_arg(key_path),
    );
    let record: RemoteIssuedCertRecord =
        run_cert_remote_command(request.connection.clone(), &arguments).await?;
    Ok(remote_cert_record_to_issued(record, &request.connection))
}

#[tauri::command]
pub(crate) async fn site_certs_cert_delete_record(
    request: CertRecordRemoteRequest,
) -> Result<(), String> {
    run_cert_remote_command::<serde_json::Value>(
        request.connection,
        &format!(
            "record-delete --name {}",
            shell_escape_arg(&request.record.name)
        ),
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn site_certs_cert_auto_renew_save(
    request: CertAutoRenewSaveRequest,
) -> Result<IssuedCertRecord, String> {
    let action = if request.enabled {
        "--enabled"
    } else {
        "--disabled"
    };
    let mut arguments = format!(
        "auto-renew-save --name {} {} --renew-before-days {} --http-port {}",
        shell_escape_arg(&request.record.name),
        action,
        request.renew_before_days,
        request.http_port,
    );
    let stdin = request
        .cloudflare_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if stdin.is_some() {
        arguments.push_str(" --cloudflare-token-stdin");
    }
    let record: RemoteIssuedCertRecord = run_cert_remote_command_timeout(
        request.connection.clone(),
        &arguments,
        HELPER_TIMEOUT,
        stdin,
    )
    .await?;
    Ok(remote_cert_record_to_issued(record, &request.connection))
}

#[tauri::command]
pub(crate) async fn site_certs_cloudflare_token_verify(
    connection: ConnectionConfig,
    name: String,
    method: String,
    domains: Option<Vec<String>>,
    cloudflare_token: Option<String>,
) -> Result<(), String> {
    let method = match method.as_str() {
        "dns" => "dns",
        "origin" => "origin",
        _ => return Err("请选择 Cloudflare 签发方式".to_string()),
    };
    let mut arguments = format!(
        "cloudflare-token-verify --name {} --method {method}",
        shell_escape_arg(&name)
    );
    if let Some(domains) = domains.filter(|domains| !domains.is_empty()) {
        arguments.push_str(" --domains ");
        arguments.push_str(&shell_escape_arg(&domains.join(",")));
    }
    let stdin = cloudflare_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if stdin.is_some() {
        arguments.push_str(" --cloudflare-token-stdin");
    }
    run_cert_remote_command_timeout::<serde_json::Value>(
        connection,
        &arguments,
        std::time::Duration::from_secs(45),
        stdin,
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn site_certs_cert_remote_status(
    request: CertRecordRemoteRequest,
) -> Result<CertStatusResult, String> {
    let arguments = if matches!(
        request.record.cert_type.as_str(),
        "external" | "cloudflareOrigin"
    ) {
        format!(
            "status --cert-path {} --key-path {}",
            shell_escape_arg(&request.record.cert_path),
            shell_escape_arg(&request.record.key_path),
        )
    } else {
        format!(
            "status --cert-dir {}",
            shell_escape_arg(&request.record.cert_dir)
        )
    };
    run_cert_remote_command(request.connection, &arguments).await
}

#[tauri::command]
pub(crate) async fn site_certs_cert_delete_remote(
    request: CertRecordRemoteRequest,
) -> Result<CertStatusResult, String> {
    let arguments = if request.record.cert_type == "external" {
        format!(
            "external-delete --name {} --cert-path {} --key-path {}",
            shell_escape_arg(&request.record.name),
            shell_escape_arg(&request.record.cert_path),
            shell_escape_arg(&request.record.key_path),
        )
    } else {
        format!(
            "delete --cert-dir {}",
            shell_escape_arg(&request.record.cert_dir)
        )
    };
    run_cert_remote_command(request.connection, &arguments).await
}

async fn run_cert_csr_gen(
    session: &russh::client::Handle<crate::pure_ssh::SshClient>,
    name: &str,
    hosts: &[String],
) -> Result<CertCsrResult, String> {
    let hosts_arg = hosts.join(",");
    let value = run_helper_json(
        session,
        &format!(
            "site-certs cert csr-gen --name {} --hosts {} --json",
            shell_escape_arg(name),
            shell_escape_arg(&hosts_arg)
        ),
        HELPER_TIMEOUT,
    )
    .await?;
    serde_json::from_value(value).map_err(|error| format!("Could not parse CSR result: {error}"))
}

async fn run_cert_remote_command<T>(
    connection: ConnectionConfig,
    arguments: &str,
) -> Result<T, String>
where
    T: DeserializeOwned,
{
    run_site_certs_helper_parsed(
        connection,
        &format!("site-certs cert {arguments} --json"),
        "cert result",
    )
    .await
}

async fn run_cert_remote_command_timeout<T>(
    connection: ConnectionConfig,
    arguments: &str,
    timeout: std::time::Duration,
    stdin: Option<&str>,
) -> Result<T, String>
where
    T: DeserializeOwned,
{
    let value = run_site_certs_helper_json_timeout(
        connection,
        &format!("site-certs cert {arguments} --json"),
        timeout,
        stdin,
    )
    .await
    .map_err(format_nginx_config_error)?;
    serde_json::from_value(value).map_err(|error| format!("Could not parse cert result: {error}"))
}

async fn save_remote_cert_record(
    session: &russh::client::Handle<crate::pure_ssh::SshClient>,
    record: &IssuedCertRecord,
) -> Result<(), String> {
    let expires_at = record
        .expires_at
        .map(|value| value.to_string())
        .unwrap_or_default();
    run_helper_json(
        session,
        &format!(
            "site-certs cert record-save --name {} --hosts {} --cert-type {} --issued-at {} --updated-at {} --expires-at {} --json",
            shell_escape_arg(&record.name),
            shell_escape_arg(&record.hosts.join(",")),
            shell_escape_arg(&record.cert_type),
            record.issued_at,
            record.updated_at,
            shell_escape_arg(&expires_at),
        ),
        HELPER_TIMEOUT,
    )
    .await?;
    Ok(())
}

fn remote_cert_record_to_issued(
    record: RemoteIssuedCertRecord,
    connection: &ConnectionConfig,
) -> IssuedCertRecord {
    IssuedCertRecord {
        id: record.id,
        name: record.name,
        hosts: record.hosts,
        connection_host: connection.host.clone(),
        connection_port: connection.port,
        connection_username: connection.username.clone(),
        cert_dir: record.cert_dir,
        key_path: record.key_path,
        cert_path: record.cert_path,
        ca_cert_path: record.ca_cert_path,
        cert_type: record.cert_type,
        expires_at: record.expires_at,
        issued_at: record.issued_at,
        updated_at: record.updated_at,
        auto_renew_enabled: record.auto_renew_enabled,
        renew_before_days: record.renew_before_days,
        renewal_http_port: record.renewal_http_port,
        acme_staging: record.acme_staging,
        acme_ca: record.acme_ca,
        acme_email: record.acme_email,
        cloudflare_dns: record.cloudflare_dns,
        last_renew_attempt_at: record.last_renew_attempt_at,
        last_renew_error: record.last_renew_error,
    }
}

fn remote_cert_record_to_issue_result(record: IssuedCertRecord) -> CertIssueResult {
    CertIssueResult {
        id: record.id,
        name: record.name,
        hosts: record.hosts,
        connection_host: record.connection_host,
        connection_port: record.connection_port,
        connection_username: record.connection_username,
        cert_dir: record.cert_dir,
        key_path: record.key_path,
        cert_path: record.cert_path,
        ca_cert_path: record.ca_cert_path,
        cert_type: record.cert_type,
        expires_at: record.expires_at,
        issued_at: record.issued_at,
        updated_at: record.updated_at,
    }
}
