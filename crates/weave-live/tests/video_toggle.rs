mod common;

/// The owner's two-seat run of 2026-12-15: camera off, then on again, failed,
/// and the second try ended the process.
#[tokio::test]
async fn video_turned_off_and_on_again_reaches_the_reader() {
    let a = common::open("room", 640, 360, 15).await;
    let b = common::open("room", 640, 360, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let mut pump = common::pump(&a, 640, 360, 15);
    let mut sub = b.subscribe(a.origin(), 360);
    common::until(&mut sub, |s| s.connected() && s.frames.len() >= 5).await;

    for round in 0..2 {
        pump.abort();
        a.set_publishing(true, false).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        a.set_publishing(true, true).await.unwrap_or_else(|e| panic!("round {round}: video on again: {e}"));
        pump = common::pump(&a, 640, 360, 15);
        common::until(&mut sub, |s| s.frames.len() >= 30).await;
    }
    pump.abort();
    a.close().await;
    b.close().await;
}
