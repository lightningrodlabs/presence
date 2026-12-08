//! Presence as a stand-alone app: an in-process Holochain conductor
//! (tauri-plugin-holochain) and one window. At startup no app is installed
//! and the window is bound to none (the home screen); the space commands in
//! `spaces.rs` install a space and bind the window to it.

mod network;
mod spaces;

use tauri::Listener;
use tauri_plugin_holochain::{
    vec_to_locked, HolochainExt, HolochainPluginConfig, NetworkConfig, UserNetworkConfig,
    UserNetworkConfigPath, WindowOptions, EVENT_SETUP_FAILED,
};

/// Names the data directories (`app_paths`). Changing it orphans existing data.
const APP_NAME: &str = "presence";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let paths = tauri_plugin_holochain::app_paths(APP_NAME, env!("CARGO_PKG_AUTHORS"))
        .expect("could not set up the Presence data directory");

    let mut network = if tauri::is_dev() {
        tauri_plugin_holochain::dev_network_config(&tauri_plugin_holochain::dev_network_url!())
    } else {
        NetworkConfig::default()
    };
    UserNetworkConfig::apply_saved(&paths.user_network_config, &mut network);
    let network_in_use = network::NetworkInUse::of(&network);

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
        ])
        .setup(|app| {
            app.listen(EVENT_SETUP_FAILED, |event| {
                log::error!("holochain setup failed: {}", event.payload());
            });
            tauri_plugin_holochain::on_ready(app.handle(), |handle| async move {
                handle
                    .holochain()?
                    .main_window_builder(
                        spaces::MAIN_WINDOW,
                        None,
                        WindowOptions {
                            title: Some("Presence".into()),
                            ..Default::default()
                        },
                    )
                    .await?
                    .build()?;
                Ok::<_, tauri_plugin_holochain::Error>(())
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Presence");
}
