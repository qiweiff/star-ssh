mod requests;
mod stream;

use crate::{
    helper_transfer::{
        drain_helper_progress, run_helper_json_cached, run_helper_json_streaming, shell_escape_arg,
    },
    models::ConnectionConfig,
    pure_ssh::{connect_cached, invalidate_cached_session_if_closed, SshConnectionParams},
};
use requests::*;
use std::time::Duration;
pub(crate) use stream::DockerStreamState;
use tauri::{AppHandle, State};

const DOCKER_TIMEOUT: Duration = Duration::from_secs(30);
const DOCKER_LONG_TIMEOUT: Duration = Duration::from_secs(180);

#[tauri::command]
pub(crate) async fn docker_engine_status(
    connection: ConnectionConfig,
) -> Result<serde_json::Value, String> {
    run_docker_helper(connection, "docker engine-status", DOCKER_TIMEOUT).await
}

#[tauri::command]
pub(crate) async fn docker_engine_versions(
    connection: ConnectionConfig,
) -> Result<serde_json::Value, String> {
    run_docker_helper(connection, "docker engine-versions", DOCKER_TIMEOUT).await
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum EngineAction {
    Install {
        version: String,
        data_root: String,
        mirrors: Vec<String>,
        boot: bool,
    },
    Start,
    Compose,
}

#[derive(serde::Deserialize, serde::Serialize)]
pub(crate) struct EngineProgress {
    label: String,
    percent: u8,
}

#[tauri::command]
pub(crate) async fn docker_engine_apply(
    connection: ConnectionConfig,
    request: EngineAction,
    progress: tauri::ipc::Channel<EngineProgress>,
) -> Result<serde_json::Value, String> {
    let input = serde_json::to_string(&request).map_err(|e| e.to_string())?;
    if input.len() > 8192 {
        return Err("Docker 安装参数过长".into());
    }
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let mut pending = Vec::new();
    let result = run_helper_json_streaming(
        &session,
        "docker engine-apply",
        Some(&input),
        Duration::from_secs(15 * 60),
        || false,
        |bytes| {
            pending.extend_from_slice(bytes);
            for event in drain_helper_progress::<EngineProgress>(&mut pending) {
                let _ = progress.send(event);
            }
            if pending.len() > 8192 {
                pending.clear();
            }
        },
    )
    .await;
    invalidate_cached_session_if_closed(&params, &session).await;
    docker_response(result?)
}

#[tauri::command]
pub(crate) async fn docker_dashboard(
    request: DockerConnectionRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        "docker dashboard --json",
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_container_list(
    request: DockerContainerListRequest,
) -> Result<serde_json::Value, String> {
    let stats_arg = if request.include_stats {
        " --stats"
    } else {
        " --no-stats"
    };
    run_docker_helper(
        request.connection,
        &format!("docker container-list{} --json", stats_arg),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_container_inspect(
    request: DockerNameRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker container-inspect {} --json",
            shell_escape_arg(&request.name)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_container_logs(
    request: DockerContainerLogsRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker container-logs {} --tail {} --json",
            shell_escape_arg(&request.name),
            request.tail
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_container_control(
    request: DockerContainerControlRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker container-control {} --action {} --json",
            shell_escape_arg(&request.name),
            shell_escape_arg(&request.action)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_container_delete(
    request: DockerContainerDeleteRequest,
) -> Result<serde_json::Value, String> {
    let force = if request.force { " --force" } else { "" };
    run_docker_helper(
        request.connection,
        &format!(
            "docker container-delete {}{} --json",
            shell_escape_arg(&request.name),
            force
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_container_run(
    request: DockerContainerRunRequest,
) -> Result<serde_json::Value, String> {
    let container = serde_json::to_string(&request.container)
        .map_err(|error| format!("Could not encode container request: {error}"))?;
    run_docker_helper(
        request.connection,
        &format!(
            "docker container-run {} --json",
            shell_escape_arg(&container)
        ),
        DOCKER_LONG_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_image_list(
    request: DockerConnectionRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        "docker image-list --json",
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_image_delete(
    request: DockerImageRefRequest,
) -> Result<serde_json::Value, String> {
    let force = if request.force { " --force" } else { "" };
    run_docker_helper(
        request.connection,
        &format!(
            "docker image-delete {}{} --json",
            shell_escape_arg(&request.reference),
            force
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_image_prune(
    request: DockerConnectionRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        "docker image-prune --json",
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_compose_list(
    request: DockerConnectionRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        "docker compose-list --json",
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_compose_control(
    request: DockerComposeControlRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker compose-control {} --action {}{}{} --json",
            compose_files_arg(&request.config_files),
            shell_escape_arg(&request.action),
            compose_project_flag(&request.project),
            compose_service_flag(&request.service)
        ),
        DOCKER_LONG_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_compose_ps(
    request: DockerComposeFileRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker compose-ps {}{} --json",
            compose_files_arg(&request.config_files),
            compose_project_flag(&request.project)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_compose_logs(
    request: DockerComposeLogsRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker compose-logs {} --tail {}{} --json",
            compose_files_arg(&request.config_files),
            request.tail,
            compose_project_flag(&request.project)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_system_df(
    request: DockerConnectionRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        "docker system-df --json",
        DOCKER_LONG_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_prune(request: DockerPruneRequest) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker prune --kind {} --json",
            shell_escape_arg(&request.kind)
        ),
        DOCKER_LONG_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_network_list(
    request: DockerConnectionRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        "docker network-list --json",
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_network_inspect(
    request: DockerNameRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker network-inspect {} --json",
            shell_escape_arg(&request.name)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_network_create(
    request: DockerNetworkCreateRequest,
) -> Result<serde_json::Value, String> {
    let network = serde_json::to_string(&request.network)
        .map_err(|error| format!("Could not encode network request: {error}"))?;
    run_docker_helper(
        request.connection,
        &format!(
            "docker network-create {} --json",
            shell_escape_arg(&network)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_network_delete(
    request: DockerNameRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker network-delete {} --json",
            shell_escape_arg(&request.name)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_network_connect(
    request: DockerNetworkConnectRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker network-connect {} --container {} --json",
            shell_escape_arg(&request.network),
            shell_escape_arg(&request.container)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_network_disconnect(
    request: DockerNetworkConnectRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker network-disconnect {} --container {} --json",
            shell_escape_arg(&request.network),
            shell_escape_arg(&request.container)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_volume_list(
    request: DockerConnectionRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        "docker volume-list --json",
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_volume_inspect(
    request: DockerNameRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker volume-inspect {} --json",
            shell_escape_arg(&request.name)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_volume_create(
    request: DockerVolumeCreateRequest,
) -> Result<serde_json::Value, String> {
    let driver = if request.driver.trim().is_empty() {
        String::new()
    } else {
        format!(" --driver {}", shell_escape_arg(&request.driver))
    };
    run_docker_helper(
        request.connection,
        &format!(
            "docker volume-create {}{} --json",
            shell_escape_arg(&request.name),
            driver
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) async fn docker_volume_delete(
    request: DockerNameRequest,
) -> Result<serde_json::Value, String> {
    run_docker_helper(
        request.connection,
        &format!(
            "docker volume-delete {} --json",
            shell_escape_arg(&request.name)
        ),
        DOCKER_TIMEOUT,
    )
    .await
}

#[tauri::command]
pub(crate) fn docker_image_pull_start(
    app: AppHandle,
    state: State<'_, DockerStreamState>,
    request: DockerImageRefRequest,
) -> Result<String, String> {
    let command = format!("docker pull {}", shell_escape_arg(&request.reference));
    state.start(app, &request.connection, command, "docker-pull-stream")
}

#[tauri::command]
pub(crate) fn docker_image_pull_stop(
    state: State<'_, DockerStreamState>,
    stream_id: String,
) -> Result<(), String> {
    state.cancel(&stream_id);
    Ok(())
}

#[tauri::command]
pub(crate) fn docker_log_stream_start(
    app: AppHandle,
    state: State<'_, DockerStreamState>,
    request: DockerLogStreamStartRequest,
) -> Result<String, String> {
    let command = docker_log_stream_command(&request)?;
    state.start(app, &request.connection, command, "docker-log-stream")
}

#[tauri::command]
pub(crate) fn docker_log_stream_stop(
    state: State<'_, DockerStreamState>,
    stream_id: String,
) -> Result<(), String> {
    state.cancel(&stream_id);
    Ok(())
}

async fn run_docker_helper(
    connection: ConnectionConfig,
    command: &str,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let params = SshConnectionParams::from(&connection);
    let value = run_helper_json_cached(&params, command, timeout).await?;
    docker_response(value)
}

fn docker_response(value: serde_json::Value) -> Result<serde_json::Value, String> {
    if let Some(message) = value.get("error").and_then(serde_json::Value::as_str) {
        return Err(message.to_string());
    }
    Ok(value)
}

fn compose_project_flag(project: &str) -> String {
    let project = project.trim();
    if project.is_empty() {
        String::new()
    } else {
        format!(" --project {}", shell_escape_arg(project))
    }
}

fn compose_service_flag(service: &str) -> String {
    let service = service.trim();
    if service.is_empty() {
        String::new()
    } else {
        format!(" --service {}", shell_escape_arg(service))
    }
}

fn compose_files_arg(config_files: &str) -> String {
    let config_files = config_files.trim();
    if config_files.is_empty() {
        String::new()
    } else {
        shell_escape_arg(config_files)
    }
}

fn docker_log_stream_command(request: &DockerLogStreamStartRequest) -> Result<String, String> {
    let tail = request.tail.clamp(10, 5000);
    match request.kind.as_str() {
        "container" => Ok(format!(
            "docker logs --tail {} -f {}",
            tail,
            shell_escape_arg(&request.target)
        )),
        "compose" => {
            if !request.project.trim().is_empty() {
                return Ok(format!(
                    "docker compose -p {} logs --tail {} -f",
                    shell_escape_arg(&request.project),
                    tail
                ));
            }
            let files = request
                .target
                .split(',')
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|file| format!("-f {}", shell_escape_arg(file)))
                .collect::<Vec<_>>();
            if files.is_empty() {
                return Err("Compose project or config file is required".to_string());
            }
            Ok(format!(
                "docker compose {} logs --tail {} -f",
                files.join(" "),
                tail
            ))
        }
        _ => Err(format!(
            "Unsupported Docker log stream kind: {}",
            request.kind
        )),
    }
}
