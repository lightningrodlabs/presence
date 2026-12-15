//! Who can read a session's broadcast.
use std::collections::BTreeSet;

/// What one replacement of the audience changed.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AudienceChange {
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

/// The endpoint ids that can read a broadcast. Empty at first: nobody reads.
#[derive(Debug, Clone, Default)]
pub struct Audience {
    ids: BTreeSet<String>,
}

impl Audience {
    pub fn new() -> Self {
        Self::default()
    }

    /// Makes `ids` the whole audience and reports the difference, each list sorted.
    pub fn replace(&mut self, ids: &[String]) -> AudienceChange {
        let next: BTreeSet<String> = ids.iter().cloned().collect();
        let change = AudienceChange {
            added: next.difference(&self.ids).cloned().collect(),
            removed: self.ids.difference(&next).cloned().collect(),
        };
        self.ids = next;
        change
    }

    pub fn allows(&self, id: &str) -> bool {
        self.ids.contains(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replace_reports_exactly_what_changed() {
        let mut a = Audience::new();
        assert!(!a.allows("x"));
        let c = a.replace(&["x".into(), "y".into()]);
        assert_eq!((c.added, c.removed), (vec!["x".to_string(), "y".into()], vec![]));
        assert!(a.allows("x") && a.allows("y") && !a.allows("z"));
        let c = a.replace(&["y".into(), "z".into()]);
        assert_eq!((c.added, c.removed), (vec!["z".to_string()], vec!["x".to_string()]));
        let c = a.replace(&["y".into(), "z".into(), "z".into()]);
        assert!(c.added.is_empty() && c.removed.is_empty());
    }
}
