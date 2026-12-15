mod common;
use std::time::Duration;

use common::{bridge, states, videos, Client};
use serde_json::json;
use weave_live_bridge::wire::{self, Media, MAX_MESSAGE_BYTES};

#[tokio::test]
async fn a_dropped_socket_closes_the_session() {
    let (a, b) = (bridge().await, bridge().await);
    let (ca, open_a, mut cb, _open_b, pump) = common::publishing_pair(&a, &b).await;
    cb.call(json!({ "op": "subscribe", "sub": 1, "origin": open_a["origin"], "maxHeight": 180 })).await;
    cb.until(|s| !videos(s).is_empty()).await;

    // The page goes away with no "close".
    pump.abort();
    let _ = pump.await;
    drop(ca);
    let seen = cb.until(|s| states(s).last().map(String::as_str) == Some("failed")).await;
    assert_eq!(states(&seen).iter().filter(|s| *s == "failed").count(), 1);
    a.stop().await;
    b.stop().await;
}

#[tokio::test]
async fn a_bad_binary_message_is_counted_and_the_socket_stays() {
    let a = bridge().await;
    let (mut c, _) = Client::open(&a).await;
    c.send_bytes(vec![1, 2, 3, 4, 5]).await;
    let mut short = wire::encode(&Media::Video { sub: 0, width: 320, height: 180, data: vec![0; 86400] });
    short.pop();
    c.send_bytes(short).await;
    c.send_bytes(vec![1; MAX_MESSAGE_BYTES + 1]).await;
    // A whole frame of a size that the session does not publish.
    c.send_bytes(wire::encode(&Media::Video { sub: 0, width: 640, height: 360, data: vec![0; 345_600] })).await;
    let stats = c.call(json!({ "op": "stats" })).await;
    assert_eq!(stats["ok"]["badMessages"], 3, "{stats}");
    assert_eq!(stats["ok"]["pushErrors"], 1, "{stats}");
    a.stop().await;
}

#[tokio::test]
async fn media_before_open_is_counted_and_opens_nothing() {
    let a = bridge().await;
    let mut c = Client::connect(&a).await;
    c.send_bytes(wire::encode(&Media::Audio { sub: 0, samples: vec![0.0; 960] })).await;
    assert_eq!(c.code(json!({ "op": "stats" })).await, "not-open");
    let open = c.call(json!({ "op": "open", "roomKey": "room", "video": { "width": 320, "height": 180, "fps": 15 } })).await;
    assert!(open.get("ok").is_some());
    let stats = c.call(json!({ "op": "stats" })).await;
    assert_eq!(stats["ok"]["pushErrors"], 1, "{stats}");
    a.stop().await;
}

#[tokio::test]
async fn a_slow_page_loses_media_and_keeps_control() {
    let (a, b) = (bridge().await, bridge().await);
    // Large frames, so the socket's own buffers fill within the stall.
    let (_ca, open_a, mut cb, _open_b, pump) = common::publishing_pair_sized(&a, &b, 1280, 720).await;
    cb.call(json!({ "op": "subscribe", "sub": 1, "origin": open_a["origin"], "maxHeight": 720 })).await;
    cb.until(|s| videos(s).iter().any(|v| matches!(v, Media::Video { height: 720, .. }))).await;

    // The page reads nothing for a while.
    tokio::time::sleep(Duration::from_secs(6)).await;
    let started = std::time::Instant::now();
    let stats = cb.call(json!({ "op": "stats" })).await;
    let waited = started.elapsed();
    assert!(stats["ok"]["mediaDropped"].as_u64().unwrap() > 0, "{stats}");
    assert!(waited < Duration::from_secs(5), "the reply came {waited:?} after the page read again");
    pump.abort();
    a.stop().await;
    b.stop().await;
}

#[tokio::test]
async fn a_new_connection_after_a_drop_gets_a_new_endpoint() {
    let a = bridge().await;
    let (first, open_1) = Client::open(&a).await;
    drop(first);
    let (mut second, open_2) = Client::open(&a).await;
    assert_ne!(open_1["endpointId"], open_2["endpointId"]);
    assert_eq!(second.call(json!({ "op": "stats" })).await["ok"]["videoFramesPushed"], 0);
    a.stop().await;
}

/// An outcome check only: the reader fails within 5 s of `stop`. Observed
/// 2026-12-15: it fails about 3.8 s after `stop` with or without the close loop
/// in `stop`, because the connection task's abort already drops its session. So
/// this does not separate the two. `stop_closes_a_registered_session_before_it_returns`
/// in `src/server.rs` pins that `stop` closes the sessions itself.
#[tokio::test]
async fn a_reader_fails_soon_after_stop() {
    use weave_live::{Session, SessionConfig, SubscriptionEvent, SubscriptionState, VideoConfig};
    use weave_live_bridge::control::{origin_of, OriginJson};

    let a = bridge().await;
    let (mut ca, open_a) = Client::open(&a).await;
    let b = Session::open(SessionConfig {
        room_key: "room".into(),
        relay_url: None,
        video: VideoConfig { width: 320, height: 180, fps: 15 },
    })
    .await
    .expect("the reader's session opens");
    let r = ca.call(json!({ "op": "setAudience", "endpointIds": [b.endpoint_id()] })).await;
    assert!(r.get("ok").is_some(), "{r}");
    let r = ca.call(json!({ "op": "setPublishing", "audio": true, "video": true })).await;
    assert!(r.get("ok").is_some(), "{r}");
    let pump = common::pump(&ca.sink);

    let origin = origin_of(&serde_json::from_value::<OriginJson>(open_a["origin"].clone()).unwrap()).unwrap();
    let mut sub = b.subscribe(origin, 180);
    tokio::time::timeout(common::LIMIT, async {
        while let Some(event) = sub.next().await {
            if matches!(event, SubscriptionEvent::State(SubscriptionState::Connected)) {
                return;
            }
        }
        panic!("the subscription ended before it connected");
    })
    .await
    .expect("the reader connects within the limit");

    a.stop().await;
    pump.abort();
    let failed = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = sub.next().await {
            if matches!(event, SubscriptionEvent::State(SubscriptionState::Failed { .. })) {
                return true;
            }
        }
        false
    })
    .await;
    assert_eq!(failed, Ok(true), "the reader did not fail within 5 s of stop");
    b.close().await;
}
