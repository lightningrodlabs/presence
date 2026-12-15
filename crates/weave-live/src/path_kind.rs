//! Whether a peer is reached on a direct path or through the relay.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathKind {
    Direct,
    Relay,
    /// No address to the peer is in use.
    Unknown,
}

/// The kind of path for the addresses in use, each as `(is_ip, is_relay)`.
/// An IP address in use means direct, with or without a relay beside it.
pub fn path_kind(active: &[(bool, bool)]) -> PathKind {
    if active.iter().any(|(is_ip, _)| *is_ip) {
        PathKind::Direct
    } else if active.iter().any(|(_, is_relay)| *is_relay) {
        PathKind::Relay
    } else {
        PathKind::Unknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_active_ip_address_is_direct_and_a_relay_alone_is_relay() {
        assert_eq!(path_kind(&[(true, false)]), PathKind::Direct);
        assert_eq!(path_kind(&[(true, false), (false, true)]), PathKind::Direct);
        assert_eq!(path_kind(&[(false, true)]), PathKind::Relay);
        assert_eq!(path_kind(&[]), PathKind::Unknown);
        assert_eq!(path_kind(&[(false, false)]), PathKind::Unknown);
    }
}
