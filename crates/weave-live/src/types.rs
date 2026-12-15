//! Plain data that crosses the crate's boundary.

/// One raw video frame, I420 without row padding: `width * height * 3 / 2` bytes.
#[derive(Debug, Clone, PartialEq)]
pub struct I420Frame {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
    /// Wall-clock capture time in microseconds since the Unix epoch.
    pub capture_micros: u64,
}

/// 20 ms of 48 kHz mono sound: [`AUDIO_BLOCK_SAMPLES`] samples.
#[derive(Debug, Clone, PartialEq)]
pub struct AudioBlock {
    pub samples: Vec<f32>,
    pub capture_micros: u64,
}

pub const AUDIO_BLOCK_SAMPLES: usize = 960;
pub const AUDIO_SAMPLE_RATE: u32 = 48_000;

/// The size and rate of the frames a session pushes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

/// What a host gives to open a session.
#[derive(Debug, Clone)]
pub struct SessionConfig {
    /// Names the room. Seats with the same key read each other's broadcasts.
    pub room_key: String,
    /// The one iroh relay to use, as the Holochain network configuration names it.
    pub relay_url: Option<String>,
    pub video: VideoConfig,
}

/// A seat whose broadcast can be read, as that seat announces itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Origin {
    pub endpoint_id: String,
    pub relay_url: Option<String>,
    pub direct_addrs: Vec<std::net::SocketAddr>,
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the session is closed")]
    Closed,
    #[error("the frame is {got:?} and the session publishes {expected:?}")]
    FrameSize { expected: (u32, u32), got: (u32, u32) },
    #[error("the audio block has {got} samples, not 960")]
    AudioBlockSize { got: usize },
    #[error("could not bind the endpoint: {0}")]
    Bind(String),
    #[error("could not publish: {0}")]
    Publish(String),
    #[error("could not subscribe: {0}")]
    Subscribe(String),
    #[error("not an endpoint id: {0}")]
    BadId(String),
}
