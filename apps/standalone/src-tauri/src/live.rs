//! The live media bridge (`crates/weave-live-bridge`): a WebSocket server on
//! this machine through which the page publishes and reads iroh-live media.
//! Built only with the cargo feature `live`. The command `live_endpoint`
//! exists in every build, so the page asks the same question of each: a build
//! without the feature answers `null`, and the host then has no `liveMedia`
//! (`ui/src/host/standalone-host.ts`).

use std::sync::Mutex;

use serde::Serialize;
use tauri::State;

/// How long the app waits at exit for the bridge to close its sessions. An
/// exit budget so that a close that hangs cannot hang the app. Not a liveness
/// threshold.
#[cfg_attr(not(feature = "live"), allow(dead_code))]
pub const BRIDGE_EXIT_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);

/// The output of `work`, or `None` if it did not finish within `budget`.
#[cfg_attr(not(feature = "live"), allow(dead_code))]
pub async fn within<F: std::future::Future>(budget: std::time::Duration, work: F) -> Option<F::Output> {
    tokio::time::timeout(budget, work).await.ok()
}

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

/// Managed state that keeps the bridge running for the life of the app. The
/// app takes it out at exit and stops it (`lib.rs`, `RunEvent::Exit`).
#[cfg(feature = "live")]
pub struct LiveBridge(Mutex<Option<weave_live_bridge::Bridge>>);

#[cfg(feature = "live")]
impl LiveBridge {
    pub fn new(bridge: weave_live_bridge::Bridge) -> LiveBridge {
        LiveBridge(Mutex::new(Some(bridge)))
    }

    /// The bridge, once. A second call answers `None`.
    pub fn take(&self) -> Option<weave_live_bridge::Bridge> {
        self.0.lock().ok().and_then(|mut bridge| bridge.take())
    }
}

/// Starts the bridge on the relay the conductor uses.
#[cfg(feature = "live")]
pub async fn start_bridge(relay_url: &str) -> std::io::Result<(LiveBridge, LiveEndpoint)> {
    let bridge = weave_live_bridge::Bridge::start(weave_live_bridge::BridgeConfig {
        relay_url: bridge_relay(relay_url),
    })
    .await?;
    let endpoint = LiveEndpoint { url: bridge.url(), token: bridge.token() };
    Ok((LiveBridge::new(bridge), endpoint))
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

    #[test]
    fn work_that_outlasts_its_budget_is_cut_off_and_work_within_it_is_kept() {
        tauri::async_runtime::block_on(async {
            let short = std::time::Duration::from_millis(20);
            assert_eq!(within(short, async { 7 }).await, Some(7));
            assert_eq!(within(short, std::future::pending::<()>()).await, None);
        });
    }

    #[cfg(feature = "live")]
    #[test]
    fn a_started_bridge_names_a_socket_on_this_machine_and_a_token() {
        let (_bridge, endpoint) = tauri::async_runtime::block_on(start_bridge("")).unwrap();
        assert!(endpoint.url.starts_with("ws://127.0.0.1:"), "{}", endpoint.url);
        assert_eq!(endpoint.token.len(), 64);
    }

    #[cfg(feature = "live")]
    #[test]
    fn the_bridge_comes_out_of_its_state_once_and_stops() {
        tauri::async_runtime::block_on(async {
            let (state, _) = start_bridge("").await.unwrap();
            let bridge = state.take().expect("the first take answers the bridge");
            assert!(state.take().is_none());
            bridge.stop().await;
        });
    }
}
