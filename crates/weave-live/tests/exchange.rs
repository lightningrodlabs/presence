mod common;
use weave_live::{Error, Session, SessionConfig, VideoConfig};

#[tokio::test]
async fn two_sessions_in_one_process_have_different_endpoint_ids() {
    let a = common::open("room", 320, 180, 15).await;
    let b = common::open("room", 320, 180, 15).await;
    assert_ne!(a.endpoint_id(), b.endpoint_id());
    assert_eq!(a.endpoint_id().len(), 64);
    assert!(!a.origin().direct_addrs.is_empty());
    a.close().await;
    b.close().await;
}

#[tokio::test]
async fn a_bad_relay_url_is_a_bind_error() {
    let r = Session::open(SessionConfig {
        room_key: "r".into(),
        relay_url: Some("not a url".into()),
        video: VideoConfig { width: 320, height: 180, fps: 15 },
    })
    .await;
    assert!(matches!(r, Err(Error::Bind(_))));
}
