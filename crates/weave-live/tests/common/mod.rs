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

use std::time::{Duration, SystemTime, UNIX_EPOCH};
use weave_live::{AudioBlock, I420Frame, Subscription, SubscriptionEvent, SubscriptionState};

fn now_micros() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_micros() as u64
}

/// A valid I420 frame with a pattern that moves with `n`.
pub fn pattern(width: u32, height: u32, n: u64) -> I420Frame {
    let (w, h) = (width as usize, height as usize);
    let mut data = vec![128u8; w * h * 3 / 2];
    for y in 0..h {
        for x in 0..w {
            data[y * w + x] = if ((x as u64 + n * 8) / 32) % 2 == 0 { 220 } else { 30 };
        }
    }
    I420Frame { width, height, data, capture_micros: now_micros() }
}

/// 20 ms of a 440 Hz tone.
pub fn tone(n: u64) -> AudioBlock {
    let samples = (0..960u64)
        .map(|k| ((n * 960 + k) as f32 / 48_000.0 * 440.0 * std::f32::consts::TAU).sin() * 0.2)
        .collect();
    AudioBlock { samples, capture_micros: now_micros() }
}

/// Pushes video at `fps` and audio every 20 ms until aborted.
pub fn pump(session: &Session, width: u32, height: u32, fps: u32) -> tokio::task::JoinHandle<()> {
    let session = session.clone();
    tokio::spawn(async move {
        let start = tokio::time::Instant::now();
        let (mut v, mut a) = (0u64, 0u64);
        loop {
            let t = start.elapsed().as_secs_f64();
            while (v as f64) < t * fps as f64 {
                let _ = session.push_video(pattern(width, height, v));
                v += 1;
            }
            while (a as f64) < t * 50.0 {
                let _ = session.push_audio(tone(a));
                a += 1;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
}

/// Reads events for `for_ms`. Returns the states, the frames and the audio block count.
pub async fn collect(
    sub: &mut Subscription,
    for_ms: u64,
) -> (Vec<SubscriptionState>, Vec<I420Frame>, usize) {
    let (mut states, mut frames, mut audio) = (vec![], vec![], 0);
    let end = tokio::time::Instant::now() + Duration::from_millis(for_ms);
    while let Ok(Some(event)) = tokio::time::timeout_at(end, sub.next()).await {
        match event {
            SubscriptionEvent::State(s) => states.push(s),
            SubscriptionEvent::Video(f) => frames.push(f),
            SubscriptionEvent::Audio(_) => audio += 1,
        }
    }
    (states, frames, audio)
}
