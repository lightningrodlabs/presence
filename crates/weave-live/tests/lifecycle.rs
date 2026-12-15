mod common;
use std::time::Duration;
use weave_live::{Origin, SubscriptionEvent, SubscriptionState};

fn failed(s: &SubscriptionState) -> bool {
    matches!(s, SubscriptionState::Failed { .. })
}

#[tokio::test]
async fn a_stalled_reader_loses_media_and_does_not_get_it_late() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (_, frames, _) = common::collect(&mut sub, 4000).await;
    assert!(!frames.is_empty(), "media flows before the stall");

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
    let (states, frames, _) = common::collect(&mut sub, 5000).await;
    assert_eq!(states, [SubscriptionState::Connected]);
    assert!(!frames.is_empty());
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
    let (states, frames, _) = common::collect(&mut sub, 5000).await;
    assert_eq!(states, [SubscriptionState::Connected]);
    assert!(!frames.is_empty());
    pump.abort();
    a.close().await;
    b.close().await;
}

/// Pin: removal from the audience ends the subscription. A new one is needed.
#[tokio::test]
async fn a_reader_removed_and_admitted_again_needs_a_new_subscription() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (_, frames, _) = common::collect(&mut sub, 4000).await;
    assert!(!frames.is_empty());

    a.set_audience(&[]).unwrap();
    let (states, _, _) = common::collect(&mut sub, 8000).await;
    assert!(states.last().is_some_and(failed), "{states:?}");
    assert!(sub.next().await.is_none(), "the stream ends after Failed");

    a.set_audience(&[b.endpoint_id()]).unwrap();
    let mut again = b.subscribe(a.origin(), 180);
    let (states, frames, _) = common::collect(&mut again, 5000).await;
    assert!(states.contains(&SubscriptionState::Connected), "{states:?}");
    assert!(!frames.is_empty());
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn close_ends_the_stream_with_closed() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    common::collect(&mut sub, 3000).await;
    sub.close();
    let mut last = None;
    while let Ok(Some(event)) = tokio::time::timeout(Duration::from_secs(3), sub.next()).await {
        if let SubscriptionEvent::State(s) = event {
            last = Some(s);
        }
    }
    assert_eq!(last, Some(SubscriptionState::Closed));
    assert!(sub.next().await.is_none());
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn the_origin_closing_fails_the_subscription_once() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    common::collect(&mut sub, 3000).await;
    pump.abort();
    a.close().await;
    let (states, _, _) = common::collect(&mut sub, 10_000).await;
    assert_eq!(states.iter().filter(|s| failed(s)).count(), 1, "{states:?}");
    assert!(states.last().is_some_and(failed));
    b.close().await;
}

#[tokio::test]
async fn a_subscription_that_cannot_start_fails_and_ends() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    let mut bad = b.subscribe(Origin { endpoint_id: "garbage".into(), ..a.origin() }, 180);
    let (states, _, _) = common::collect(&mut bad, 2000).await;
    assert_eq!(states.len(), 2, "{states:?}");
    assert!(states[0] == SubscriptionState::Connecting && failed(&states[1]));

    b.close().await;
    let mut late = b.subscribe(a.origin(), 180);
    let (states, _, _) = common::collect(&mut late, 2000).await;
    assert_eq!(
        states,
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
    let (states, _, _) = common::collect(&mut sub, 2000).await;
    assert_eq!(
        states,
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
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    b.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    b.set_audience(&[a.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut reads_a = b.subscribe(a.origin(), 180);
    // a's own subscription stays alive after the drop.
    let mut reads_b = a.subscribe(b.origin(), 180);
    let (states, _, _) = common::collect(&mut reads_a, 4000).await;
    assert!(states.contains(&SubscriptionState::Connected), "{states:?}");
    common::collect(&mut reads_b, 500).await;

    pump.abort();
    let _ = pump.await;
    drop(a);
    let (states, _, _) = common::collect(&mut reads_a, 15_000).await;
    assert!(states.last().is_some_and(failed), "b's subscription ends: {states:?}");
    let (states, _, _) = common::collect(&mut reads_b, 5000).await;
    assert!(states.last().is_some_and(failed), "the dropped session's own subscription ends: {states:?}");
    b.close().await;
}
