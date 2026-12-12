use super::{
    nginx::nginx_missing_certificate_path, run_site_certs_helper_json,
    run_site_certs_helper_json_timeout, run_site_certs_helper_parsed, SiteCertsConnectionRequest,
};
use crate::{
    helper_transfer::{shell_escape_arg, HELPER_TIMEOUT},
    models::ConnectionConfig,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteSaveRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    pub(crate) domains: Vec<String>,
    pub(crate) r#type: String,
    pub(crate) target: String,
    #[serde(default)]
    pub(crate) backend_mode: String,
    #[serde(default)]
    pub(crate) backend_protocol: String,
    #[serde(default)]
    pub(crate) docker_network: String,
    #[serde(default)]
    pub(crate) static_root: String,
    pub(crate) http_enabled: bool,
    pub(crate) http_port: Option<u16>,
    pub(crate) https_enabled: bool,
    pub(crate) https_port: u16,
    nginx_options: WebsiteNginxOptions,
    #[serde(default)]
    pub(crate) cert_dir: String,
    #[serde(default)]
    pub(crate) cert_path: String,
    #[serde(default)]
    pub(crate) key_path: String,
    #[serde(default)]
    pub(crate) force_config: bool,
    #[serde(default)]
    pub(crate) allow_update: bool,
    pub(crate) expected_revision: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
struct WebsiteNginxOptions {
    http2: bool,
    hsts: bool,
    hsts_subdomains: bool,
    #[serde(rename = "maxBodyMiB")]
    max_body_mib: Option<u32>,
    proxy_read_timeout_seconds: Option<u32>,
    websocket: bool,
    disable_proxy_buffering: bool,
    trust_forwarded_proto: bool,
    trusted_proxies: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteNameRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    expected_revision: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteRecord {
    revision: String,
    pub(crate) name: String,
    pub(crate) domains: Vec<String>,
    pub(crate) r#type: String,
    pub(crate) target: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) backend_mode: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) backend_protocol: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) docker_network: String,
    #[serde(default)]
    pub(crate) static_root: String,
    pub(crate) http_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) http_port: Option<u16>,
    pub(crate) https_enabled: bool,
    pub(crate) https_port: u16,
    #[serde(default)]
    nginx_options: WebsiteNginxOptions,
    #[serde(default)]
    pub(crate) cert_dir: String,
    #[serde(default)]
    pub(crate) cert_path: String,
    #[serde(default)]
    pub(crate) key_path: String,
    pub(crate) cert_expires_at: Option<i64>,
    pub(crate) config_path: String,
    #[serde(default)]
    pub(crate) config_hash: String,
    pub(crate) enabled: bool,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteListResult {
    pub(crate) websites: Vec<WebsiteRecord>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteConfigResult {
    revision: String,
    pub(crate) name: String,
    pub(crate) config_path: String,
    pub(crate) content: String,
    pub(crate) updated_at: String,
}

#[tauri::command]
pub(crate) async fn site_certs_website_list(
    request: SiteCertsConnectionRequest,
) -> Result<Vec<WebsiteRecord>, String> {
    let result = run_website_command(request.connection, "list").await?;
    Ok(result.websites)
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum WebsiteSaveError {
    Message(String),
    MissingCertificate { kind: String, path: String },
}

impl From<String> for WebsiteSaveError {
    fn from(error: String) -> Self {
        match nginx_missing_certificate_path(&error) {
            Some((kind, path)) => Self::MissingCertificate {
                kind: kind.to_string(),
                path: path.to_string(),
            },
            None => Self::Message(error),
        }
    }
}

#[tauri::command]
pub(crate) async fn site_certs_website_save(
    request: WebsiteSaveRequest,
) -> Result<WebsiteRecord, WebsiteSaveError> {
    let domains = normalize_website_domains(&request.domains);
    let website_type = request.r#type.trim();
    if website_type != "proxy" && website_type != "static" {
        return Err("Website type must be proxy or static".to_string().into());
    }
    if request.name.trim().is_empty() || domains.is_empty() {
        return Err("Website name and domains are required".to_string().into());
    }
    if website_type == "proxy" && request.target.trim().is_empty() {
        return Err("Proxy website target is required".to_string().into());
    }
    if website_type == "static" && request.static_root.trim().is_empty() {
        return Err("Static website root is required".to_string().into());
    }
    if !request.http_enabled && !request.https_enabled {
        return Err("Enable at least one website entry".to_string().into());
    }
    let https_port = request.https_port;
    if request.https_enabled
        && (https_port == 0
            || request.cert_path.trim().is_empty()
            || request.key_path.trim().is_empty())
    {
        return Err("HTTPS entry requires port and certificate"
            .to_string()
            .into());
    }
    if request.http_enabled && request.http_port.is_none() {
        return Err("HTTP entry port is required".to_string().into());
    }
    let nginx_options = serde_json::to_string(&request.nginx_options)
        .map_err(|error| format!("Could not encode website nginx options: {error}"))?;
    let update = if request.allow_update {
        let expected = request
            .expected_revision
            .as_deref()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| "请重新打开网站以读取最新配置版本".to_string())?;
        format!(
            "--allow-update --expected-revision {}",
            shell_escape_arg(expected)
        )
    } else {
        String::new()
    };
    let arguments = format!(
        "create --name {} --domains {} --type {} --target {} --backend-mode {} --backend-protocol {} --docker-network {} --static-root {} {} {} {} {} {} {} --cert-dir {} --cert-path {} --key-path {} --nginx-options {}",
        shell_escape_arg(&request.name),
        shell_escape_arg(&domains.join(",")),
        shell_escape_arg(website_type),
        shell_escape_arg(&request.target),
        shell_escape_arg(&request.backend_mode),
        shell_escape_arg(&request.backend_protocol),
        shell_escape_arg(&request.docker_network),
        shell_escape_arg(&request.static_root),
        if request.http_enabled {
            "--http-enabled"
        } else {
            ""
        },
        if request.http_enabled {
            request
                .http_port
                .map(|port| format!("--http-port {port}"))
                .unwrap_or_default()
        } else {
            String::new()
        },
        if request.https_enabled {
            "--https-enabled"
        } else {
            ""
        },
        if request.https_enabled {
            format!("--https-port {https_port}")
        } else {
            String::new()
        },
        if request.force_config {
            "--force-config"
        } else {
            ""
        },
        update,
        shell_escape_arg(&request.cert_dir),
        shell_escape_arg(&request.cert_path),
        shell_escape_arg(&request.key_path),
        shell_escape_arg(&nginx_options),
    );
    let value = run_site_certs_helper_json_timeout(
        request.connection,
        &format!("site-certs website {arguments} --json"),
        HELPER_TIMEOUT,
        None,
    )
    .await?;
    serde_json::from_value(value)
        .map_err(|error| format!("Could not parse website result: {error}").into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteCertificateRepairRequest {
    connection: ConnectionConfig,
    websites: Vec<String>,
    expected_revisions: std::collections::BTreeMap<String, String>,
    missing_path: String,
    cert_dir: String,
    cert_path: String,
    key_path: String,
}

#[tauri::command]
pub(crate) async fn site_certs_website_repair_certificate(
    request: WebsiteCertificateRepairRequest,
) -> Result<serde_json::Value, String> {
    let arguments = format!(
        "repair-certificate --websites {} --expected-revisions {} --missing-path {} --cert-dir {} --cert-path {} --key-path {}",
        shell_escape_arg(&request.websites.join(",")),
        shell_escape_arg(&serde_json::to_string(&request.expected_revisions).map_err(|e| e.to_string())?),
        shell_escape_arg(&request.missing_path),
        shell_escape_arg(&request.cert_dir),
        shell_escape_arg(&request.cert_path),
        shell_escape_arg(&request.key_path),
    );
    run_website_value(request.connection, &arguments).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteDockerPortsRequest {
    connection: ConnectionConfig,
    container: String,
    #[serde(default)]
    docker_network: String,
}

#[tauri::command]
pub(crate) async fn site_certs_website_docker_ports(
    request: WebsiteDockerPortsRequest,
) -> Result<serde_json::Value, String> {
    let arguments = format!(
        "docker-ports --container {} --docker-network {}",
        shell_escape_arg(request.container.trim()),
        shell_escape_arg(request.docker_network.trim()),
    );
    run_website_value(request.connection, &arguments).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteBackendProbeRequest {
    connection: ConnectionConfig,
    target: String,
    #[serde(default)]
    backend_protocol: Option<String>,
    #[serde(default)]
    http_target: bool,
    #[serde(default)]
    docker_network: Option<String>,
}

#[tauri::command]
pub(crate) async fn site_certs_website_backend_probe(
    request: WebsiteBackendProbeRequest,
) -> Result<serde_json::Value, String> {
    let target = request.target.trim();
    if target.is_empty() {
        return Err("请输入后端地址".to_string());
    }
    let mode = match (request.docker_network, request.backend_protocol) {
        (Some(network), _) => format!(
            " --docker --docker-network {}",
            shell_escape_arg(network.trim())
        ),
        (None, Some(protocol)) => format!(" --backend-protocol {}", shell_escape_arg(&protocol)),
        (None, None) if request.http_target => " --http-target".to_string(),
        (None, None) => String::new(),
    };
    run_website_value(
        request.connection,
        &format!("probe --target {}{mode}", shell_escape_arg(target)),
    )
    .await
}

fn normalize_website_domains(domains: &[String]) -> Vec<String> {
    domains
        .iter()
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>()
}

#[tauri::command]
pub(crate) async fn site_certs_website_delete(request: WebsiteNameRequest) -> Result<(), String> {
    let arguments = format!("delete --name {}", shell_escape_arg(&request.name));
    let _ = run_website_value(request.connection, &arguments).await?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn site_certs_website_config_reset(
    request: WebsiteNameRequest,
) -> Result<WebsiteConfigResult, String> {
    let expected = request
        .expected_revision
        .as_deref()
        .filter(|value| !value.is_empty())
        .ok_or("请重新打开网站以读取最新配置版本")?;
    let arguments = format!(
        "config-reset --name {} --expected-revision {}",
        shell_escape_arg(&request.name),
        shell_escape_arg(expected)
    );
    let value = run_website_value(request.connection, &arguments).await?;
    serde_json::from_value(value)
        .map_err(|error| format!("Could not parse website config: {error}"))
}

async fn run_website_command(
    connection: ConnectionConfig,
    arguments: &str,
) -> Result<WebsiteListResult, String> {
    run_site_certs_helper_parsed(
        connection,
        &format!("site-certs website {arguments} --json"),
        "website list",
    )
    .await
}

async fn run_website_value(
    connection: ConnectionConfig,
    arguments: &str,
) -> Result<serde_json::Value, String> {
    run_site_certs_helper_json(
        connection,
        &format!("site-certs website {arguments} --json"),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::{WebsiteRecord, WebsiteSaveError};
    use crate::site_certs::nginx::format_nginx_config_error;

    #[test]
    fn website_response_requires_explicit_domains_and_entry_ports() {
        let mut site = serde_json::json!({
            "revision": "a", "name": "site", "domains": ["site.test"], "type": "static",
            "target": "", "staticRoot": "/srv/www", "httpEnabled": true, "httpPort": 80,
            "httpsEnabled": false, "httpsPort": 0, "configPath": "/nginx/site.conf",
            "enabled": true, "createdAt": "", "updatedAt": ""
        });
        let current: WebsiteRecord = serde_json::from_value(site.clone()).unwrap();
        let response = serde_json::to_value(current).unwrap();
        assert!(response.get("domain").is_none());
        assert!(response.get("port").is_none());
        assert!(response.get("backendMode").is_none());
        assert!(response["nginxOptions"].is_object());
        site["domain"] = serde_json::json!("site.test");
        site["port"] = serde_json::json!(443);
        for field in [
            "domains",
            "type",
            "httpEnabled",
            "httpsEnabled",
            "httpsPort",
            "revision",
        ] {
            let mut incomplete = site.clone();
            incomplete.as_object_mut().unwrap().remove(field);
            assert!(
                serde_json::from_value::<WebsiteRecord>(incomplete).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn reports_the_missing_certificate_path_from_nginx() {
        let error = "nginx config test failed: exit status 1: 2026/11/21 19:48:46 [emerg] 124#124: cannot load certificate \"/etc/certificates/example.com.crt\": BIO_new_file() failed (SSL: error:80000002:system library::No such file or directory:calling fopen(/etc/certificates/example.com.crt, r) error:10000080:BIO routines::no such file)\nnginx: configuration file /data/nginx/conf/nginx.conf test failed";
        assert_eq!(
            format_nginx_config_error(error.to_string()),
            "Nginx 配置校验失败，找不到证书文件「/etc/certificates/example.com.crt」。Nginx 会检查所有已加载的站点配置，请更新引用该路径的配置，或恢复该文件。"
        );
    }

    #[test]
    fn distinguishes_missing_private_keys_from_other_load_errors() {
        let prefix = "nginx: [emerg] cannot load certificate key \"/mnt/cert files/key.pem\": ";
        let missing = format!("{prefix}BIO routines::no such file");
        assert!(format_nginx_config_error(missing)
            .contains("找不到私钥文件「/mnt/cert files/key.pem」"));

        let invalid = format!("{prefix}PEM routines::no start line");
        assert_eq!(format_nginx_config_error(invalid.clone()), invalid);
        let unreadable = format!("{prefix}system library::Permission denied");
        assert_eq!(format_nginx_config_error(unreadable.clone()), unreadable);
    }

    #[test]
    fn returns_the_missing_path_to_the_website_save_dialog() {
        let error = "nginx: [emerg] cannot load certificate key \"/mnt/missing.key\": No such file or directory";
        assert_eq!(
            serde_json::to_value(WebsiteSaveError::from(error.to_string())).unwrap(),
            serde_json::json!({"kind": "私钥", "path": "/mnt/missing.key"}),
        );
        assert_eq!(
            serde_json::to_value(WebsiteSaveError::from("CONFIG_MODIFIED".to_string())).unwrap(),
            serde_json::json!("CONFIG_MODIFIED"),
        );
    }
}
