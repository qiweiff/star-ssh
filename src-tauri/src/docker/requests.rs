use crate::models::ConnectionConfig;
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerConnectionRequest {
    pub(crate) connection: ConnectionConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerContainerListRequest {
    pub(crate) connection: ConnectionConfig,
    #[serde(default)]
    pub(crate) include_stats: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerNameRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerContainerLogsRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    pub(crate) tail: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerContainerControlRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    pub(crate) action: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerContainerDeleteRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) force: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerContainerRunRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) container: serde_json::Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerImageRefRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) reference: String,
    #[serde(default)]
    pub(crate) force: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerComposeControlRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) config_files: String,
    pub(crate) action: String,
    #[serde(default)]
    pub(crate) project: String,
    #[serde(default)]
    pub(crate) service: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerComposeFileRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) config_files: String,
    #[serde(default)]
    pub(crate) project: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerComposeLogsRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) config_files: String,
    pub(crate) tail: u32,
    #[serde(default)]
    pub(crate) project: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerPruneRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) kind: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerNetworkCreateRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) network: serde_json::Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerNetworkConnectRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) network: String,
    pub(crate) container: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerVolumeCreateRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) driver: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DockerLogStreamStartRequest {
    pub(crate) connection: ConnectionConfig,
    pub(crate) kind: String,
    pub(crate) target: String,
    pub(crate) tail: u32,
    #[serde(default)]
    pub(crate) project: String,
}
