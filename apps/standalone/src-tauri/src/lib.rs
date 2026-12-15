//! Presence as a stand-alone app: an in-process Holochain conductor
//! (tauri-plugin-holochain) and one window. At startup no app is installed
//! and the window is bound to none (the home screen); the space commands in
//! `spaces.rs` install a space and bind the window to it.

mod files;
mod live;
mod network;
mod spaces;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let paths = tauri_plugin_holochain::app_paths(APP_NAME, env!("CARGO_PKG_AUTHORS"))
        .expect("could not set up the Presence data directory");

    let mut network = if tauri::is_dev() {
        tauri_plugin_holochain::dev_network_config(&tauri_plugin_holochain::dev_network_url!())
    } else {
        network::release_network_config()
    };
    UserNetworkConfig::apply_saved(&paths.user_network_config, &mut network);
    let network_in_use = network::NetworkInUse::of(&network);
    #[cfg(feature = "live")]
    let live_relay_url = network_in_use.relay_url.clone();
    let webview_data_dir = tauri::is_dev().then(|| dev_webview_data_dir(&paths.holochain_dir));

    tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Warn)
                .level_for("presence_standalone_lib", log::LevelFilter::Info)
                .build(),
        )
        .manage(UserNetworkConfigPath(paths.user_network_config.clone()))
        .manage(spaces::SpaceNamesFile::beside(&paths.user_network_config))
        .manage(network_in_use)
        .manage(live::LiveState::default())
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
            live::live_endpoint,
        ])
        .setup(move |app| {
            // The live media bridge. A failure to start it leaves the app
            // without the carrier: `live_endpoint` then answers null.
            #[cfg(feature = "live")]
            {
                use tauri::Manager;
                match tauri::async_runtime::block_on(live::start_bridge(&live_relay_url)) {
                    Ok((bridge, endpoint)) => {
                        *app.state::<live::LiveState>().0.lock().expect("the live state lock") = Some(endpoint);
                        app.manage(bridge);
                    }
                    Err(e) => log::error!("the live media bridge did not start: {e}"),
                }
            }
            app.listen(EVENT_SETUP_FAILED, |event| {
                log::error!("holochain setup failed: {}", event.payload());
            });
            tauri_plugin_holochain::on_ready(app.handle(), |handle| async move {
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
                window.build()?;
                Ok::<_, tauri_plugin_holochain::Error>(())
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Presence")
        .run(|app, event| {
            // The bridge's sessions close before the process ends, so a peer
            // that reads from this seat sees the end at once.
            #[cfg(feature = "live")]
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                if let Some(bridge) = app.try_state::<live::LiveBridge>().and_then(|state| state.take()) {
                    let stopped = tauri::async_runtime::block_on(live::within(live::BRIDGE_EXIT_BUDGET, bridge.stop()));
                    if stopped.is_none() {
                        log::warn!("the live media bridge did not close its sessions within {:?}", live::BRIDGE_EXIT_BUDGET);
                    }
                }
            }
            #[cfg(not(feature = "live"))]
            let _ = (app, event);
        });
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
