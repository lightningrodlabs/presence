//! The name of a seat's broadcast.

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
    fn a_broadcast_name_is_32_hex_characters_and_one_per_room_key() {
        let a = broadcast_name("room a");
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(a, broadcast_name("room a"));
        assert_ne!(a, broadcast_name("room b"));
    }
}
