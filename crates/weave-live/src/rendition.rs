//! Which rendition a reader plays for a height limit.

/// The tallest rendition at or under `max_height`. If every rendition is
/// taller, the lowest one. `available` is `(name, height)` in any order.
pub fn pick_rendition(available: &[(String, u32)], max_height: u32) -> Option<String> {
    available
        .iter()
        .filter(|(_, h)| *h <= max_height)
        .max_by_key(|(_, h)| *h)
        .or_else(|| available.iter().min_by_key(|(_, h)| *h))
        .map(|(name, _)| name.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_tallest_rendition_at_or_under_the_limit() {
        let a = [("180p".to_string(), 180), ("360p".into(), 360), ("720p".into(), 720)];
        assert_eq!(pick_rendition(&a, 720).as_deref(), Some("720p"));
        assert_eq!(pick_rendition(&a, 400).as_deref(), Some("360p"));
        assert_eq!(pick_rendition(&a, 180).as_deref(), Some("180p"));
        assert_eq!(pick_rendition(&a, 90).as_deref(), Some("180p"));
        assert_eq!(pick_rendition(&[], 720), None);
    }
}
