use crate::file_replace::LocalDownload;
use serde::{Deserialize, Serialize};
use std::{fs, io, path::PathBuf, sync::Mutex};
use tauri::State;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct AppPreferences {
    pub(crate) restore_workspace_on_startup: bool,
    pub(crate) notify_ai_authentication: bool,
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            restore_workspace_on_startup: true,
            notify_ai_authentication: true,
        }
    }
}

pub(crate) struct PreferencesState {
    path: PathBuf,
    values: Mutex<AppPreferences>,
}

impl PreferencesState {
    pub(crate) fn load(path: PathBuf) -> Self {
        let values = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                eprintln!("Could not parse app preferences: {error}");
                AppPreferences::default()
            }),
            Err(error) => {
                if error.kind() != io::ErrorKind::NotFound {
                    eprintln!("Could not read app preferences: {error}");
                }
                AppPreferences::default()
            }
        };
        Self {
            path,
            values: Mutex::new(values),
        }
    }

    pub(crate) fn get(&self) -> AppPreferences {
        *self
            .values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn save(&self, preferences: AppPreferences) -> Result<(), String> {
        let mut current = self.values.lock().map_err(|error| error.to_string())?;
        self.write(preferences)
            .map_err(|error| format!("无法保存偏好设置：{error}"))?;
        *current = preferences;
        Ok(())
    }

    fn write(&self, preferences: AppPreferences) -> io::Result<()> {
        let dir = self
            .path
            .parent()
            .ok_or_else(|| io::Error::other("Missing preferences folder"))?;
        fs::create_dir_all(dir)?;
        let mut staged = LocalDownload::new(&self.path)?;
        let file = staged
            .file
            .as_mut()
            .ok_or_else(|| io::Error::other("Missing temporary preferences file"))?;
        serde_json::to_writer_pretty(file, &preferences)?;
        staged.commit()
    }
}

#[tauri::command]
pub(crate) fn get_app_preferences(state: State<'_, PreferencesState>) -> AppPreferences {
    state.get()
}

#[tauri::command]
pub(crate) fn save_app_preferences(
    state: State<'_, PreferencesState>,
    preferences: AppPreferences,
) -> Result<(), String> {
    state.save(preferences)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_defaults_and_persists_both_preferences() {
        let dir =
            std::env::temp_dir().join(format!("starssh-preferences-{}", uuid::Uuid::new_v4()));
        let path = dir.join("_preferences.json");
        let state = PreferencesState::load(path.clone());
        assert_eq!(state.get(), AppPreferences::default());
        let next = AppPreferences {
            restore_workspace_on_startup: false,
            notify_ai_authentication: false,
        };
        state.save(next).unwrap();
        assert_eq!(state.get(), next);
        assert_eq!(PreferencesState::load(path.clone()).get(), next);
        state.save(AppPreferences::default()).unwrap();
        assert_eq!(
            PreferencesState::load(path.clone()).get(),
            AppPreferences::default()
        );
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
