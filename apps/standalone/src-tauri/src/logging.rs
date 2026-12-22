//! The app's log file: which modules write to it, how large it grows, and the
//! line that names the build at startup.
//!
//! The file is tauri-plugin-log's `LogDir` target: `presence.log` in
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
//! `poll_task`) doubles its wait after every poll, success or not, from 5 s
//! up to 5 min, so a long-running seat polls once per 5 minutes. The bootstrap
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

/// Size at which the active file is renamed and a new one started. A log
/// storage bound, NOT liveness.
pub const MAX_FILE_BYTES: u128 = 5_000_000;

/// Renamed files kept beside the active one. The plugin's default
/// (`KeepOne`, 40 KB) deleted the old file at each rotation, so a busy seat's
/// log held about 5 minutes. A log storage bound, NOT liveness.
pub const KEPT_FILES: usize = 3;

/// The most the logs take on disk: the active file plus `KEPT_FILES`, each at
/// most `MAX_FILE_BYTES`. 20 MB, on phones too.
pub const MAX_LOG_BYTES: u128 = MAX_FILE_BYTES * (KEPT_FILES as u128 + 1);

/// Bytes per minute the 2026-12-22 seat wrote at warn level, almost all of it
/// `kitsune2_api::transport`'s "No space handler found" error. That error is
/// kept: a level filter cannot drop one message of a module, and the same
/// module reports blocked peers and protocol violations. The debug rate of
/// `DEBUG_MODULES` was not measured when these numbers were chosen.
pub const OBSERVED_BYTES_PER_MINUTE: u128 = 4_400;

/// Minutes of log the files hold at `bytes_per_minute`.
pub fn retained_minutes(bytes_per_minute: u128) -> u128 {
    MAX_LOG_BYTES / bytes_per_minute
}

/// The build this binary is: its version, the build number the release
/// workflows set (`PRESENCE_BUILD_NUMBER`, empty for a local build), and the
/// operating system it was compiled for.
pub fn build_line() -> String {
    let build = option_env!("PRESENCE_BUILD_NUMBER").unwrap_or("");
    let build = if build.is_empty() { "local" } else { build };
    format!(
        "Presence stand-alone {} (build {build}) on {} {}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}

pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let mut builder = tauri_plugin_log::Builder::default()
        .level(LevelFilter::Warn)
        .level_for("presence_standalone_lib", LevelFilter::Info)
        .max_file_size(MAX_FILE_BYTES)
        .rotation_strategy(RotationStrategy::KeepSome(KEPT_FILES))
        .targets([
            Target::new(TargetKind::Stdout),
            Target::new(TargetKind::LogDir { file_name: None }),
        ]);
    for module in DEBUG_MODULES {
        builder = builder.level_for(module, LevelFilter::Debug);
    }
    builder.build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_files_hold_at_least_a_day_at_the_observed_rate() {
        assert!(retained_minutes(OBSERVED_BYTES_PER_MINUTE) >= 24 * 60);
    }

    #[test]
    fn the_files_hold_at_least_six_hours_at_four_times_the_observed_rate() {
        // A margin for the debug modules, whose rate was not measured.
        assert!(retained_minutes(4 * OBSERVED_BYTES_PER_MINUTE) >= 6 * 60);
    }

    #[test]
    fn the_logs_stay_bounded_on_a_phone() {
        assert!(MAX_LOG_BYTES <= 20_000_000);
    }

    #[test]
    fn the_build_line_names_version_and_os() {
        let line = build_line();
        assert!(line.contains(env!("CARGO_PKG_VERSION")));
        assert!(line.contains(std::env::consts::OS));
    }
}
