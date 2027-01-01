use crate::{
    helper_transfer::{run_helper_json_cached, run_helper_json_streaming, shell_escape_arg},
    models::ConnectionConfig,
    pure_ssh::{connect_cached, invalidate_cached_session_if_closed, SshConnectionParams},
};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProgramDefinition {
    name: String,
    command: String,
    working_directory: String,
    note: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum ProgramAction {
    List,
    Create {
        id: String,
        program: ProgramDefinition,
    },
    Update {
        id: String,
        program: ProgramDefinition,
    },
    Start {
        id: String,
    },
    Stop {
        id: String,
    },
    Restart {
        id: String,
    },
    Logs {
        id: String,
    },
    Delete {
        id: String,
    },
}

#[tauri::command]
pub(crate) async fn programs_action(
    connection: ConnectionConfig,
    action: ProgramAction,
) -> Result<serde_json::Value, String> {
    let params = SshConnectionParams::from(&connection);
    let timeout = match action {
        ProgramAction::List | ProgramAction::Logs { .. } => Duration::from_secs(45),
        _ => crate::helper_transfer::SERVICE_CHANGE_TIMEOUT,
    };
    let (verb, id, definition) = match &action {
        ProgramAction::List => {
            return run_helper_json_cached(&params, "programs list", timeout).await
        }
        ProgramAction::Create { id, program } => ("create", id, Some(program)),
        ProgramAction::Update { id, program } => ("update", id, Some(program)),
        ProgramAction::Start { id } => ("start", id, None),
        ProgramAction::Stop { id } => ("stop", id, None),
        ProgramAction::Restart { id } => ("restart", id, None),
        ProgramAction::Logs { id } => ("logs", id, None),
        ProgramAction::Delete { id } => ("delete", id, None),
    };
    let arguments = format!("programs {verb} {}", shell_escape_arg(id));
    let Some(definition) = definition else {
        return run_helper_json_cached(&params, &arguments, timeout).await;
    };
    // Send the command and notes over stdin, separate from the SSH command line.
    let input = serde_json::to_string(definition).map_err(|error| error.to_string())?;
    let session = connect_cached(&params).await?;
    let result = run_helper_json_streaming(
        &session,
        &arguments,
        Some(&input),
        timeout,
        || false,
        |_| {},
    )
    .await;
    invalidate_cached_session_if_closed(&params, &session).await;
    result
}
