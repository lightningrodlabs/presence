//! The app's log file: which modules write to it, how large it grows, and the
//! line that names the build at startup.
//!
//! The file is tauri-plugin-log's `LogDir` target: `Presence.log` (the product name; observed 2026-12-22 on Linux) in
//! `~/Library/Logs/<identifier>` (macOS, iOS), `$XDG_DATA_HOME/<identifier>/logs`
//! (Linux), `%LocalAppData%\<identifier>\logs` (Windows), and the app's private
//! `files/logs` (Android). Holochain and kitsune2 log through `tracing`. No
//! tracing subscriber is installed in this process, so `tracing`'s `log`
//! feature hands every event to this logger with the event's module path as
//! its target. `level_for` matches a target by prefix.
//!
//! Why the debug modules: on 2026-12-22 a seat that had been up for 2.5 h
//! found each new peer 2 to 5 minutes late, in 5-minute steps, and the log
//! could not say why. kitsune2's bootstrap poll (`core_bootstrap.rs`,
//! `poll_task`, at the rev pinned on 2026-12-22) doubles its wait after every
//! poll, success or not, from 5 s up to 5 min, so a long-running seat polls
//! once per 5 minutes; the room owner expects the kitsune2 fork's change for
//! the Moss fork tag after `mdns.17` to address it, and these lines show
//! whether it did. The bootstrap
//! client logs each poll and put at debug ("Getting agent infos from bootstrap
//! server", "Putting agent info to bootstrap server"); `core_bootstrap` logs
//! failed polls and puts; `core_hello` logs each hello exchange and why one
//! was not opened. Those three modules are raised to debug; the rest of the
//! process stays at warn.

use log::LevelFilter;
use tauri_plugin_log::{RotationStrategy, Target, TargetKind};

/// Modules raised to debug. Prefixes of `tracing` targets (module paths).
pub const DEBUG_MODULES: [&str; 3] = [
    "kitsune2_bootstrap_client",
    "kitsune2_core::factories::core_bootstrap",
    "kitsune2_core::factories::core_hello",
];

/// Size at which the active file is renamed and a new one started, and the
/// renamed files kept beside it. A log storage bound, NOT liveness. The
/// plugin's default (40 KB, `KeepOne`) deleted the old file at each
/// rotation, so a busy seat's log held about 5 minutes.
///
/// Desktop: 4 MB and one kept file, 8 MB at most. Phones: 1 MB and one kept
/// file, 2 MB at most, because storage there is scarcer and the user cannot
/// see what the app keeps (the room owner's decision of 2026-12-22).
#[cfg(desktop)]
pub const MAX_FILE_BYTES: u128 = 4_000_000;
#[cfg(mobile)]
pub const MAX_FILE_BYTES: u128 = 1_000_000;

/// Renamed files kept beside the active one (`KeepSome`). A log storage
/// bound, NOT liveness.
pub const KEPT_FILES: usize = 1;

/// The most the logs take on disk: the active file plus `KEPT_FILES`, each at
/// most `MAX_FILE_BYTES`.
pub const MAX_LOG_BYTES: u128 = MAX_FILE_BYTES * (KEPT_FILES as u128 + 1);

/// Bytes per minute the 2026-12-22 seat wrote at warn level, almost all of it
/// `kitsune2_api::transport`'s "No space handler found" error. That error is
/// kept: a level filter cannot drop one message of a module, and the same
/// module reports blocked peers and protocol violations. The debug rate of
/// `DEBUG_MODULES` was not measured when these numbers were chosen.
pub const OBSERVED_BYTES_PER_MINUTE: u128 = 4_400;

/// Minutes of log `total_bytes` hold at `bytes_per_minute`.
pub fn retained_minutes_for(total_bytes: u128, bytes_per_minute: u128) -> u128 {
    total_bytes / bytes_per_minute
}

/// Opens the folder that holds the log files in the system's file manager,
/// so the user can attach a file to a report. Desktop only: a phone has no
/// file manager this can open; `can_save_files` (`files.rs`) is the page's
/// gate for both.
#[tauri::command]
pub fn open_log_folder<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    #[cfg(mobile)]
    {
        let _ = app;
        Err("there is no log folder to open on this device".into())
    }
    #[cfg(desktop)]
    {
        use tauri::Manager;
        use tauri_plugin_opener::OpenerExt;
        let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
        app.opener()
            .open_path(dir.to_string_lossy(), None::<&str>)
            .map_err(|e| e.to_string())
    }
}

/// The build this binary is: its version (`version`, the app's version
/// from `tauri.conf.json`, which reads `ui/package.json`; the crate itself
/// is versioned 0.0.0), the build number the release workflows set
/// (`PRESENCE_BUILD_NUMBER`, empty for a local build), and the operating
/// system it was compiled for.
pub fn build_line(version: &str) -> String {
    let build = option_env!("PRESENCE_BUILD_NUMBER").unwrap_or("");
    let build = if build.is_empty() { "local" } else { build };
    format!(
        "Presence stand-alone {version} (build {build}) on {} {}",
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

/// The log file name of a dev instance: `presence-` plus its claimed
/// `holochain-<n>` directory's name, so two dev instances on one machine
/// write two files (the log directory is per app identifier, which they
/// share). A release build uses the plugin's default, the product name (`Presence.log`).
pub fn dev_log_file_name(holochain_dir: &std::path::Path) -> String {
    format!(
        "presence-{}",
        holochain_dir.file_name().unwrap_or_default().to_string_lossy()
    )
}

/// `file_name`: `None` for the product name (`Presence.log`), or a dev
/// instance's own name (`dev_log_file_name`).
pub fn plugin<R: tauri::Runtime>(file_name: Option<String>) -> tauri::plugin::TauriPlugin<R> {
    let mut builder = tauri_plugin_log::Builder::default()
        .level(LevelFilter::Warn)
        .level_for("presence_standalone_lib", LevelFilter::Info)
        .max_file_size(MAX_FILE_BYTES)
        .rotation_strategy(RotationStrategy::KeepSome(KEPT_FILES))
        .targets([
            Target::new(TargetKind::Stdout),
            Target::new(TargetKind::LogDir { file_name }),
        ]);
    for module in DEBUG_MODULES {
        builder = builder.level_for(module, LevelFilter::Debug);
    }
    builder.build()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Each test reads the constants this build uses, so changing them
    // fails the test of that platform. Only the desktop one runs in CI.
    #[cfg(desktop)]
    #[test]
    fn desktop_logs_hold_a_day_at_the_observed_rate_and_stay_under_10_mb() {
        assert!(retained_minutes_for(MAX_LOG_BYTES, OBSERVED_BYTES_PER_MINUTE) >= 24 * 60);
        assert!(MAX_LOG_BYTES <= 10_000_000);
    }

    #[cfg(mobile)]
    #[test]
    fn phone_logs_hold_six_hours_at_the_observed_rate_and_stay_under_3_mb() {
        assert!(retained_minutes_for(MAX_LOG_BYTES, OBSERVED_BYTES_PER_MINUTE) >= 6 * 60);
        assert!(MAX_LOG_BYTES <= 3_000_000);
    }

    #[test]
    fn this_build_uses_its_platform_bound() {
        #[cfg(desktop)]
        assert_eq!(MAX_LOG_BYTES, 8_000_000);
        #[cfg(mobile)]
        assert_eq!(MAX_LOG_BYTES, 2_000_000);
    }

    #[test]
    fn each_dev_instance_logs_to_its_own_file() {
        let a = dev_log_file_name(std::path::Path::new("/d/presence/holochain-1"));
        let b = dev_log_file_name(std::path::Path::new("/d/presence/holochain-2"));
        assert_eq!(a, "presence-holochain-1");
        assert_ne!(a, b);
    }

    #[test]
    fn the_build_line_names_version_and_os() {
        let line = build_line("0.17.7");
        assert!(line.starts_with("Presence stand-alone 0.17.7 (build "));
        assert!(line.contains(std::env::consts::OS));
    }
}
