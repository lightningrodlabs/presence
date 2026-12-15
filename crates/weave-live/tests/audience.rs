mod common;

#[tokio::test]
async fn a_seat_outside_the_audience_reads_nothing() {
    let (a, b, pump) = common::pair(320, 180).await;
    let c = common::open("room", 320, 180, 15).await;
    let mut sub_b = b.subscribe(a.origin(), 180);
    let mut sub_c = c.subscribe(a.origin(), 180);
    // b is the control: the broadcast can be read during c's whole window.
    common::until(&mut sub_b, |s| s.connected() && s.frames.len() >= 20).await;
    let (states_c, frames_c, audio_c) = common::collect(&mut sub_c, 3000).await;
    common::until(&mut sub_b, |s| !s.frames.is_empty()).await;
    assert!(!states_c.contains(&weave_live::SubscriptionState::Connected), "{states_c:?}");
    assert_eq!((frames_c.len(), audio_c), (0, 0));
    pump.abort();
    for s in [a, b, c] {
        s.close().await;
    }
}

#[tokio::test]
async fn an_audience_change_cuts_the_old_reader_and_admits_the_new_one() {
    let (a, b, pump) = common::pair(320, 180).await;
    let c = common::open("room", 320, 180, 15).await;
    let mut sub_b = b.subscribe(a.origin(), 180);
    common::until(&mut sub_b, |s| !s.frames.is_empty()).await;

    a.set_audience(&[c.endpoint_id()]).unwrap();
    let mut sub_c = c.subscribe(a.origin(), 180);
    common::until(&mut sub_c, |s| !s.frames.is_empty()).await;
    // Media that was already on its way to b.
    common::collect(&mut sub_b, 2000).await;
    let (_, frames_b, audio_b) = common::collect(&mut sub_b, 2000).await;
    assert_eq!((frames_b.len(), audio_b), (0, 0), "b reads nothing after it left the audience");
    common::until(&mut sub_c, |s| !s.frames.is_empty()).await;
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
    common::until(&mut sub, |s| !s.frames.is_empty()).await;
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn an_id_that_does_not_parse_is_an_error_and_changes_nothing() {
    let (a, b, pump) = common::pair(320, 180).await;
    let mut sub = b.subscribe(a.origin(), 180);
    common::until(&mut sub, |s| !s.frames.is_empty()).await;
    assert!(matches!(
        a.set_audience(&["garbage".into()]),
        Err(weave_live::Error::BadId(id)) if id == "garbage"
    ));
    let seen = common::until(&mut sub, |s| s.frames.len() >= 30).await;
    assert!(seen.states.is_empty(), "b still reads: {:?}", seen.states);
    pump.abort();
    a.close().await;
    b.close().await;
}
