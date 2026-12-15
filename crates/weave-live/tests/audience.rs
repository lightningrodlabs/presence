mod common;
use weave_live::SubscriptionState;

#[tokio::test]
async fn a_seat_outside_the_audience_reads_nothing() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    let c = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub_b = b.subscribe(a.origin(), 180);
    let mut sub_c = c.subscribe(a.origin(), 180);
    let ((states_b, frames_b, _), (states_c, frames_c, audio_c)) =
        tokio::join!(common::collect(&mut sub_b, 4000), common::collect(&mut sub_c, 4000));
    assert!(states_b.contains(&SubscriptionState::Connected), "{states_b:?}");
    assert!(frames_b.len() >= 20, "got {}", frames_b.len());
    assert!(!states_c.contains(&SubscriptionState::Connected), "{states_c:?}");
    assert_eq!((frames_c.len(), audio_c), (0, 0));
    pump.abort();
    for s in [a, b, c] {
        s.close().await;
    }
}

#[tokio::test]
async fn an_audience_change_takes_effect_within_two_seconds() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    let c = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub_b = b.subscribe(a.origin(), 180);
    let (_, frames, _) = common::collect(&mut sub_b, 4000).await;
    assert!(!frames.is_empty(), "b reads before the change");

    a.set_audience(&[c.endpoint_id()]).unwrap();
    let mut sub_c = c.subscribe(a.origin(), 180);
    let ((_, _, _), (_, frames_c, _)) =
        tokio::join!(common::collect(&mut sub_b, 2000), common::collect(&mut sub_c, 2000));
    assert!(!frames_c.is_empty(), "c reads within 2 s of joining the audience");
    let (_, frames_b, audio_b) = common::collect(&mut sub_b, 2000).await;
    assert_eq!((frames_b.len(), audio_b), (0, 0), "b reads nothing from 2 s after it left the audience");
    pump.abort();
    for s in [a, b, c] {
        s.close().await;
    }
}

#[tokio::test]
async fn an_id_in_upper_case_is_the_same_peer() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id().to_uppercase()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (_, frames, _) = common::collect(&mut sub, 5000).await;
    assert!(!frames.is_empty(), "b reads when its id is given in upper case");
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn an_id_that_does_not_parse_is_an_error_and_changes_nothing() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    a.set_audience(&[b.endpoint_id()]).unwrap();
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    let (_, frames, _) = common::collect(&mut sub, 4000).await;
    assert!(!frames.is_empty());
    assert!(matches!(
        a.set_audience(&["garbage".into()]),
        Err(weave_live::Error::BadId(id)) if id == "garbage"
    ));
    let (states, frames, _) = common::collect(&mut sub, 3000).await;
    assert!(states.is_empty(), "{states:?}");
    assert!(frames.len() >= 15, "b still reads: {}", frames.len());
    pump.abort();
    a.close().await;
    b.close().await;
}
