//! One page's connection: a hello, then at most one session.
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use weave_live::{
    AudioBlock, I420Frame, Session, SessionConfig, Subscription, SubscriptionEvent, SubscriptionStats, VideoConfig,
    PROTOCOL,
};

use crate::control::{self, BridgeCounters, Code, Op, Request};
use crate::wire::{self, Media, MAX_MESSAGE_BYTES};

/// How long a new connection has to say hello. Handshake timing, not a liveness threshold.
pub const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
/// Media messages that can wait for the page. One more is dropped and counted.
/// It bounds how late media can reach a slow page. Not a liveness threshold.
pub const MEDIA_QUEUE: usize = 16;
/// The WebSocket library ends the connection above this size. A message
/// between `MAX_MESSAGE_BYTES` and this is counted as bad and the socket stays.
const SOCKET_MESSAGE_LIMIT: usize = 4 * MAX_MESSAGE_BYTES;

#[derive(Default)]
struct Counters {
    push_errors: AtomicU64,
    bad_messages: AtomicU64,
    media_dropped: AtomicU64,
}

impl Counters {
    fn snapshot(&self) -> BridgeCounters {
        BridgeCounters {
            push_errors: self.push_errors.load(Ordering::Relaxed),
            bad_messages: self.bad_messages.load(Ordering::Relaxed),
            media_dropped: self.media_dropped.load(Ordering::Relaxed),
        }
    }
}

/// The two ways out to the page. Control is never dropped. Media is.
#[derive(Clone)]
struct Out {
    control: mpsc::UnboundedSender<String>,
    media: mpsc::Sender<Vec<u8>>,
    counters: Arc<Counters>,
}

impl Out {
    fn control(&self, text: String) {
        let _ = self.control.send(text);
    }

    fn media(&self, media: &Media) {
        if let Err(mpsc::error::TrySendError::Full(_)) = self.media.try_send(wire::encode(media)) {
            self.counters.media_dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}

enum SubCommand {
    SetMaxHeight(u32),
    Stats(oneshot::Sender<SubscriptionStats>),
    Close,
}

type Subs = HashMap<u32, mpsc::UnboundedSender<SubCommand>>;

fn now_micros() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_micros() as u64).unwrap_or(0)
}

pub(crate) async fn run(stream: TcpStream, token: Arc<str>, relay_url: Option<String>) {
    let mut config = WebSocketConfig::default();
    config.max_message_size = Some(SOCKET_MESSAGE_LIMIT);
    config.max_frame_size = Some(SOCKET_MESSAGE_LIMIT);
    let Ok(socket) = tokio_tungstenite::accept_async_with_config(stream, Some(config)).await else { return };
    let (mut sink, mut source) = socket.split();

    // The hello comes before anything else exists for this connection.
    let hello = tokio::time::timeout(HELLO_TIMEOUT, source.next()).await;
    let said = match hello {
        Ok(Some(Ok(Message::Text(text)))) => Some(text),
        _ => None,
    };
    let request = said.as_deref().map(control::parse);
    let id = match &request {
        Some(Ok(Request { id, op: Op::Hello { token: given } })) if given.as_str() == &*token => *id,
        Some(_) => {
            let id = said.as_deref().map(id_of).unwrap_or(0);
            let refusal = control::err(id, Code::BadToken, "say hello with the token first");
            let _ = sink.send(Message::Text(refusal)).await;
            let _ = sink.close().await;
            return;
        }
        None => {
            let _ = sink.close().await;
            return;
        }
    };

    let (control_tx, mut control_rx) = mpsc::unbounded_channel::<String>();
    let (media_tx, mut media_rx) = mpsc::channel::<Vec<u8>>(MEDIA_QUEUE);
    let counters = Arc::new(Counters::default());
    let out = Out { control: control_tx, media: media_tx, counters: counters.clone() };
    let writer = tokio::spawn(async move {
        loop {
            // Control first: a page that reads slowly still gets replies and states.
            let message = tokio::select! {
                biased;
                text = control_rx.recv() => match text { Some(t) => Message::Text(t), None => break },
                bytes = media_rx.recv() => match bytes { Some(b) => Message::Binary(b), None => break },
            };
            if sink.send(message).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });
    out.control(control::ok(id, json!({})));

    let mut session: Option<Session> = None;
    let mut subs: Subs = HashMap::new();
    while let Some(Ok(message)) = source.next().await {
        match message {
            Message::Text(text) => {
                let (reply, end) = match control::parse(&text) {
                    Ok(request) => {
                        let end = request.op == Op::Close;
                        let result = handle(request.op, &mut session, &mut subs, &out, &relay_url).await;
                        let reply = match result {
                            Ok(value) => control::ok(request.id, value),
                            Err((code, message)) => control::err(request.id, code, &message),
                        };
                        (reply, end)
                    }
                    Err(code) => (control::err(id_of(&text), code, "not a request"), false),
                };
                out.control(reply);
                if end {
                    break;
                }
            }
            Message::Binary(bytes) => push(&bytes, session.as_ref(), &counters),
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => {}
        }
    }

    // The socket is gone, or the page said close: the session ends with it.
    drop(subs);
    if let Some(session) = session {
        session.close().await;
    }
    drop(out);
    let _ = writer.await;
}

/// The `id` of a message that did not parse as a request, or 0.
fn id_of(text: &str) -> u64 {
    serde_json::from_str::<Value>(text).ok().and_then(|v| v["id"].as_u64()).unwrap_or(0)
}

fn push(bytes: &[u8], session: Option<&Session>, counters: &Counters) {
    if bytes.len() > MAX_MESSAGE_BYTES {
        counters.bad_messages.fetch_add(1, Ordering::Relaxed);
        return;
    }
    let media = match wire::decode(bytes) {
        Ok(media) => media,
        Err(_) => {
            counters.bad_messages.fetch_add(1, Ordering::Relaxed);
            return;
        }
    };
    let pushed = match (session, media) {
        (None, _) => Err(weave_live::Error::Closed),
        (Some(session), Media::Video { width, height, data, .. }) => session.push_video(I420Frame {
            width: width.into(),
            height: height.into(),
            data,
            capture_micros: now_micros(),
        }),
        (Some(session), Media::Audio { samples, .. }) => {
            session.push_audio(AudioBlock { samples, capture_micros: now_micros() })
        }
    };
    if pushed.is_err() {
        counters.push_errors.fetch_add(1, Ordering::Relaxed);
    }
}

type Failure = (Code, String);

fn failure(error: weave_live::Error) -> Failure {
    (control::code_of(&error), error.to_string())
}

fn unknown_sub(sub: u32) -> Failure {
    (Code::UnknownSub, format!("no subscription {sub}"))
}

async fn handle(
    op: Op,
    session: &mut Option<Session>,
    subs: &mut Subs,
    out: &Out,
    relay_url: &Option<String>,
) -> Result<Value, Failure> {
    let open = |session: &Option<Session>| {
        session.clone().ok_or((Code::NotOpen, "open a session first".to_string()))
    };
    match op {
        Op::Hello { .. } => Err((Code::BadRequest, "hello was said".into())),
        Op::Open { room_key, video } => {
            if session.is_some() {
                return Err((Code::AlreadyOpen, "one session for each connection".into()));
            }
            let config = SessionConfig {
                room_key,
                relay_url: relay_url.clone(),
                video: VideoConfig { width: video.width, height: video.height, fps: video.fps },
            };
            let opened = Session::open(config).await.map_err(failure)?;
            let reply = control::opened(&opened.endpoint_id(), PROTOCOL, &opened.origin());
            *session = Some(opened);
            Ok(reply)
        }
        Op::Origin => Ok(serde_json::to_value(control::origin_json(&open(session)?.origin())).unwrap_or_default()),
        Op::SetAudience { endpoint_ids } => {
            open(session)?.set_audience(&endpoint_ids).map_err(failure)?;
            Ok(json!({}))
        }
        Op::SetPublishing { audio, video } => {
            open(session)?.set_publishing(audio, video).await.map_err(failure)?;
            Ok(json!({}))
        }
        Op::Subscribe { sub, origin, max_height } => {
            let session = open(session)?;
            if subs.get(&sub).is_some_and(|s| !s.is_closed()) {
                return Err((Code::SubInUse, format!("subscription {sub} is in use")));
            }
            let origin = control::origin_of(&origin).ok_or((Code::BadRequest, "an address does not parse".to_string()))?;
            let (tx, rx) = mpsc::unbounded_channel();
            tokio::spawn(forward(sub, session.subscribe(origin, max_height), rx, out.clone()));
            subs.insert(sub, tx);
            Ok(json!({}))
        }
        Op::SetMaxHeight { sub, max_height } => {
            open(session)?;
            let live = subs.get(&sub).ok_or_else(|| unknown_sub(sub))?;
            live.send(SubCommand::SetMaxHeight(max_height)).map_err(|_| unknown_sub(sub))?;
            Ok(json!({}))
        }
        Op::Unsubscribe { sub } => {
            open(session)?;
            let live = subs.get(&sub).ok_or_else(|| unknown_sub(sub))?;
            live.send(SubCommand::Close).map_err(|_| unknown_sub(sub))?;
            Ok(json!({}))
        }
        Op::Stats => Ok(control::publish_stats(&open(session)?.stats(), out.counters.snapshot())),
        Op::SubStats { sub } => {
            open(session)?;
            let live = subs.get(&sub).ok_or_else(|| unknown_sub(sub))?;
            let (tx, rx) = oneshot::channel();
            live.send(SubCommand::Stats(tx)).map_err(|_| unknown_sub(sub))?;
            let stats = rx.await.map_err(|_| unknown_sub(sub))?;
            Ok(control::sub_stats(&stats))
        }
        Op::Close => Ok(json!({})),
    }
}

/// Carries one subscription's events to the page until it ends. It ends when
/// the subscription does, or when the connection drops its command channel.
async fn forward(
    sub: u32,
    mut subscription: Subscription,
    mut commands: mpsc::UnboundedReceiver<SubCommand>,
    out: Out,
) {
    loop {
        tokio::select! {
            event = subscription.next() => match event {
                Some(SubscriptionEvent::State(state)) => out.control(control::state_event(sub, &state)),
                Some(SubscriptionEvent::Video(frame)) => out.media(&Media::Video {
                    sub,
                    width: frame.width as u16,
                    height: frame.height as u16,
                    data: frame.data,
                }),
                Some(SubscriptionEvent::Audio(block)) => out.media(&Media::Audio { sub, samples: block.samples }),
                None => return,
            },
            command = commands.recv() => match command {
                Some(SubCommand::SetMaxHeight(height)) => subscription.set_max_height(height),
                Some(SubCommand::Stats(reply)) => { let _ = reply.send(subscription.stats().await); }
                Some(SubCommand::Close) => subscription.close(),
                None => return,
            },
        }
    }
}
