mod common;
use common::{audios, bridge, states, videos, Client, Msg};
use serde_json::json;
use weave_live_bridge::wire::Media;

#[tokio::test]
async fn a_connection_without_the_token_is_closed_and_opens_nothing() {
    let b = bridge().await;

    let mut no_hello = Client::raw(&b.url()).await;
    no_hello.send_text(json!({ "id": 1, "op": "open", "roomKey": "r", "video": { "width": 320, "height": 180, "fps": 15 } }).to_string()).await;
    let seen = no_hello.until(|s| s.last() == Some(&Msg::End)).await;
    assert_eq!(seen[0], Msg::Json(json!({ "id": 1, "err": { "code": "bad-token", "message": "say hello with the token first" } })));
    assert_eq!(seen.len(), 2, "{seen:?}");

    let mut wrong = Client::raw(&b.url()).await;
    wrong.send_text(json!({ "id": 1, "op": "hello", "token": "0".repeat(64) }).to_string()).await;
    let seen = wrong.until(|s| s.last() == Some(&Msg::End)).await;
    assert!(matches!(&seen[0], Msg::Json(v) if v["err"]["code"] == "bad-token"), "{seen:?}");

    let started = std::time::Instant::now();
    let mut silent = Client::raw(&b.url()).await;
    let seen = silent.until(|s| s.last() == Some(&Msg::End)).await;
    assert_eq!(seen, [Msg::End]);
    let waited = started.elapsed();
    assert!(waited >= weave_live_bridge::HELLO_TIMEOUT && waited.as_secs() < 15, "{waited:?}");
    b.stop().await;
}

#[tokio::test]
async fn two_pages_exchange_video_and_audio_through_two_bridges() {
    let (a, b) = (bridge().await, bridge().await);
    let (_ca, open_a, mut cb, _open_b, pump) = common::publishing_pair(&a, &b).await;
    assert_eq!(open_a["endpointId"].as_str().unwrap().len(), 64);
    assert_eq!(open_a["protocol"], weave_live::PROTOCOL);
    assert_eq!(open_a["origin"]["endpointId"], open_a["endpointId"]);

    let r = cb.call(json!({ "op": "subscribe", "sub": 7, "origin": open_a["origin"], "maxHeight": 180 })).await;
    assert_eq!(r["ok"], json!({}));
    let seen = cb.until(|s| videos(s).len() >= 15 && audios(s).len() >= 50).await;
    assert_eq!(states(&seen), ["connecting", "connected"]);
    for v in videos(&seen) {
        assert!(matches!(v, Media::Video { sub: 7, width: 320, height: 180, data } if data.len() == 86400), "a 320x180 frame of sub 7");
    }
    for a in audios(&seen) {
        assert!(matches!(a, Media::Audio { sub: 7, samples } if samples.len() == 960));
    }

    let stats = cb.call(json!({ "op": "subStats", "sub": 7 })).await;
    assert_eq!(stats["ok"]["path"], "direct", "{stats}");
    assert!(stats["ok"]["videoFrames"].as_u64().unwrap() >= 15, "{stats}");
    pump.abort();
    a.stop().await;
    b.stop().await;
}

#[tokio::test]
async fn ops_out_of_order_get_their_codes() {
    let (a, b) = (bridge().await, bridge().await);
    let mut c = Client::connect(&a).await;
    assert_eq!(c.code(json!({ "op": "setAudience", "endpointIds": [] })).await, "not-open");
    assert_eq!(c.code(json!({ "op": "stats" })).await, "not-open");
    assert_eq!(c.code(json!({ "op": "hello", "token": a.token() })).await, "bad-request");
    let open = json!({ "op": "open", "roomKey": "room", "video": { "width": 320, "height": 180, "fps": 15 } });
    assert!(c.call(open.clone()).await.get("ok").is_some());
    assert_eq!(c.code(open).await, "already-open");
    // An id that does not parse is skipped and named, not an error.
    let r = c.call(json!({ "op": "setAudience", "endpointIds": ["garbage"] })).await;
    assert_eq!(r["ok"]["skipped"], json!(["garbage"]), "{r}");
    assert_eq!(c.code(json!({ "op": "setMaxHeight", "sub": 99, "maxHeight": 180 })).await, "unknown-sub");
    assert_eq!(c.code(json!({ "op": "subStats", "sub": 99 })).await, "unknown-sub");
    assert_eq!(c.code(json!({ "op": "unsubscribe", "sub": 99 })).await, "unknown-sub");

    let (_other, open_b) = Client::open(&b).await;
    let subscribe = json!({ "op": "subscribe", "sub": 1, "origin": open_b["origin"], "maxHeight": 180 });
    assert!(c.call(subscribe.clone()).await.get("ok").is_some());
    assert_eq!(c.code(subscribe).await, "sub-in-use");
    let bad_addr = json!({ "op": "subscribe", "sub": 2, "origin": { "endpointId": "aa", "directAddrs": ["nowhere"] }, "maxHeight": 180 });
    assert_eq!(c.code(bad_addr).await, "bad-request");

    c.send_text("not json".into()).await;
    let seen = c.until(|s| s.iter().any(|m| matches!(m, Msg::Json(v) if v["id"] == 0))).await;
    assert!(seen.iter().any(|m| matches!(m, Msg::Json(v) if v["id"] == 0 && v["err"]["code"] == "bad-request")));

    // An unsubscribed number can be used again, and close ends the socket.
    assert_eq!(c.call(json!({ "op": "unsubscribe", "sub": 1 })).await["ok"], json!({}));
    c.until(|s| states(s).last().map(String::as_str) == Some("closed")).await;
    let again = json!({ "op": "subscribe", "sub": 1, "origin": open_b["origin"], "maxHeight": 180 });
    assert!(c.call(again).await.get("ok").is_some());
    assert_eq!(c.call(json!({ "op": "close" })).await["ok"], json!({}));
    c.until(|s| s.last() == Some(&Msg::End)).await;
    a.stop().await;
    b.stop().await;
}

/// A connection that sends this `Origin` header, as a browser does.
async fn connect_from(url: &str, origin: &str) -> bool {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut request = url.into_client_request().unwrap();
    request.headers_mut().insert("Origin", origin.parse().unwrap());
    tokio_tungstenite::connect_async(request).await.is_ok()
}

#[tokio::test]
async fn a_web_page_of_another_site_is_refused_at_the_handshake() {
    let b = bridge().await;
    for (origin, admitted) in [
        ("https://evil.example", false),
        ("http://evil.example:1420", false),
        // A sandboxed frame of any site sends this.
        ("null", false),
        ("http://localhost:1420", true),
        ("http://tauri.localhost", true),
        ("tauri://localhost", true),
    ] {
        assert_eq!(connect_from(&b.url(), origin).await, admitted, "{origin}");
    }
    b.stop().await;
}

#[tokio::test]
async fn a_tcp_connection_that_never_upgrades_is_closed() {
    use tokio::io::AsyncReadExt;
    let b = bridge().await;
    let started = std::time::Instant::now();
    let mut tcp = tokio::net::TcpStream::connect(b.url().trim_start_matches("ws://")).await.unwrap();
    let mut buf = [0u8; 16];
    let read = tokio::time::timeout(common::LIMIT, tcp.read(&mut buf)).await;
    assert!(matches!(read, Ok(Ok(0)) | Ok(Err(_))), "the bridge kept the connection: {read:?}");
    let waited = started.elapsed();
    assert!(waited >= weave_live_bridge::HELLO_TIMEOUT && waited.as_secs() < 15, "{waited:?}");
    b.stop().await;
}

#[tokio::test]
async fn connections_above_the_limit_are_closed_at_once() {
    let b = bridge().await;
    let mut held = Vec::new();
    for _ in 0..weave_live_bridge::MAX_CONNECTIONS {
        held.push(Client::connect(&b).await);
    }
    // One more gets no handshake, or a socket that ends with no message.
    match tokio_tungstenite::connect_async(b.url()).await {
        Err(_) => {}
        Ok((mut extra, _)) => {
            use futures_util::StreamExt;
            let next = tokio::time::timeout(std::time::Duration::from_secs(2), extra.next()).await;
            assert!(matches!(next, Ok(None) | Ok(Some(Err(_)))), "the extra connection lives: {next:?}");
        }
    }
    // A place that frees is usable again.
    held.pop();
    let started = std::time::Instant::now();
    loop {
        if let Ok((ws, _)) = tokio_tungstenite::connect_async(b.url()).await {
            use futures_util::{SinkExt, StreamExt};
            let (mut sink, mut stream) = ws.split();
            let hello = json!({ "id": 1, "op": "hello", "token": b.token() }).to_string();
            if sink.send(tokio_tungstenite::tungstenite::Message::Text(hello)).await.is_ok() {
                if let Some(Ok(reply)) = stream.next().await {
                    assert!(reply.to_string().contains("\"ok\""), "{reply}");
                    break;
                }
            }
        }
        assert!(started.elapsed() < common::LIMIT, "the freed place was never usable");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    b.stop().await;
}
