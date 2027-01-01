pub(super) mod ca;
pub(super) mod certificates;
pub(super) mod nginx;
pub(super) mod nginx_sources;
pub(super) mod progress;
pub(super) mod websites;

use crate::{
    helper_transfer::{
        install_helper_with_session, run_helper_json, run_helper_json_streaming, HELPER_TIMEOUT,
    },
    models::ConnectionConfig,
    pure_ssh::{connect_cached, invalidate_cached_session_if_closed, SshConnectionParams},
};
use nginx::format_nginx_config_error;
use serde::{de::DeserializeOwned, Deserialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SiteCertsConnectionRequest {
    pub(crate) connection: ConnectionConfig,
}

async fn run_site_certs_helper_json(
    connection: ConnectionConfig,
    command: &str,
) -> Result<serde_json::Value, String> {
    run_site_certs_helper_json_timeout(connection, command, HELPER_TIMEOUT, None)
        .await
        .map_err(format_nginx_config_error)
}

async fn run_site_certs_helper_json_timeout(
    connection: ConnectionConfig,
    command: &str,
    timeout: std::time::Duration,
    stdin: Option<&str>,
) -> Result<serde_json::Value, String> {
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let result = async {
        install_helper_with_session(&session).await?;
        if stdin.is_some() {
            run_helper_json_streaming(&session, command, stdin, timeout, || false, |_| {}).await
        } else {
            run_helper_json(&session, command, timeout).await
        }
    }
    .await;
    if result.is_err() {
        invalidate_cached_session_if_closed(&params, &session).await;
    }
    result
}

async fn run_site_certs_helper_parsed<T>(
    connection: ConnectionConfig,
    command: &str,
    result_name: &str,
) -> Result<T, String>
where
    T: DeserializeOwned,
{
    run_site_certs_helper_parsed_timeout(connection, command, result_name, HELPER_TIMEOUT).await
}

async fn run_site_certs_helper_parsed_timeout<T: DeserializeOwned>(
    connection: ConnectionConfig,
    command: &str,
    result_name: &str,
    timeout: std::time::Duration,
) -> Result<T, String> {
    let value = run_site_certs_helper_json_timeout(connection, command, timeout, None)
        .await
        .map_err(format_nginx_config_error)?;
    serde_json::from_value(value).map_err(|error| format!("Could not parse {result_name}: {error}"))
}
