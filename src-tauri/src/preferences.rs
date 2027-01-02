use crate::file_replace::LocalDownload;
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct AppPreferences {
    pub(crate) restore_workspace_on_startup: bool,
    pub(crate) notify_ai_authentication: bool,
    pub(crate) reduce_ai_confirmations: bool,
    pub(crate) allow_ai_ssh_fallback: bool,
    pub(crate) auto_confirm_synced_host_keys: bool,
    pub(crate) auto_confirm_new_ai_host_keys: bool,
    pub(crate) auto_download_updates: bool,
    pub(crate) notify_app_updates: bool,
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            restore_workspace_on_startup: true,
            notify_ai_authentication: true,
            reduce_ai_confirmations: false,
            allow_ai_ssh_fallback: false,
            auto_confirm_synced_host_keys: true,
            auto_confirm_new_ai_host_keys: false,
            auto_download_updates: true,
            notify_app_updates: true,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PreferenceChange {
    RestoreWorkspaceOnStartup(bool),
    NotifyAiAuthentication(bool),
    ReduceAiConfirmations(bool),
    AllowAiSshFallback(bool),
    AutoConfirmSyncedHostKeys(bool),
    AutoConfirmNewAiHostKeys(bool),
    AutoDownloadUpdates(bool),
    NotifyAppUpdates(bool),
}

pub(crate) struct PreferencesState {
    path: PathBuf,
}

impl PreferencesState {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub(crate) fn in_config_dir(dir: &Path) -> Self {
        Self::new(dir.join("_preferences.json"))
    }

    // MCP may reach a different desktop instance from the one that changed
    // the trust policy. Read the atomically replaced file for each decision.
    pub(crate) fn get(&self) -> AppPreferences {
        // A read failure must not silently undo a user's opt-out.
        let offline = AppPreferences {
            auto_confirm_synced_host_keys: false,
            auto_download_updates: false,
            ..AppPreferences::default()
        };
        match fs::read(&self.path) {
            // Serde also accepts positional arrays for structs. A boolean
            // without an explicit preference name must never grant consent.
            Ok(bytes) if !bytes.trim_ascii_start().starts_with(b"{") => {
                eprintln!("Could not parse app preferences: expected a JSON object");
                offline
            }
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                eprintln!("Could not parse app preferences: {error}");
                offline
            }),
            Err(error) if error.kind() == io::ErrorKind::NotFound => AppPreferences::default(),
            Err(error) => {
                eprintln!("Could not read app preferences: {error}");
                offline
            }
        }
    }

    fn save(&self, change: PreferenceChange) -> io::Result<AppPreferences> {
        use PreferenceChange::*;
        let dir = self
            .path
            .parent()
            .ok_or_else(|| io::Error::other("Missing preferences folder"))?;
        fs::create_dir_all(dir)?;
        // Serialize read-modify-write across desktop instances and MCP requests.
        let lock = fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.path.with_extension("lock"))?;
        lock.lock()?;
        let mut preferences = self.get();
        match change {
            RestoreWorkspaceOnStartup(v) => preferences.restore_workspace_on_startup = v,
            NotifyAiAuthentication(v) => preferences.notify_ai_authentication = v,
            ReduceAiConfirmations(v) => preferences.reduce_ai_confirmations = v,
            AllowAiSshFallback(v) => preferences.allow_ai_ssh_fallback = v,
            AutoConfirmSyncedHostKeys(v) => preferences.auto_confirm_synced_host_keys = v,
            AutoConfirmNewAiHostKeys(v) => preferences.auto_confirm_new_ai_host_keys = v,
            AutoDownloadUpdates(v) => preferences.auto_download_updates = v,
            NotifyAppUpdates(v) => preferences.notify_app_updates = v,
        }
        let mut staged = LocalDownload::new(&self.path)?;
        let file = staged
            .file
            .as_mut()
            .ok_or_else(|| io::Error::other("Missing temporary preferences file"))?;
        serde_json::to_writer_pretty(file, &preferences)?;
        staged.commit()?;
        Ok(preferences)
    }
}

#[tauri::command]
pub(crate) fn get_app_preferences(state: State<'_, PreferencesState>) -> AppPreferences {
    state.get()
}

#[tauri::command]
pub(crate) fn save_app_preferences(
    app: AppHandle,
    state: State<'_, PreferencesState>,
    change: PreferenceChange,
) -> Result<AppPreferences, String> {
    let preferences = state
        .save(change)
        .map_err(|error| format!("无法保存偏好设置：{error}"))?;
    // Refresh the desktop even when the change came from an approved MCP request.
    let _ = app.emit("app-preferences-changed", ());
    Ok(preferences)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_on_first_launch_but_stays_offline_if_preferences_cannot_be_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("_preferences.json");
        assert!(
            PreferencesState::new(path.clone())
                .get()
                .auto_download_updates
        );
        fs::write(&path, b"{").unwrap();
        let unreadable = PreferencesState::new(path).get();
        assert!(!unreadable.auto_download_updates);
        assert!(!unreadable.auto_confirm_synced_host_keys);
        assert!(!unreadable.auto_confirm_new_ai_host_keys);
        assert!(!unreadable.reduce_ai_confirmations);
        assert!(!unreadable.allow_ai_ssh_fallback);
        assert!(
            !PreferencesState::new(dir.path().to_owned())
                .get()
                .auto_download_updates
        );
    }

    #[test]
    fn adding_update_reminders_keeps_an_existing_opt_out() {
        let prefs: AppPreferences =
            serde_json::from_str(r#"{"autoDownloadUpdates": false}"#).unwrap();
        assert!(!prefs.auto_download_updates);
        assert!(prefs.notify_app_updates);
        assert!(prefs.auto_confirm_synced_host_keys);
        assert!(!prefs.auto_confirm_new_ai_host_keys);
        assert!(!prefs.reduce_ai_confirmations);
        assert!(!prefs.allow_ai_ssh_fallback);
    }

    #[test]
    fn prompt_preference_is_opt_in_and_does_not_affect_host_key_policy() {
        let dir = tempfile::tempdir().unwrap();
        let state = PreferencesState::in_config_dir(dir.path());
        let original = state.get();
        assert!(!original.reduce_ai_confirmations);
        let change = serde_json::from_str(r#"{"reduceAiConfirmations":true}"#).unwrap();
        state.save(change).unwrap();
        let stored = PreferencesState::in_config_dir(dir.path()).get();
        assert_eq!(
            stored,
            AppPreferences {
                reduce_ai_confirmations: true,
                ..original
            }
        );
        assert_eq!(
            serde_json::to_value(stored).unwrap()["reduceAiConfirmations"],
            true
        );
        state
            .save(PreferenceChange::ReduceAiConfirmations(false))
            .unwrap();
        assert_eq!(state.get(), original);
    }

    #[test]
    fn ssh_fallback_requires_separate_opt_in_and_preserves_existing_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let state = PreferencesState::in_config_dir(dir.path());
        fs::write(&state.path, r#"{"reduceAiConfirmations":true}"#).unwrap();
        let original = state.get();
        assert!(original.reduce_ai_confirmations);
        assert!(!original.allow_ai_ssh_fallback);
        let change = serde_json::from_str(r#"{"allowAiSshFallback":true}"#).unwrap();
        state.save(change).unwrap();
        let stored = PreferencesState::in_config_dir(dir.path()).get();
        assert_eq!(
            stored,
            AppPreferences {
                allow_ai_ssh_fallback: true,
                ..original
            }
        );
        assert_eq!(
            serde_json::to_value(stored).unwrap()["allowAiSshFallback"],
            true
        );
        state
            .save(PreferenceChange::AllowAiSshFallback(false))
            .unwrap();
        assert_eq!(state.get(), original);
    }

    #[test]
    fn desktop_instances_share_current_preferences_without_overwriting_other_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("_preferences.json");
        let desktop = PreferencesState::new(path.clone());
        let bridge = PreferencesState::new(path.clone());
        assert_eq!(desktop.get(), AppPreferences::default());
        desktop
            .save(serde_json::from_str(r#"{"autoConfirmNewAiHostKeys":true}"#).unwrap())
            .unwrap();
        assert!(bridge.get().auto_confirm_new_ai_host_keys);
        desktop
            .save(PreferenceChange::AutoConfirmNewAiHostKeys(false))
            .unwrap();
        desktop
            .save(PreferenceChange::AutoConfirmSyncedHostKeys(false))
            .unwrap();
        assert!(!bridge.get().auto_confirm_new_ai_host_keys);
        let updated = bridge
            .save(PreferenceChange::NotifyAppUpdates(false))
            .unwrap();
        assert!(!updated.auto_confirm_new_ai_host_keys);
        assert!(!updated.auto_confirm_synced_host_keys);
        assert!(!updated.notify_app_updates);
        assert_eq!(desktop.get(), updated);
        assert_eq!(PreferencesState::new(path).get(), updated);
    }
}
