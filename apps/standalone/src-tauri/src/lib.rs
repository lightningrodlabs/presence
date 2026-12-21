//! Presence as a stand-alone app: an in-process Holochain conductor
//! (tauri-plugin-holochain) and one window. At startup no app is installed
//! and the window is bound to none (the home screen); the space commands in
//! `spaces.rs` install a space and bind the window to it.

mod asr;
mod files;
mod logging;
mod network;
mod spaces;
mod throttling;

use std::path::{Path, PathBuf};

use tauri::Listener;
use tauri_plugin_holochain::{
    vec_to_locked, HolochainExt, HolochainPluginConfig, UserNetworkConfig,
    UserNetworkConfigPath, WindowOptions, EVENT_SETUP_FAILED,
};

/// Names the data directories (`app_paths`). Changing it orphans existing data.
const APP_NAME: &str = "presence";

/// The webview data directory of a dev instance: beside its claimed
/// `holochain-<n>` directory (`app_paths` claims one per running instance),
/// so two dev instances on one machine keep apart their `localStorage` (the
/// own name, the profile cache, the logs), which the shared identifier would
/// otherwise share. Beside, not inside, so the conductor's data root holds
/// only what the conductor writes. A release build keeps Tauri's default.
fn dev_webview_data_dir(holochain_dir: &Path) -> PathBuf {
    let mut name = holochain_dir.file_name().unwrap_or_default().to_os_string();
    name.push("-webview");
    holochain_dir.with_file_name(name)
}

/// Android gives a native library no stderr, so a panic's message is lost
/// and the app only aborts. This writes it to logcat (tag `presence`,
/// `adb logcat -s presence`) before the default hook runs.
#[cfg(target_os = "android")]
fn log_panics_to_logcat() {
    use std::ffi::{c_char, c_int, CString};
    #[link(name = "log")]
    extern "C" {
        fn __android_log_write(prio: c_int, tag: *const c_char, text: *const c_char) -> c_int;
    }
    const ANDROID_LOG_ERROR: c_int = 6;
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Ok(text) = CString::new(format!("panic: {info}").replace('\0', " ")) {
            // SAFETY: both pointers are valid NUL-terminated strings for the call.
            unsafe { __android_log_write(ANDROID_LOG_ERROR, c"presence".as_ptr(), text.as_ptr()) };
        }
        default_hook(info);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "android")]
    log_panics_to_logcat();

    let paths = tauri_plugin_holochain::app_paths(APP_NAME, env!("CARGO_PKG_AUTHORS"))
        .expect("could not set up the Presence data directory");

    let mut network = if tauri::is_dev() {
        tauri_plugin_holochain::dev_network_config(&tauri_plugin_holochain::dev_network_url!())
    } else {
        network::release_network_config()
    };
    UserNetworkConfig::apply_saved(&paths.user_network_config, &mut network);
    let network_in_use = network::NetworkInUse::of(&network);
    let webview_data_dir = tauri::is_dev().then(|| dev_webview_data_dir(&paths.holochain_dir));
    let log_file_name = tauri::is_dev().then(|| logging::dev_log_file_name(&paths.holochain_dir));
    // The background audio test's switch (throttling.rs): one launch only.
    let throttling = throttling::Throttling::take_beside(&paths.user_network_config);
    let throttling_disabled = throttling.disabled;

    let builder = tauri::Builder::default();
    // The QR scanner behind the home screen's "Scan code" (mobile only; the
    // capability is capabilities/mobile.json).
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());

    builder
        .plugin(logging::plugin(log_file_name))
        .plugin(tauri_plugin_dialog::init())
        // No injected click handler: it would send every target=_blank link
        // to `open_url`, where the scope refuses all but the issues URL, so a
        // later link would do nothing. The About dialog calls `open_url` itself.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .manage(UserNetworkConfigPath(paths.user_network_config.clone()))
        .manage(spaces::SpaceNamesFile::beside(&paths.user_network_config))
        .manage(network_in_use)
        .manage(asr::AsrState::default())
        .manage(throttling)
        .plugin(tauri_plugin_holochain::init(
            vec_to_locked(vec![]),
            HolochainPluginConfig::new(paths.holochain_dir.clone(), network),
        ))
        .invoke_handler(tauri::generate_handler![
            spaces::list_spaces,
            spaces::join_space,
            spaces::open_space,
            spaces::remove_space,
            network::network_in_use,
            files::save_text_file,
            asr::asr_models,
            asr::asr_download_model,
            asr::asr_remove_model,
            asr::asr_set_active_model,
            asr::asr_status,
            asr::asr_warm_up,
            asr::asr_unload,
            asr::asr_transcribe,
            files::save_file,
            files::can_save_files,
            logging::open_log_folder,
            throttling::background_throttling_mode,
            throttling::arm_background_throttling_off,
            throttling::restart_app,
        ])
        .setup(move |app| {
            log::info!("{}", logging::build_line(&app.package_info().version.to_string()));
            app.listen(EVENT_SETUP_FAILED, |event| {
                log::error!("holochain setup failed: {}", event.payload());
            });
            tauri_plugin_holochain::on_ready(app.handle(), move |handle| async move {
                let mut window = handle
                    .holochain()?
                    .main_window_builder(
                        spaces::MAIN_WINDOW,
                        None,
                        WindowOptions {
                            title: Some("Presence".into()),
                            ..Default::default()
                        },
                    )
                    .await?;
                if let Some(dir) = webview_data_dir {
                    window = window.data_directory(dir);
                }
                if throttling_disabled {
                    window = window.background_throttling(
                        tauri::utils::config::BackgroundThrottlingPolicy::Disabled,
                    );
                }
                window.build()?;
                Ok::<_, tauri_plugin_holochain::Error>(())
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Presence");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_dev_instance_has_its_own_webview_data_dir_beside_its_holochain_dir() {
        let root = Path::new("/cache/presence");
        let a = dev_webview_data_dir(&root.join("holochain-0"));
        let b = dev_webview_data_dir(&root.join("holochain-1"));
        assert_eq!(a, root.join("holochain-0-webview"));
        assert_eq!(b, root.join("holochain-1-webview"));
        assert_ne!(a, b);
    }
}
