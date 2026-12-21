//! A field probe's switch, not a product setting: whether the next launch
//! builds the window with WebKit's background throttling off
//! (`BackgroundThrottlingPolicy::Disabled`). The About dialog's background
//! audio test (`ui/src/standalone/background-audio-test.ts`) runs once in
//! each mode, so one build answers both.
//!
//! The switch is a flag file beside the user network configuration. A launch
//! reads it and removes it, so the mode lasts for one launch and the app can
//! never stay in it.
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, State};

const FLAG_FILE: &str = "background-throttling-off-next-launch";

pub struct Throttling {
    /// What this launch's window was built with.
    pub disabled: bool,
    flag: PathBuf,
}

impl Throttling {
    /// Reads the flag beside `sibling` and removes it.
    pub fn take_beside(sibling: &Path) -> Self {
        let flag = sibling.with_file_name(FLAG_FILE);
        let disabled = flag.exists();
        if disabled {
            let _ = fs::remove_file(&flag);
        }
        Self { disabled, flag }
    }
}

#[derive(Serialize)]
pub struct ThrottlingMode {
    disabled: bool,
    /// Only WebKit on Apple platforms has the policy (macOS 14, iOS 17).
    supported: bool,
}

#[tauri::command]
pub fn background_throttling_mode(state: State<'_, Throttling>) -> ThrottlingMode {
    ThrottlingMode {
        disabled: state.disabled,
        supported: cfg!(any(target_os = "macos", target_os = "ios")),
    }
}

/// The next launch, and only that one, runs with background throttling off.
#[tauri::command]
pub fn arm_background_throttling_off(state: State<'_, Throttling>) -> Result<(), String> {
    fs::write(&state.flag, b"1").map_err(|e| e.to_string())
}

/// Restarts the app on desktop. Returns false where the user must close and
/// reopen it (Android and iOS).
#[tauri::command]
pub fn restart_app(app: AppHandle) -> bool {
    #[cfg(desktop)]
    app.restart();
    #[cfg(not(desktop))]
    {
        let _ = app;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_flag_lasts_for_one_launch() {
        let dir = std::env::temp_dir().join(format!("presence-throttling-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let sibling = dir.join("network.json");
        let first = Throttling::take_beside(&sibling);
        assert!(!first.disabled);
        fs::write(&first.flag, b"1").unwrap();
        assert!(Throttling::take_beside(&sibling).disabled);
        assert!(!Throttling::take_beside(&sibling).disabled);
        let _ = fs::remove_dir_all(&dir);
    }
}
