use crate::{
    models::{
        FileChmodRequest, FileCopyRequest, FileCreateRequest, FileDeleteRequest,
        FileDownloadRequest, FileListRequest, FilePathRequest, FileRenameRequest,
        FileTransferProgress, FileUploadRequest, FileWriteRequest, RemoteFileList,
        RemoteFilePermissions, RemoteFileTextContent, RemoteFileTextProbe,
    },
    sftp_files,
};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Emitter, State};

const TEXT_PROBE_BYTES: usize = 8192;

#[derive(Default)]
pub(crate) struct FileTransferState {
    tasks: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl FileTransferState {
    fn register(&self, task_id: Option<&str>) -> Arc<AtomicBool> {
        let cancelled = Arc::new(AtomicBool::new(false));
        if let Some(task_id) = task_id {
            if let Ok(mut tasks) = self.tasks.lock() {
                tasks.insert(task_id.to_string(), Arc::clone(&cancelled));
            }
        }
        cancelled
    }

    fn finish(&self, task_id: Option<&str>) {
        if let (Some(task_id), Ok(mut tasks)) = (task_id, self.tasks.lock()) {
            tasks.remove(task_id);
        }
    }
}

#[tauri::command]
pub(crate) fn file_transfer_cancel(
    state: State<'_, FileTransferState>,
    task_id: String,
) -> Result<bool, String> {
    let tasks = state
        .tasks
        .lock()
        .map_err(|_| "Transfer state is unavailable".to_string())?;
    let Some(cancelled) = tasks.get(&task_id) else {
        return Ok(false);
    };
    cancelled.store(true, Ordering::Relaxed);
    Ok(true)
}

#[tauri::command]
pub(crate) async fn file_list(request: FileListRequest) -> Result<RemoteFileList, String> {
    run_file_task(move || sftp_files::file_list(&request.connection, &request.path)).await
}

#[tauri::command]
pub(crate) async fn file_read(request: FilePathRequest) -> Result<String, String> {
    run_file_task(move || {
        let data = sftp_files::file_read(&request.connection, &request.path)?;
        Ok(String::from_utf8_lossy(&data).to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_probe_text(
    request: FilePathRequest,
) -> Result<RemoteFileTextProbe, String> {
    run_file_task(move || {
        let data =
            sftp_files::file_read_prefix(&request.connection, &request.path, TEXT_PROBE_BYTES)?;
        Ok(probe_text_bytes(&data, true))
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_open_text(
    request: FilePathRequest,
) -> Result<RemoteFileTextContent, String> {
    run_file_task(move || {
        let data = sftp_files::file_read(&request.connection, &request.path)?;
        let probe = probe_text_bytes(&data, false);
        if !probe.is_text {
            return Ok(RemoteFileTextContent {
                is_text: false,
                reason: probe.reason,
                content: String::new(),
            });
        }

        Ok(RemoteFileTextContent {
            is_text: true,
            reason: None,
            content: String::from_utf8_lossy(&data).to_string(),
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_write(
    request: FileWriteRequest,
) -> Result<(), crate::conditional_write::WriteError> {
    if let Some(expected) = request.expected_content {
        return crate::conditional_write::write(
            &request.connection,
            crate::conditional_write::ConfigTarget::File(&request.path),
            &expected,
            &request.content,
        )
        .await;
    }
    run_file_task(move || {
        sftp_files::file_write(
            &request.connection,
            &request.path,
            request.content.as_bytes(),
        )
    })
    .await
    .map_err(Into::into)
}

#[tauri::command]
pub(crate) async fn file_create(request: FileCreateRequest) -> Result<(), String> {
    run_file_task(move || {
        sftp_files::file_create(&request.connection, &request.path, request.is_directory)
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_rename(request: FileRenameRequest) -> Result<Option<String>, String> {
    run_file_task(move || {
        sftp_files::file_rename(
            &request.connection,
            &request.old_path,
            &request.new_path,
            request.overwrite,
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_copy(request: FileCopyRequest) -> Result<(), String> {
    run_file_task(move || {
        sftp_files::file_copy(
            &request.connection,
            &request.source_path,
            &request.target_path,
            request.overwrite,
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_permissions(
    request: FilePathRequest,
) -> Result<RemoteFilePermissions, String> {
    run_file_task(move || sftp_files::file_permissions(&request.connection, &request.path)).await
}

#[tauri::command]
pub(crate) async fn file_chmod(request: FileChmodRequest) -> Result<(), String> {
    run_file_task(move || sftp_files::file_chmod(&request)).await
}

#[tauri::command]
pub(crate) async fn file_delete(request: FileDeleteRequest) -> Result<(), String> {
    run_file_task(move || {
        sftp_files::file_delete(&request.connection, &request.path, request.is_directory)
    })
    .await
}

#[tauri::command]
pub(crate) async fn file_download(
    app: AppHandle,
    state: State<'_, FileTransferState>,
    request: FileDownloadRequest,
) -> Result<(), String> {
    let task_id = request.task_id.clone();
    let cancelled = state.register(task_id.as_deref());
    let result =
        tauri::async_runtime::spawn_blocking(crate::management::bind_blocking(move || {
            let progress_task_id = request.task_id.clone();
            let cancellation = Arc::clone(&cancelled);
            sftp_files::file_download(
                &request.connection,
                &request.remote_path,
                &request.local_path,
                move |transferred_bytes, total_bytes, phase| {
                    emit_transfer_progress(
                        &app,
                        progress_task_id.as_deref(),
                        transferred_bytes,
                        total_bytes,
                        phase,
                    );
                },
                move || cancellation.load(Ordering::Relaxed),
            )
        }))
        .await
        .map_err(|error| format!("Could not run download task: {error}"))?;
    state.finish(task_id.as_deref());
    result
}

#[tauri::command]
pub(crate) async fn file_upload(
    app: AppHandle,
    state: State<'_, FileTransferState>,
    request: FileUploadRequest,
) -> Result<(), String> {
    let task_id = request.task_id.clone();
    let cancelled = state.register(task_id.as_deref());
    let result =
        tauri::async_runtime::spawn_blocking(crate::management::bind_blocking(move || {
            let progress_task_id = request.task_id.clone();
            let cancellation = Arc::clone(&cancelled);
            sftp_files::file_upload(
                &request.connection,
                &request.local_path,
                &request.remote_path,
                move |transferred_bytes, total_bytes, phase| {
                    emit_transfer_progress(
                        &app,
                        progress_task_id.as_deref(),
                        transferred_bytes,
                        total_bytes,
                        phase,
                    );
                },
                move || cancellation.load(Ordering::Relaxed),
            )
        }))
        .await
        .map_err(|error| format!("Could not run upload task: {error}"))?;
    state.finish(task_id.as_deref());
    result
}

fn emit_transfer_progress(
    app: &AppHandle,
    task_id: Option<&str>,
    transferred_bytes: u64,
    total_bytes: u64,
    phase: &str,
) {
    let Some(task_id) = task_id else {
        return;
    };
    let _ = app.emit(
        "file-transfer-progress",
        FileTransferProgress {
            task_id: task_id.to_string(),
            transferred_bytes,
            total_bytes,
            phase: phase.to_string(),
        },
    );
}

async fn run_file_task<T>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String>
where
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(crate::management::bind_blocking(task))
        .await
        .map_err(|error| format!("Could not run file task: {error}"))?
}

fn probe_text_bytes(data: &[u8], allow_incomplete_utf8_suffix: bool) -> RemoteFileTextProbe {
    if data.is_empty() {
        return RemoteFileTextProbe {
            is_text: true,
            reason: None,
        };
    }

    if data.contains(&0) {
        return RemoteFileTextProbe {
            is_text: false,
            reason: Some("文件包含二进制空字节".to_string()),
        };
    }

    if !is_valid_utf8_sample(data, allow_incomplete_utf8_suffix) {
        return RemoteFileTextProbe {
            is_text: false,
            reason: Some("文件不是有效的 UTF-8 文本".to_string()),
        };
    }

    let control_count = data
        .iter()
        .filter(|byte| {
            let byte = **byte;
            byte < 0x20 && !matches!(byte, b'\n' | b'\r' | b'\t' | 0x08 | 0x0c | 0x1b)
        })
        .count();

    if control_count * 100 > data.len() * 10 {
        return RemoteFileTextProbe {
            is_text: false,
            reason: Some("文件包含过多控制字符".to_string()),
        };
    }

    RemoteFileTextProbe {
        is_text: true,
        reason: None,
    }
}

fn is_valid_utf8_sample(data: &[u8], allow_incomplete_suffix: bool) -> bool {
    match std::str::from_utf8(data) {
        Ok(_) => true,
        Err(error) => allow_incomplete_suffix && error.error_len().is_none(),
    }
}

#[cfg(test)]
mod tests {
    use super::probe_text_bytes;

    #[test]
    fn accepts_valid_utf8_text() {
        assert!(probe_text_bytes("日志内容\n".as_bytes(), false).is_text);
    }

    #[test]
    fn accepts_a_multibyte_character_truncated_at_the_probe_boundary() {
        let mut data = vec![b'a'; 8190];
        data.extend_from_slice("中".as_bytes());
        assert!(probe_text_bytes(&data[..8192], true).is_text);
    }

    #[test]
    fn rejects_an_incomplete_utf8_suffix_when_the_sample_is_the_whole_file() {
        let truncated = &"日志".as_bytes()[..5];
        assert!(!probe_text_bytes(truncated, false).is_text);
    }

    #[test]
    fn rejects_invalid_utf8_inside_the_sample() {
        assert!(!probe_text_bytes(b"valid\xfftext", true).is_text);
    }

    #[test]
    fn rejects_null_bytes() {
        assert!(!probe_text_bytes(b"text\0more", true).is_text);
    }
}
