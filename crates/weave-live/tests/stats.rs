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
    common::collect(&mut sub, 5000).await;

    let sent = a.stats();
    assert!(sent.video_frames_pushed >= 45, "{sent:?}");
    assert!(sent.audio_blocks_pushed >= 150, "{sent:?}");
    assert_eq!(sent.encoder.as_deref(), Some("openh264"), "{sent:?}");

    let got = sub.stats().await;
    assert_eq!(got.path, PathKind::Direct, "{got:?}");
    assert_eq!(got.rendition.as_deref(), Some("180p"), "{got:?}");
    assert_eq!(got.decoder.as_deref(), Some("openh264"), "{got:?}");
    assert!(got.video_frames >= 30 && got.audio_blocks >= 100, "{got:?}");
    assert!(got.playout_delay_ms.is_some(), "{got:?}");
    pump.abort();
    a.close().await;
    b.close().await;
}
