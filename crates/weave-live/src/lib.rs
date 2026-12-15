//! One iroh-live session per room visit. See ../README.md.
mod audience;
mod endpoint_plan;
mod ladder;
mod path_kind;
mod rendition;
mod session;
mod subscription;
mod types;

pub use ladder::{ladder_for, Rung};
pub use audience::{Audience, AudienceChange};
pub use endpoint_plan::{broadcast_name, endpoint_plan, EndpointPlan};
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
