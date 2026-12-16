//! The bootstrap and relay URLs the conductor was started with.
//!
//! `lib.rs` builds the network config (the dev network under `tauri dev`,
//! else `release_network_config`) and applies the user's saved settings on
//! top. The
//! plugin's own commands report only the saved settings and the defaults,
//! so a page that compares share codes against them would see the public
//! URLs on a dev seat. `network_in_use` reports what the conductor got.

use serde::Serialize;
use tauri::State;
use tauri_plugin_holochain::NetworkConfig;

/// The release build's bootstrap server: Moss's production default, the
/// first of `PRODUCTION_BOOTSTRAP_URLS` in Moss's `src/main/cli/cli.ts`
/// (read 2026-12-08). A share code from a production Moss group carries it,
/// and the page refuses a code for another bootstrap server.
pub const RELEASE_BOOTSTRAP_URL: &str = "https://bootstrap-relay.moss.social";
/// The release build's iroh relay: the first of Moss's
/// `PRODUCTION_RELAY_URLS` (same file). The trailing-dot FQDN is the iroh
/// relay URL convention.
pub const RELEASE_RELAY_URL: &str = "https://bootstrap-relay.moss.social./";

/// The network config of a release build: Holochain's defaults with Moss's
/// production bootstrap server and relay. The user's saved network config
/// still overrides it (`lib.rs`).
pub fn release_network_config() -> NetworkConfig {
    let mut network = NetworkConfig::default();
    // The URL type comes from the plugin's config; deserializing names it
    // without a direct dependency on its crate.
    network.bootstrap_url = serde_json::from_value(serde_json::json!(RELEASE_BOOTSTRAP_URL))
        .expect("RELEASE_BOOTSTRAP_URL parses");
    network.relay_url = serde_json::from_value(serde_json::json!(RELEASE_RELAY_URL))
        .expect("RELEASE_RELAY_URL parses");
    network
}

/// Managed state, set once at startup from the config the conductor is given.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct NetworkInUse {
    pub bootstrap_url: String,
    pub relay_url: String,
}

impl NetworkInUse {
    pub fn of(network: &NetworkConfig) -> Self {
        Self {
            bootstrap_url: network.bootstrap_url.to_string(),
            relay_url: network.relay_url.to_string(),
        }
    }
}

#[tauri::command]
pub fn network_in_use(state: State<'_, NetworkInUse>) -> NetworkInUse {
    state.inner().clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_the_urls_of_the_config_it_was_given() {
        let mut network = NetworkConfig::default();
        // The URL type comes from the plugin's config; deserializing names it
        // without a direct dependency on its crate.
        network.bootstrap_url = serde_json::from_value(serde_json::json!("http://192.168.1.5:8888")).unwrap();
        network.relay_url = serde_json::from_value(serde_json::json!("http://192.168.1.5:8889")).unwrap();
        let in_use = NetworkInUse::of(&network);
        assert_eq!(in_use.bootstrap_url, network.bootstrap_url.to_string());
        assert_eq!(in_use.relay_url, network.relay_url.to_string());
        assert_ne!(in_use.bootstrap_url, NetworkConfig::default().bootstrap_url.to_string());
    }

    #[test]
    fn the_release_network_is_moss_production_bootstrap_and_relay() {
        let in_use = NetworkInUse::of(&release_network_config());
        assert_eq!(in_use.bootstrap_url, "https://bootstrap-relay.moss.social/");
        assert_eq!(in_use.relay_url, "https://bootstrap-relay.moss.social./");
        // Only the two URLs differ from Holochain's defaults.
        let mut expected = NetworkConfig::default();
        expected.bootstrap_url = release_network_config().bootstrap_url;
        expected.relay_url = release_network_config().relay_url;
        assert_eq!(
            serde_json::to_value(&release_network_config()).unwrap(),
            serde_json::to_value(&expected).unwrap()
        );
    }

    #[test]
    fn serializes_snake_case_for_the_page() {
        let in_use = NetworkInUse {
            bootstrap_url: "https://b/".into(),
            relay_url: "https://r/".into(),
        };
        assert_eq!(
            serde_json::to_value(&in_use).unwrap(),
            serde_json::json!({ "bootstrap_url": "https://b/", "relay_url": "https://r/" })
        );
    }
}
