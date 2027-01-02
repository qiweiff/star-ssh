use tauri::{
    ipc::Invoke, Emitter, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

pub(crate) const LABEL: &str = "preferences";
const SHOW_APPEARANCE: &str = "preferences-show-appearance";

fn preferences_url(appearance: Option<bool>) -> WebviewUrl {
    let path = if appearance == Some(true) {
        "index.html?window=preferences&section=appearance"
    } else {
        "index.html?window=preferences"
    };
    WebviewUrl::App(path.into())
}

// Plugin permissions are declared in capabilities/. Custom commands also need
// an explicit boundary so settings cannot call SSH or exit the application.
fn can_invoke(label: &str, command: &str) -> bool {
    label == "main"
        || (label == LABEL
            && matches!(
                command,
                "get_app_preferences" | "save_app_preferences" | "app_store_catalog"
            ))
}

pub(crate) fn restrict_commands<R: Runtime>(
    handler: impl Fn(Invoke<R>) -> bool,
) -> impl Fn(Invoke<R>) -> bool {
    move |invoke| {
        can_invoke(
            invoke.message.webview_ref().label(),
            invoke.message.command(),
        ) && handler(invoke)
    }
}

// Creating a WebView from a synchronous command can deadlock on Windows.
#[tauri::command]
pub(crate) async fn open_preferences_window<R: Runtime>(
    window: WebviewWindow<R>,
    title: String,
    appearance: Option<bool>,
) -> tauri::Result<()> {
    // Concurrent clicks and desktop.open requests must share one creation.
    static OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _opening = OPENING.lock().await;
    if let Some(settings) = window.get_webview_window(LABEL) {
        if settings.is_minimized()? {
            settings.unminimize()?;
        } else if !settings.is_visible()? {
            settings.show()?;
        }
        if appearance == Some(true) {
            settings.emit_to(LABEL, SHOW_APPEARANCE, ())?;
        }
        return settings.set_focus();
    }

    let settings = WebviewWindowBuilder::new(&window, LABEL, preferences_url(appearance))
        .title(title)
        .inner_size(840.0, 620.0)
        .min_inner_size(560.0, 400.0)
        .center()
        .decorations(false)
        .visible(false)
        .background_color(tauri::window::Color(25, 28, 32, 255))
        .build()?;
    // Keep the opening lock until the frontend has attached the appearance
    // listener and rendered. Otherwise a rapid second request can be lost.
    super::show_when_ready(settings).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use tauri::Listener;

    #[test]
    fn only_explicit_appearance_requests_change_the_initial_section() {
        let default_url = WebviewUrl::App("index.html?window=preferences".into());
        assert_eq!(preferences_url(None), default_url);
        assert_eq!(preferences_url(Some(false)), default_url);
        assert_eq!(
            preferences_url(Some(true)),
            WebviewUrl::App("index.html?window=preferences&section=appearance".into())
        );
    }

    #[test]
    fn only_main_can_manage_connections_open_settings_or_exit() {
        for command in ["ssh_connect", "open_preferences_window", "force_exit_app"] {
            assert!(can_invoke("main", command));
            assert!(!can_invoke(LABEL, command));
        }
        for command in [
            "get_app_preferences",
            "save_app_preferences",
            "app_store_catalog",
        ] {
            assert!(can_invoke(LABEL, command));
            assert!(!can_invoke("unknown", command));
        }
    }

    #[tokio::test]
    async fn appearance_during_startup_targets_only_the_ready_settings_window() {
        let app = tauri::test::mock_app();
        let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        let events = Arc::new(AtomicUsize::new(0));
        main.listen(SHOW_APPEARANCE, |_| {
            panic!("appearance event leaked to main")
        });
        let (first, second, ()) = tokio::join!(
            biased;
            open_preferences_window(main.clone(), "Preferences".into(), None),
            open_preferences_window(main.clone(), "Preferences".into(), Some(true)),
            async {
                let settings = app.get_webview_window(LABEL).unwrap();
                let received = events.clone();
                settings.listen(SHOW_APPEARANCE, move |_| {
                    received.fetch_add(1, Ordering::Relaxed);
                });
                app.emit("workbench-ready", "#191c20").unwrap();
            }
        );
        first.unwrap();
        second.unwrap();
        open_preferences_window(main, "Preferences".into(), Some(false))
            .await
            .unwrap();
        assert_eq!(events.load(Ordering::Relaxed), 1);
        assert_eq!(app.webview_windows().len(), 2);
    }
}
