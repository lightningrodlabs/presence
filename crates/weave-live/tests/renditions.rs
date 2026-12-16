mod common;
use weave_live::{Origin, SubscriptionEvent, SubscriptionState};

#[tokio::test]
async fn the_height_limit_picks_the_rendition() {
    let a = common::open("room", 1280, 720, 15).await;
    let b = common::open("room", 1280, 720, 15).await;
    a.set_publishing(false, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 1280, 720, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let seen = common::until(&mut sub, |s| s.connected() && s.frames.len() >= 5).await;
    assert!(
        seen.frames.iter().all(|f| (f.width, f.height) == (320, 180)),
        "{:?}",
        seen.frames.iter().map(|f| f.height).collect::<Vec<_>>()
    );

    sub.set_max_height(720);
    common::until(&mut sub, |s| s.frames.iter().any(|f| (f.width, f.height) == (1280, 720))).await;
    let seen = common::until(&mut sub, |s| s.frames.len() >= 10).await;
    assert!(seen.frames.iter().all(|f| f.height == 720), "the picture stays at the new rendition");
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn an_unreachable_origin_fails_once_and_ends() {
    let gone = common::open("room", 320, 180, 15).await;
    let origin = Origin { direct_addrs: vec!["127.0.0.1:9".parse().unwrap()], ..gone.origin() };
    gone.close().await;
    let b = common::open("room", 320, 180, 15).await;
    let started = std::time::Instant::now();
    let mut sub = b.subscribe(origin, 180);
    let mut states = vec![];
    while let Some(event) = sub.next().await {
        match event {
            SubscriptionEvent::State(s) => states.push(s),
            SubscriptionEvent::Video(_) | SubscriptionEvent::Audio(_) => panic!("media from nowhere"),
        }
    }
    eprintln!("the dial failed after {:.1} s", started.elapsed().as_secs_f64());
    assert!(
        matches!(states.as_slice(), [SubscriptionState::Connecting, SubscriptionState::Failed { .. }]),
        "{states:?}"
    );
    b.close().await;
}
