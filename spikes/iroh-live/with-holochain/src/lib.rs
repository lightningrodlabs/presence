//! Presence as a stand-alone app: an in-process Holochain conductor
//! (tauri-plugin-holochain) and one window. At startup no app is installed
//! and the window is bound to none (the home screen); the space commands in
//! `spaces.rs` install a space and bind the window to it.

mod files;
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

    // Spike: ILSPIKE_RELEASE_NET=1 runs a dev build on the release network.
    let mut network = if tauri::is_dev() && std::env::var_os("ILSPIKE_RELEASE_NET").is_none() {
        tauri_plugin_holochain::dev_network_config(&tauri_plugin_holochain::dev_network_url!())
    } else {
        network::release_network_config()
    };
    UserNetworkConfig::apply_saved(&paths.user_network_config, &mut network);
    let network_in_use = network::NetworkInUse::of(&network);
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
        ])
        .setup(|app| {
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
                // Spike: join a space so that kitsune2 binds its iroh endpoint,
                // then bind a second endpoint for iroh-live in this process.
                match spaces::join_space(
                    handle.clone(),
                    "presence-ilspike".into(),
                    "ilspike-seed".into(),
                    None,
                    "spike".into(),
                )
                .await
                {
                    Ok(_) => eprintln!("ILSPIKE space joined"),
                    Err(_) => eprintln!("ILSPIKE space join failed"),
                }
                // Spike: print the conductor's own transport stats every 10 s,
                // to show kitsune2 traffic on the iroh version in this binary.
                let stats_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                        let Ok(runtime) = stats_handle.holochain().and_then(|p| p.try_runtime()) else { continue };
                        match runtime.dump_network_stats().await {
                            Ok(stats) => eprintln!("ILSPIKE net {stats:?}"),
                            Err(e) => eprintln!("ILSPIKE net failed: {e}"),
                        }
                    }
                });
                tauri::async_runtime::spawn(async {
                    if let Err(e) = ilspike_publish().await {
                        eprintln!("ILSPIKE publish failed: {e}");
                    }
                });
                Ok::<_, tauri_plugin_holochain::Error>(())
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Presence");
}

/// Spike: an iroh-live endpoint and node beside the conductor. Never returns.
async fn ilspike_publish() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use iroh_live::{layout::LiveLayout, media::MediaSpec, EndpointConfig, Node};
    let endpoint = EndpointConfig::default().bind().await?;
    eprintln!("ILSPIKE sockets {:?}", endpoint.bound_sockets());
    let layout = LiveLayout::default();
    let node = Node::new(endpoint.clone(), layout.config());
    let _router = node.mount(iroh::protocol::Router::builder(endpoint)).spawn();
    let broadcast: iroh_live::media::LocalBroadcast = layout.publish(&node, "hello")?;
    broadcast.set_media(MediaSpec::test()).await?;
    eprintln!("ILSPIKE_TICKET={}", layout.ticket(node.id(), "hello")?);
    std::future::pending::<()>().await;
    Ok(())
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
