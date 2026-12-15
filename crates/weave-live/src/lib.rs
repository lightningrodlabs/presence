//! One iroh-live session per room visit. See ../README.md.
mod ladder;
mod rendition;
mod types;

pub use ladder::{ladder_for, Rung};
pub use rendition::pick_rendition;
pub use types::{
    AudioBlock, Error, I420Frame, VideoConfig, AUDIO_BLOCK_SAMPLES, AUDIO_SAMPLE_RATE,
};

/// The media protocol and the iroh-live revision this build speaks. Two seats
/// use the carrier with each other only if their strings are equal.
pub const PROTOCOL: &str = "moq-lite-07+iroh-live-87e698e";
