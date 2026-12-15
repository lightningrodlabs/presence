#![allow(dead_code)]
use weave_live::{Session, SessionConfig, VideoConfig};

/// A session with no relay: the tests reach each other on direct addresses.
pub async fn open(room: &str, width: u32, height: u32, fps: u32) -> Session {
    Session::open(SessionConfig {
        room_key: room.into(),
        relay_url: None,
        video: VideoConfig { width, height, fps },
    })
    .await
    .expect("the session opens")
}
