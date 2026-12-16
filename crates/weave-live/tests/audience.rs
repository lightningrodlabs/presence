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

/// 64 hex characters that are not a point on the curve: the page's
/// `parseLiveEndpoint` accepts it, iroh does not.
const NOT_A_POINT: &str = "0202020202020202020202020202020202020202020202020202020202020202";

#[tokio::test]
async fn an_id_that_does_not_parse_is_skipped_and_the_rest_are_admitted() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    a.set_publishing(true, true).await.unwrap();
    let skipped = a
        .set_audience(&["garbage".into(), NOT_A_POINT.into(), b.endpoint_id()])
        .unwrap();
    assert_eq!(skipped, vec!["garbage".to_string(), NOT_A_POINT.to_string()]);
    let pump = common::pump(&a, 320, 180, 15);
    let mut sub = b.subscribe(a.origin(), 180);
    common::until(&mut sub, |s| !s.frames.is_empty()).await;
    pump.abort();
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn a_list_of_only_bad_ids_cuts_the_old_reader() {
    let (a, b, pump) = common::pair(320, 180).await;
    let mut sub = b.subscribe(a.origin(), 180);
    common::until(&mut sub, |s| !s.frames.is_empty()).await;
    assert_eq!(a.set_audience(&[NOT_A_POINT.into()]).unwrap(), vec![NOT_A_POINT.to_string()]);
    common::collect(&mut sub, 2000).await;
    let (_, frames, audio) = common::collect(&mut sub, 2000).await;
    assert_eq!((frames.len(), audio), (0, 0), "b left the audience");
    pump.abort();
    a.close().await;
    b.close().await;
}
