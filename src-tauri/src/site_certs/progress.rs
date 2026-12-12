use crate::{
    helper_transfer::{install_helper_with_session, run_helper_json_streaming},
    models::ConnectionConfig,
    pure_ssh::{
        connect_cached, exec_command, invalidate_cached_session_if_closed, SshConnectionParams,
    },
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Emitter, State};

const ACME_PROGRESS_PREFIX: &str = "starssh-progress:";

#[derive(Default)]
pub(crate) struct CertIssueState {
    tasks: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl CertIssueState {
    pub(super) fn register(&self, task_id: Option<&str>) -> Arc<AtomicBool> {
        let cancelled = Arc::new(AtomicBool::new(false));
        if let Some(task_id) = task_id {
            if let Ok(mut tasks) = self.tasks.lock() {
                tasks.insert(task_id.to_string(), Arc::clone(&cancelled));
            }
        }
        cancelled
    }

    pub(super) fn finish(&self, task_id: Option<&str>) {
        if let (Some(task_id), Ok(mut tasks)) = (task_id, self.tasks.lock()) {
            tasks.remove(task_id);
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SiteCertsProgressEvent {
    pub(crate) task_id: String,
    pub(crate) step: String,
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) detail: String,
}

#[tauri::command]
pub(crate) fn site_certs_issue_cancel(
    state: State<'_, CertIssueState>,
    task_id: String,
) -> Result<bool, String> {
    let tasks = state
        .tasks
        .lock()
        .map_err(|_| "Certificate issue state is unavailable".to_string())?;
    let Some(cancelled) = tasks.get(&task_id) else {
        return Ok(false);
    };
    cancelled.store(true, Ordering::Relaxed);
    Ok(true)
}

pub(super) async fn run_cert_remote_command_progress<T>(
    app: AppHandle,
    connection: ConnectionConfig,
    arguments: &str,
    stdin: Option<&str>,
    task_id: Option<String>,
    cancelled: Arc<AtomicBool>,
    timeout: std::time::Duration,
) -> Result<T, String>
where
    T: DeserializeOwned,
{
    let command = format!("site-certs cert {arguments} --json");
    let params = SshConnectionParams::from(&connection);
    let session = connect_cached(&params).await?;
    let result = async {
        if let Some(task_id) = task_id.as_deref() {
            emit_cert_progress(
                &app,
                task_id,
                "starting",
                "开始申请证书",
                "正在检查并连接远端 helper",
            );
        }
        install_helper_with_session(&session).await?;
        if let Some(task_id) = task_id.as_deref() {
            emit_cert_progress(
                &app,
                task_id,
                "starting",
                "开始申请证书",
                "远端 helper 已就绪，正在启动申请命令",
            );
        }
        let mut pending = Vec::new();
        let mut on_stderr = |chunk: &[u8]| {
            if let Some(id) = task_id.as_deref() {
                pending.extend_from_slice(chunk);
                for event in drain_progress_lines(&mut pending) {
                    emit_cert_progress(&app, id, &event.step, &event.title, &event.detail);
                }
            }
        };
        let value = run_helper_json_streaming(
            &session,
            &command,
            stdin,
            timeout,
            || cancelled.load(Ordering::Relaxed),
            &mut on_stderr,
        )
        .await?;
        on_stderr(b"\n");
        serde_json::from_value(value)
            .map_err(|error| format!("Could not parse cert result: {error}"))
    }
    .await;
    if result.is_err() {
        if arguments.starts_with("issue-public ") {
            let _ = exec_command(
                &session,
                "pkill -TERM -f '/var/lib/star-ssh/star-ssh-helper site-certs cert issue-public' >/dev/null 2>&1 || true",
                std::time::Duration::from_secs(5),
            )
            .await;
        }
        invalidate_cached_session_if_closed(&params, &session).await;
    }
    result.map_err(|error| {
        if error == "Remote command cancelled" {
            "Certificate issue cancelled".to_string()
        } else {
            error
        }
    })
}

fn emit_cert_progress(app: &AppHandle, task_id: &str, step: &str, title: &str, detail: &str) {
    let _ = app.emit(
        "site-certs-progress",
        SiteCertsProgressEvent {
            task_id: task_id.to_string(),
            step: step.to_string(),
            title: title.to_string(),
            detail: detail.to_string(),
        },
    );
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
struct HelperProgressLine {
    step: String,
    title: String,
    #[serde(default)]
    detail: String,
}

fn drain_progress_lines(buffer: &mut Vec<u8>) -> Vec<HelperProgressLine> {
    // SSH packets may split a UTF-8 character. Decode only complete lines.
    let Some(end) = buffer.iter().rposition(|byte| *byte == b'\n') else {
        return Vec::new();
    };
    let events = buffer[..end]
        .split(|byte| *byte == b'\n')
        .filter_map(|line| {
            std::str::from_utf8(line)
                .ok()?
                .trim()
                .strip_prefix(ACME_PROGRESS_PREFIX)
        })
        .filter_map(|payload| serde_json::from_str(payload).ok())
        .collect();
    buffer.drain(..=end);
    events
}

#[cfg(test)]
mod progress_line_tests {
    use super::{drain_progress_lines, HelperProgressLine};

    #[test]
    fn parses_complete_progress_lines_and_keeps_a_partial_line() {
        let mut buffer = "starssh-progress:{\"step\":\"create-order\",\"title\":\"创建证书订单\",\"detail\":\"example.org\"}\nstarssh-progress:{\"step\":\"wait-auth\"".as_bytes().to_vec();
        let events = drain_progress_lines(&mut buffer);
        assert_eq!(
            events,
            vec![HelperProgressLine {
                step: "create-order".to_string(),
                title: "创建证书订单".to_string(),
                detail: "example.org".to_string(),
            }]
        );
        assert_eq!(buffer, b"starssh-progress:{\"step\":\"wait-auth\"");
    }

    #[test]
    fn ignores_plain_stderr_and_keeps_progress_lines() {
        let mut buffer =
            "some warning\nstarssh-progress:{\"step\":\"save\",\"title\":\"保存并部署证书\"}\n"
                .as_bytes()
                .to_vec();
        let events = drain_progress_lines(&mut buffer);
        assert_eq!(events[0].step, "save");
        assert!(buffer.is_empty());
    }
    #[test]
    fn preserves_split_utf8_characters() {
        let line = "starssh-progress:{\"step\":\"save\",\"title\":\"保存\"}\n";
        let split = line.find('保').unwrap() + 1;
        let mut buffer = line.as_bytes()[..split].to_vec();
        assert!(drain_progress_lines(&mut buffer).is_empty());
        buffer.extend_from_slice(&line.as_bytes()[split..]);
        assert_eq!(drain_progress_lines(&mut buffer)[0].title, "保存");
    }
}
