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
    let (states, frames, _) = common::collect(&mut sub, 5000).await;
    assert!(states.contains(&SubscriptionState::Connected), "{states:?}");
    assert!(!frames.is_empty());
    assert!(frames.iter().all(|f| (f.width, f.height) == (320, 180)), "{:?}", frames.iter().map(|f| f.height).collect::<Vec<_>>());

    sub.set_max_height(720);
    let (_, frames, _) = common::collect(&mut sub, 5000).await;
    let first_big = frames.iter().position(|f| (f.width, f.height) == (1280, 720));
    assert!(first_big.is_some(), "{:?}", frames.iter().map(|f| f.height).collect::<Vec<_>>());
    assert!(frames[first_big.unwrap()..].iter().all(|f| f.height == 720));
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
