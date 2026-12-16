//! One iroh-live session per room visit. See ../README.md.
mod audience;
mod endpoint_plan;
mod ladder;
mod path_kind;
mod reblock;
mod rendition;
mod session;
mod subscription;
mod types;

pub use ladder::{ladder_for, Rung};
pub use audience::{Audience, AudienceChange};
pub use endpoint_plan::broadcast_name;
pub use path_kind::{path_kind, PathKind};
pub use rendition::pick_rendition;
pub use session::{PublishStats, Session, JOIN_INTERVAL};
pub use subscription::{
    Subscription, SubscriptionEvent, SubscriptionState, SubscriptionStats, PLAYOUT_DELAY_MAX, PLAYOUT_DELAY_MIN,
};
pub use types::{
    AudioBlock, Error, I420Frame, Origin, SessionConfig, VideoConfig, AUDIO_BLOCK_SAMPLES, AUDIO_SAMPLE_RATE,
};

/// The media protocol and the iroh-live revision this build speaks. Two seats
/// use the carrier with each other only if their strings are equal.
pub const PROTOCOL: &str = "moq-lite-07+iroh-live-87e698e";

#[cfg(test)]
mod tests {
    #[test]
    fn protocol_names_the_pinned_revision() {
        let manifest = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml")).unwrap();
        let line = manifest.lines().find(|l| l.starts_with("iroh-live = ")).expect("the iroh-live dependency");
        let rev = line.split("rev = \"").nth(1).and_then(|r| r.split('"').next()).expect("a pinned rev");
        assert_eq!(super::PROTOCOL, format!("moq-lite-07+iroh-live-{}", &rev[..7]));
    }
}
