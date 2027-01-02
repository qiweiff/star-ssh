//! The desktop notification plugin sends one-way messages. Use its underlying
//! Windows/Linux libraries to make a click open the request, never approve it.
#[cfg(any(windows, target_os = "linux"))]
use tauri::Emitter;
use tauri::{AppHandle, Manager, WebviewWindow};

fn valid_request(task_id: &str, title: &str, body: &str) -> bool {
    uuid::Uuid::parse_str(task_id).is_ok_and(|id| id.to_string() == task_id)
        && [title, body].iter().all(|s| {
            !s.trim().is_empty() && s.chars().count() <= 256 && !s.chars().any(char::is_control)
        })
}

#[tauri::command]
pub(crate) async fn notify_mcp_approval(
    window: WebviewWindow,
    task_id: String,
    title: String,
    body: String,
) -> Result<(), String> {
    if window.label() != "main" || !valid_request(&task_id, &title, &body) {
        return Err("Invalid approval notification".into());
    }
    if matches!(window.is_focused(), Ok(false)) {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    show(window.app_handle().clone(), task_id, title, body).await
}

#[cfg(any(windows, target_os = "linux"))]
fn open_request(app: &AppHandle, task_id: String) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            if matches!(window.is_visible(), Ok(false)) {
                let _ = window.show();
            }
            if matches!(window.is_minimized(), Ok(true)) {
                let _ = window.unminimize();
            }
            let _ = window.set_focus();
            // The webview rechecks the pending list in the active profile.
            let _ = window.emit_to("main", "mcp-approval-open", task_id);
        }
    });
}

#[cfg(windows)]
async fn show(app: AppHandle, task_id: String, title: String, body: String) -> Result<(), String> {
    use tauri_winrt_notification::Toast;
    tauri::async_runtime::spawn_blocking(move || {
        // Development builds have no Start Menu registration. Match the
        // notification plugin's WinRT fallback in that case.
        let toast = if tauri::is_dev() {
            Toast::new(Toast::POWERSHELL_APP_ID)
        } else {
            Toast::new(&app.config().identifier)
        };
        toast
            .title(&title)
            .text1(&body)
            .on_activated(move |_| {
                open_request(&app, task_id.clone());
                Ok(())
            })
            .show()
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "linux")]
async fn show(app: AppHandle, task_id: String, title: String, body: String) -> Result<(), String> {
    use notify_rust::Notification;
    use std::time::Duration;
    let handle = Notification::new()
        .appname("StarSSH")
        .auto_icon()
        .summary(&title)
        .body(&body)
        .action("default", "")
        .show_async()
        .await
        .map_err(|e| e.to_string())?;
    // Some notification daemons never signal dismissal. Stop waiting when
    // the maximum lifetime of an approval plan has elapsed.
    tauri::async_runtime::spawn(async move {
        let click = handle.wait_for_action_async(move |response| {
            if response.is_default_action() {
                open_request(&app, task_id);
            }
        });
        let _ = tokio::time::timeout(Duration::from_secs(600), click).await;
    });
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux")))]
async fn show(_: AppHandle, _: String, _: String, _: String) -> Result<(), String> {
    Err("System notifications are unavailable on this platform".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_notification_uses_a_task_id_and_bounded_single_line_text() {
        let id = uuid::Uuid::new_v4().to_string();
        assert!(valid_request(&id, "AI 操作待审批", "打开 StarSSH 查看"));
        assert!(!valid_request("starssh-0123456789ab", "Title", "Body"));
        assert!(!valid_request(&id, " ", "Body"));
        assert!(!valid_request(&id, "Title", "Body\nextra"));
        assert!(!valid_request(&id, "Title", &"x".repeat(257)));
    }
}
