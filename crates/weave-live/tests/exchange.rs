mod common;
use weave_live::{Error, Session, SessionConfig, VideoConfig};

#[tokio::test]
async fn two_sessions_in_one_process_have_different_endpoint_ids() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    assert_ne!(a.endpoint_id(), b.endpoint_id());
    assert_eq!(a.endpoint_id().len(), 64);
    assert!(!a.origin().direct_addrs.is_empty());
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn a_bad_relay_url_is_a_bind_error() {
    let r = Session::open(SessionConfig {
        room_key: "r".into(),
        relay_url: Some("not a url".into()),
        video: VideoConfig { width: 320, height: 180, fps: 15 },
    })
    .await;
    assert!(matches!(r, Err(Error::Bind(_))));
}

use weave_live::SubscriptionState;

#[tokio::test]
async fn b_receives_the_video_and_audio_that_a_pushes() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (states, frames, audio) = common::collect(&mut sub, 6000).await;
    assert!(matches!(states.first(), Some(SubscriptionState::Connecting)), "{states:?}");
    assert!(states.iter().any(|s| matches!(s, SubscriptionState::Connected)), "{states:?}");
    assert!(frames.len() >= 45, "got {}", frames.len());
    assert!(frames.iter().all(|f| (f.width, f.height) == (320, 180) && f.data.len() == 320 * 180 * 3 / 2));
    assert!(audio >= 100, "got {audio}");
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn a_frame_of_the_wrong_size_is_refused() {
    let a = common::open("room", 320, 180, 15).await;
    a.set_publishing(false, true).await.unwrap();
    assert!(matches!(
        a.push_video(common::pattern(640, 360, 0)),
        Err(Error::FrameSize { expected: (320, 180), got: (640, 360) })
    ));
    let mut bad = common::tone(0);
    bad.samples.truncate(100);
    assert!(matches!(a.push_audio(bad), Err(Error::AudioBlockSize { got: 100 })));
    a.close().await;
}

#[tokio::test]
async fn nothing_is_published_until_set_publishing_and_nothing_works_after_close() {
    let a = common::open("room", 320, 180, 15).await;
    assert!(a.push_video(common::pattern(320, 180, 0)).is_ok());
    a.close().await;
    assert!(matches!(a.push_video(common::pattern(320, 180, 0)), Err(Error::Closed)));
    assert!(matches!(a.push_audio(common::tone(0)), Err(Error::Closed)));
    assert!(matches!(a.set_publishing(true, true).await, Err(Error::Closed)));
}

#[tokio::test]
async fn video_off_stops_frames_and_keeps_audio() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (_, frames, _) = common::collect(&mut sub, 4000).await;
    assert!(!frames.is_empty(), "video flows before it is turned off");
    a.set_publishing(true, false).await.unwrap();
    common::collect(&mut sub, 1000).await;
    let (_, frames, audio) = common::collect(&mut sub, 3000).await;
    assert_eq!(frames.len(), 0);
    assert!(audio >= 50, "got {audio}");
    pump.abort();
    a.close().await;
    b.close().await;
}
