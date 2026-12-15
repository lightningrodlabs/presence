//! The live media bridge (`crates/weave-live-bridge`): a WebSocket server on
//! this machine through which the page publishes and reads iroh-live media.
//! Built only with the cargo feature `live`. The command `live_endpoint`
//! exists in every build, so the page asks the same question of each: a build
//! without the feature answers `null`, and the host then has no `liveMedia`
//! (`ui/src/host/standalone-host.ts`).

use std::sync::Mutex;

use serde::Serialize;
use tauri::State;

/// Where the page reaches the bridge, and the token its first message carries.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct LiveEndpoint {
    pub url: String,
    pub token: String,
}

/// Managed state: the endpoint of the bridge this app started, if any.
#[derive(Default)]
pub struct LiveState(pub Mutex<Option<LiveEndpoint>>);

/// The bridge's relay: the conductor's relay URL, or none if it is empty.
#[cfg_attr(not(feature = "live"), allow(dead_code))]
pub fn bridge_relay(relay_url: &str) -> Option<String> {
    let relay_url = relay_url.trim();
    (!relay_url.is_empty()).then(|| relay_url.to_string())
}

#[tauri::command]
pub fn live_endpoint(state: State<'_, LiveState>) -> Option<LiveEndpoint> {
    state.0.lock().ok().and_then(|endpoint| endpoint.clone())
}

/// Managed state that keeps the bridge running for the life of the app.
#[cfg(feature = "live")]
pub struct LiveBridge(#[allow(dead_code)] pub weave_live_bridge::Bridge);

/// Starts the bridge on the relay the conductor uses.
#[cfg(feature = "live")]
pub async fn start_bridge(relay_url: &str) -> std::io::Result<(LiveBridge, LiveEndpoint)> {
    let bridge = weave_live_bridge::Bridge::start(weave_live_bridge::BridgeConfig {
        relay_url: bridge_relay(relay_url),
    })
    .await?;
    let endpoint = LiveEndpoint { url: bridge.url(), token: bridge.token() };
    Ok((LiveBridge(bridge), endpoint))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bridge_relay_is_the_conductors_or_none_if_that_is_empty() {
        for (relay_url, expected) in [
            ("", None),
            ("   ", None),
            ("https://bootstrap-relay.moss.social./", Some("https://bootstrap-relay.moss.social./")),
            ("http://192.168.1.5:8888", Some("http://192.168.1.5:8888")),
        ] {
            assert_eq!(bridge_relay(relay_url).as_deref(), expected, "{relay_url:?}");
        }
    }

    #[cfg(feature = "live")]
    #[test]
    fn a_started_bridge_names_a_socket_on_this_machine_and_a_token() {
        let (_bridge, endpoint) = tauri::async_runtime::block_on(start_bridge("")).unwrap();
        assert!(endpoint.url.starts_with("ws://127.0.0.1:"), "{}", endpoint.url);
        assert_eq!(endpoint.token.len(), 64);
    }
}
