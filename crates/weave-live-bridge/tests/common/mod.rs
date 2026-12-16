#![allow(dead_code)]
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use weave_live_bridge::wire::{self, Media};
use weave_live_bridge::{Bridge, BridgeConfig};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub type Sink = Arc<Mutex<futures_util::stream::SplitSink<Ws, Message>>>;

/// Bounds a test's wait for a condition. Not a liveness threshold.
pub const LIMIT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq)]
pub enum Msg {
    Json(Value),
    Media(Media),
    /// The socket ended.
    End,
}

pub struct Client {
    pub sink: Sink,
    stream: futures_util::stream::SplitStream<Ws>,
    pending: VecDeque<Msg>,
    next_id: u64,
}

pub async fn bridge() -> Bridge {
    Bridge::start(BridgeConfig { relay_url: None }).await.expect("the bridge starts")
}

impl Client {
    /// A raw connection: no hello.
    pub async fn raw(url: &str) -> Client {
        let (ws, _) = tokio_tungstenite::connect_async(url).await.expect("the socket connects");
        let (sink, stream) = ws.split();
        Client { sink: Arc::new(Mutex::new(sink)), stream, pending: VecDeque::new(), next_id: 1 }
    }

    /// A connection that said hello with the bridge's token.
    pub async fn connect(bridge: &Bridge) -> Client {
        let mut client = Client::raw(&bridge.url()).await;
        let reply = client.call(json!({ "op": "hello", "token": bridge.token() })).await;
        assert!(reply.get("ok").is_some(), "{reply}");
        client
    }

    /// A connection with an open 320x180 session. Returns the `ok` of `open`.
    pub async fn open(bridge: &Bridge) -> (Client, Value) {
        Client::open_sized(bridge, 320, 180).await
    }

    pub async fn open_sized(bridge: &Bridge, width: u16, height: u16) -> (Client, Value) {
        let mut client = Client::connect(bridge).await;
        let reply = client
            .call(json!({ "op": "open", "roomKey": "room", "video": { "width": width, "height": height, "fps": 15 } }))
            .await;
        assert!(reply.get("ok").is_some(), "{reply}");
        let ok = reply["ok"].clone();
        (client, ok)
    }

    pub async fn send_text(&self, text: String) {
        self.sink.lock().await.send(Message::Text(text)).await.expect("the socket takes a message");
    }

    pub async fn send_bytes(&self, bytes: Vec<u8>) {
        self.sink.lock().await.send(Message::Binary(bytes)).await.expect("the socket takes a message");
    }

    async fn read(&mut self) -> Msg {
        loop {
            match tokio::time::timeout(LIMIT, self.stream.next()).await.expect("a message within the limit") {
                Some(Ok(Message::Text(text))) => return Msg::Json(serde_json::from_str(&text).expect("JSON")),
                Some(Ok(Message::Binary(bytes))) => return Msg::Media(wire::decode(&bytes).expect("valid media")),
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Msg::End,
                Some(Ok(_)) => {}
            }
        }
    }

    /// Sends a request and returns its reply. Other messages wait for `until`.
    pub async fn call(&mut self, mut request: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        request["id"] = json!(id);
        self.send_text(request.to_string()).await;
        loop {
            match self.read().await {
                Msg::Json(v) if v["id"] == json!(id) => return v,
                Msg::End => panic!("the socket ended before the reply to {request}"),
                other => self.pending.push_back(other),
            }
        }
    }

    /// The `err.code` of a request's reply.
    pub async fn code(&mut self, request: Value) -> String {
        let reply = self.call(request).await;
        reply["err"]["code"].as_str().unwrap_or_else(|| panic!("no error in {reply}")).to_string()
    }

    /// Reads messages until `done` is true for all that were read. Panics after `LIMIT`.
    pub async fn until(&mut self, done: impl Fn(&[Msg]) -> bool) -> Vec<Msg> {
        let mut seen = vec![];
        let end = tokio::time::Instant::now() + LIMIT;
        while !done(&seen) {
            let next = match self.pending.pop_front() {
                Some(m) => m,
                None => tokio::time::timeout_at(end, self.read()).await.unwrap_or_else(|_| {
                    panic!("the condition was not met: {} messages, states {:?}", seen.len(), states(&seen))
                }),
            };
            let ended = next == Msg::End;
            seen.push(next);
            if ended && !done(&seen) {
                panic!("the socket ended: {} messages, states {:?}", seen.len(), states(&seen));
            }
        }
        seen
    }
}

/// The state names of the state events, in order.
pub fn states(seen: &[Msg]) -> Vec<String> {
    seen.iter()
        .filter_map(|m| match m {
            Msg::Json(v) if v["ev"] == "state" => Some(v["state"].as_str().unwrap().to_string()),
            _ => None,
        })
        .collect()
}

pub fn videos(seen: &[Msg]) -> Vec<&Media> {
    seen.iter().filter_map(|m| match m { Msg::Media(v @ Media::Video { .. }) => Some(v), _ => None }).collect()
}

pub fn audios(seen: &[Msg]) -> Vec<&Media> {
    seen.iter().filter_map(|m| match m { Msg::Media(a @ Media::Audio { .. }) => Some(a), _ => None }).collect()
}

/// Sends 320x180 video at 15 fps and audio every 20 ms until aborted.
pub fn pump(sink: &Sink) -> tokio::task::JoinHandle<()> {
    pump_sized(sink, 320, 180)
}

pub fn pump_sized(sink: &Sink, width: u16, height: u16) -> tokio::task::JoinHandle<()> {
    let (w, h) = (width as usize, height as usize);
    let sink = sink.clone();
    tokio::spawn(async move {
        let start = tokio::time::Instant::now();
        let (mut v, mut a) = (0u64, 0u64);
        loop {
            let t = start.elapsed().as_secs_f64();
            let mut out = vec![];
            while (v as f64) < t * 15.0 {
                let mut data = vec![128u8; w * h * 3 / 2];
                for (i, y) in data[..w * h].iter_mut().enumerate() {
                    *y = if ((i as u64 % w as u64 + v * 8) / 32) % 2 == 0 { 220 } else { 30 };
                }
                out.push(wire::encode(&Media::Video { sub: 0, width, height, data }));
                v += 1;
            }
            while (a as f64) < t * 50.0 {
                let samples = (0..960u64)
                    .map(|k| ((a * 960 + k) as f32 / 48_000.0 * 440.0 * std::f32::consts::TAU).sin() * 0.2)
                    .collect();
                out.push(wire::encode(&Media::Audio { sub: 0, samples }));
                a += 1;
            }
            let mut sink = sink.lock().await;
            for bytes in out {
                if sink.send(Message::Binary(bytes)).await.is_err() {
                    return;
                }
            }
            drop(sink);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
}

/// Bridge A publishes to bridge B's session, and a pump feeds A.
pub async fn publishing_pair(a: &Bridge, b: &Bridge) -> (Client, Value, Client, Value, tokio::task::JoinHandle<()>) {
    publishing_pair_sized(a, b, 320, 180).await
}

pub async fn publishing_pair_sized(
    a: &Bridge,
    b: &Bridge,
    width: u16,
    height: u16,
) -> (Client, Value, Client, Value, tokio::task::JoinHandle<()>) {
    let (mut ca, open_a) = Client::open_sized(a, width, height).await;
    let (cb, open_b) = Client::open_sized(b, width, height).await;
    let r = ca.call(json!({ "op": "setAudience", "endpointIds": [open_b["endpointId"]] })).await;
    assert!(r.get("ok").is_some(), "{r}");
    let r = ca.call(json!({ "op": "setPublishing", "audio": true, "video": true })).await;
    assert!(r.get("ok").is_some(), "{r}");
    let pump = pump_sized(&ca.sink, width, height);
    (ca, open_a, cb, open_b, pump)
}
