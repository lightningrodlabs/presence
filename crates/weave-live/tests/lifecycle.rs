mod common;
use std::time::Duration;
use weave_live::{Origin, SubscriptionState};

#[tokio::test]
async fn a_stalled_reader_loses_media_and_does_not_get_it_late() {
    let (a, b, pump) = common::pair(320, 180).await;
    let mut sub = b.subscribe(a.origin(), 180);
    common::until(&mut sub, |s| !s.frames.is_empty() && s.audio > 0).await;

    tokio::time::sleep(Duration::from_secs(3)).await;
    let (_, _, audio) = common::collect(&mut sub, 1000).await;
    // One second of audio is 50 blocks, and the queue holds 8 more.
    assert!(audio <= 62, "late audio was delivered: {audio} blocks in 1 s");
    let stats = sub.stats().await;
    assert!(stats.video_frames_dropped > 0, "video is dropped while the reader stalls");
    assert!(stats.audio_blocks_dropped > 0, "audio is dropped while the reader stalls");
    pump.abort();
    a.close().await;
    b.close().await;
}

/// Pin: `Connected` needs the origin to have published at least once.
#[tokio::test]
async fn nothing_arrives_before_the_origin_publishes() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (states, frames, audio) = common::collect(&mut sub, 3000).await;
    assert_eq!(states, [SubscriptionState::Connecting]);
    assert_eq!((frames.len(), audio), (0, 0));

    a.set_publishing(true, true).await.unwrap();
    let seen = common::until(&mut sub, |s| !s.frames.is_empty()).await;
    assert_eq!(seen.states, [SubscriptionState::Connected]);
    pump.abort();
    a.close().await;
    b.close().await;
}

/// Pin: a reader that waits outside the audience starts when it is admitted.
#[tokio::test]
async fn a_reader_admitted_after_it_subscribed_reads() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (states, frames, _) = common::collect(&mut sub, 2000).await;
    assert_eq!((states, frames.len()), (vec![SubscriptionState::Connecting], 0));
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let seen = common::until(&mut sub, |s| !s.frames.is_empty()).await;
    assert_eq!(seen.states, [SubscriptionState::Connected]);
    pump.abort();
    a.close().await;
    b.close().await;
}

/// Pin: removal from the audience ends the subscription. A new one is needed.
#[tokio::test]
async fn a_reader_removed_and_admitted_again_needs_a_new_subscription() {
    let (a, b, pump) = common::pair(320, 180).await;
    let mut sub = b.subscribe(a.origin(), 180);
    common::until(&mut sub, |s| !s.frames.is_empty()).await;

    a.set_audience(&[]).unwrap();
    common::until(&mut sub, |s| s.failed()).await;
    assert!(sub.next().await.is_none(), "the stream ends after Failed");

    a.set_audience(&[b.endpoint_id()]).unwrap();
    let mut again = b.subscribe(a.origin(), 180);
    common::until(&mut again, |s| s.connected() && !s.frames.is_empty()).await;
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn close_ends_the_stream_with_closed() {
    let (a, b, pump) = common::pair(320, 180).await;
    let mut sub = b.subscribe(a.origin(), 180);
    common::until(&mut sub, |s| s.connected()).await;
    sub.close();
    common::until(&mut sub, |s| s.states.last() == Some(&SubscriptionState::Closed)).await;
    assert!(sub.next().await.is_none());
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn the_origin_closing_fails_the_subscription_once() {
    let (a, b, pump) = common::pair(320, 180).await;
    let mut sub = b.subscribe(a.origin(), 180);
    common::until(&mut sub, |s| s.connected()).await;
    pump.abort();
    a.close().await;
    let seen = common::until(&mut sub, |s| s.failed()).await;
    assert_eq!(seen.states.len(), 1, "{:?}", seen.states);
    assert!(sub.next().await.is_none());
    b.close().await;
}

#[tokio::test]
async fn a_subscription_that_cannot_start_fails_and_ends() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    let mut bad = b.subscribe(Origin { endpoint_id: "garbage".into(), ..a.origin() }, 180);
    let seen = common::until(&mut bad, |s| s.failed()).await;
    assert_eq!(seen.states.len(), 2, "{:?}", seen.states);
    assert_eq!(seen.states[0], SubscriptionState::Connecting);
    assert!(bad.next().await.is_none());

    b.close().await;
    let mut late = b.subscribe(a.origin(), 180);
    let seen = common::until(&mut late, |s| s.failed()).await;
    assert_eq!(
        seen.states,
        [
            SubscriptionState::Connecting,
            SubscriptionState::Failed { reason: "the session is closed".into() }
        ]
    );
    a.close().await;
}

#[tokio::test]
async fn an_origin_that_names_another_relay_is_refused() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    let origin = Origin { relay_url: Some("https://example.invalid./".into()), ..a.origin() };
    let mut sub = b.subscribe(origin, 180);
    let seen = common::until(&mut sub, |s| s.failed()).await;
    assert_eq!(
        seen.states,
        [
            SubscriptionState::Connecting,
            SubscriptionState::Failed { reason: "the origin names another relay".into() }
        ]
    );
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn a_dropped_session_closes_like_a_closed_one() {
    let (a, b, pump) = common::pair(320, 180).await;
    b.set_publishing(true, true).await.unwrap();
    b.set_audience(&[a.endpoint_id()]).unwrap();
    let mut reads_a = b.subscribe(a.origin(), 180);
    // a's own subscription stays alive after the drop.
    let mut reads_b = a.subscribe(b.origin(), 180);
    common::until(&mut reads_a, |s| s.connected()).await;
    common::until(&mut reads_b, |s| s.connected()).await;

    pump.abort();
    let _ = pump.await;
    drop(a);
    common::until(&mut reads_a, |s| s.failed()).await;
    common::until(&mut reads_b, |s| s.failed()).await;
    b.close().await;
}

#[tokio::test]
async fn open_refuses_a_size_it_cannot_push() {
    use weave_live::{Error, Session, SessionConfig, VideoConfig};
    let open = |width, height, fps| {
        Session::open(SessionConfig {
            room_key: "room".into(),
            relay_url: None,
            video: VideoConfig { width, height, fps },
        })
    };
    for (w, h, fps) in [(641, 360, 15), (640, 361, 15), (1922, 1080, 15), (640, 0, 15), (640, 360, 0)] {
        let result = open(w, h, fps).await;
        assert!(matches!(result, Err(Error::BadConfig(_))), "{w}x{h} at {fps}");
    }
    let session = open(640, 360, 15).await.expect("640x360 at 15 opens");
    session.close().await;
}
