//! How a session's iroh endpoint reaches other endpoints.

/// The network choices for one endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndpointPlan {
    /// The one relay the endpoint uses. `None`: no relay.
    pub relay: Option<String>,
    /// Whether the n0 address lookup runs. Never: the host announces addresses.
    pub n0_lookup: bool,
    /// Whether direct IP paths are allowed. Always.
    pub direct_paths: bool,
}

/// The plan for a host that names `relay_url`, or names none.
pub fn endpoint_plan(relay_url: Option<&str>) -> EndpointPlan {
    EndpointPlan { relay: relay_url.map(str::to_owned), n0_lookup: false, direct_paths: true }
}

/// The name of a seat's broadcast in a room: the same for every seat of the
/// room, a legal path segment, and not the room key itself.
pub fn broadcast_name(room_key: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(room_key.as_bytes())[..16].iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_plan_never_uses_the_n0_lookup_and_always_allows_direct_paths() {
        assert_eq!(
            endpoint_plan(Some("https://relay.example./")),
            EndpointPlan { relay: Some("https://relay.example./".into()), n0_lookup: false, direct_paths: true }
        );
        assert_eq!(endpoint_plan(None), EndpointPlan { relay: None, n0_lookup: false, direct_paths: true });
    }

    #[test]
    fn a_broadcast_name_is_32_hex_characters_and_one_per_room_key() {
        let a = broadcast_name("room a");
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(a, broadcast_name("room a"));
        assert_ne!(a, broadcast_name("room b"));
    }
}
