use crate::{
    helper_transfer::shell_escape_arg,
    models::ConnectionConfig,
    pure_ssh::{
        connect_cached, exec_command_streaming, invalidate_cached_session_if_closed,
        SshConnectionParams,
    },
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::time::Duration;

pub(crate) enum ConfigTarget<'a> {
    File(&'a str),
    Crontab(&'a str),
}

#[derive(Debug, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum WriteError {
    Conflict,
    #[serde(untagged)]
    Failed(String),
}

impl From<String> for WriteError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl From<WriteError> for String {
    fn from(error: WriteError) -> Self {
        match error {
            WriteError::Conflict => "远端配置已变更，请刷新后重新应用修改".into(),
            WriteError::Failed(message) => message,
        }
    }
}

pub(crate) async fn write(
    connection: &ConnectionConfig,
    target: ConfigTarget<'_>,
    expected: &str,
    content: &str,
) -> Result<(), WriteError> {
    let (kind, name) = match target {
        ConfigTarget::File(path) => ("file", path),
        ConfigTarget::Crontab(user) => ("crontab", user),
    };
    let script = include_str!("../../helper/conditional_write.sh").replace("\r\n", "\n");
    let command = format!(
        "sh -c {} star-ssh {} {}",
        shell_escape_arg(&script),
        kind,
        shell_escape_arg(name)
    );
    let input = format!(
        "{}\n{}\n",
        STANDARD.encode(expected),
        STANDARD.encode(content)
    );
    let params = SshConnectionParams::from(connection);
    let session = connect_cached(&params).await?;
    let result = exec_command_streaming(
        &session,
        &command,
        Some(&input),
        Duration::from_secs(30),
        || false,
        |_| {},
    )
    .await;
    invalidate_cached_session_if_closed(&params, &session).await;
    let output = result?;
    match output.exit_status {
        Some(0) => Ok(()),
        Some(73) => Err(WriteError::Conflict),
        _ => Err(WriteError::Failed(if output.stderr.trim().is_empty() {
            "保存远端配置失败".into()
        } else {
            output.stderr.trim().into()
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::WriteError;

    #[test]
    fn exposes_conflicts_to_the_editor_and_preserves_ordinary_ipc_errors() {
        assert_eq!(
            serde_json::to_value(WriteError::Conflict).unwrap(),
            serde_json::json!({"kind":"conflict"})
        );
        assert_eq!(
            serde_json::to_value(WriteError::Failed("permission denied".into())).unwrap(),
            "permission denied"
        );
    }
}
