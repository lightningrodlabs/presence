mod common;
use weave_live::PathKind;

#[tokio::test]
async fn both_ends_report_what_they_sent_and_received() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    common::until(&mut sub, |s| s.frames.len() >= 30 && s.audio >= 100).await;

    let sent = a.stats();
    assert!(sent.video_frames_pushed >= 30 && sent.audio_blocks_pushed >= 100, "{sent:?}");
    assert!(sent.encoder.is_some(), "{sent:?}");

    let got = sub.stats().await;
    assert_eq!(got.path, PathKind::Direct, "{got:?}");
    assert_eq!(got.rendition.as_deref(), Some("180p"), "{got:?}");
    assert!(got.decoder.is_some(), "{got:?}");
    if common::software_codec() {
        assert_eq!(sent.encoder.as_deref(), Some("openh264"), "{sent:?}");
        assert_eq!(got.decoder.as_deref(), Some("openh264"), "{got:?}");
    }
    assert!(got.video_frames >= 30 && got.audio_blocks >= 100, "{got:?}");
    assert!(got.playout_delay_ms.is_some(), "{got:?}");
    pump.abort();
    a.close().await;
    b.close().await;
}

/// The player's report must not wait for video: a voice-only origin has none.
#[tokio::test]
async fn an_audio_only_subscription_reports_its_player() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, false).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let end = tokio::time::Instant::now() + common::LIMIT;
    // Keep the reader draining while the stats are read.
    while sub.stats().await.audio_blocks == 0 {
        assert!(tokio::time::Instant::now() < end, "no audio block arrived");
        common::collect(&mut sub, 50).await;
    }
    while sub.stats().await.playout_delay_ms.is_none() {
        assert!(tokio::time::Instant::now() < end, "no player report: {:?}", sub.stats().await);
        common::collect(&mut sub, 50).await;
    }
    let got = sub.stats().await;
    assert_eq!(got.video_frames, 0, "{got:?}");
    pump.abort();
    a.close().await;
    b.close().await;
}

/// The round trip of the connection the subscription reads over: iroh's
/// estimate for the selected path (`Session::network_paths`).
#[tokio::test]
async fn a_connected_subscription_reports_the_round_trip_time() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, false).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let end = tokio::time::Instant::now() + common::LIMIT;
    while sub.stats().await.rtt_ms.is_none() {
        assert!(tokio::time::Instant::now() < end, "no round trip time: {:?}", sub.stats().await);
        common::collect(&mut sub, 50).await;
    }
    let rtt = sub.stats().await.rtt_ms.unwrap();
    // A local pair: under a second, and a number.
    assert!(rtt.is_finite() && rtt >= 0.0 && rtt < 1000.0, "{rtt}");
    pump.abort();
    a.close().await;
    b.close().await;
}
