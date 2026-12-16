//! One session: one iroh endpoint and one iroh-live node, for one room visit.
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, RwLock,
    },
    time::Duration,
};

use iroh::{
    address_lookup::memory::MemoryLookup, endpoint::Builder, protocol::Router, Endpoint, RelayMode,
    RelayUrl,
};
use iroh_live::{
    layout::LiveLayout,
    media::{
        audio, video, AudioEncoding, RenditionState, AudioFormat, AudioSource, LocalBroadcast, VideoEncoding,
        VideoFormat, VideoRendition, VideoSource,
    },
    moq_net::Timestamp,
    node::policy::{self, PeerRequest},
    EndpointConfig, Node, NodeConfig,
};

use crate::{
    broadcast_name, ladder_for, Audience, AudioBlock, Error, I420Frame, Origin,
    SessionConfig, Subscription, AUDIO_BLOCK_SAMPLES, AUDIO_SAMPLE_RATE,
};

/// The keyframe interval: how long a new reader waits for a picture. Not liveness.
pub const JOIN_INTERVAL: Duration = Duration::from_secs(1);

type VideoSender = iroh_live::media::FrameSender<video::Frame>;
type AudioSender = iroh_live::media::FrameSender<audio::Frame>;

/// What a session pushed so far.
#[derive(Debug, Clone, PartialEq)]
pub struct PublishStats {
    /// Frames accepted while video was on.
    pub video_frames_pushed: u64,
    pub audio_blocks_pushed: u64,
    /// The encoder of a rendition that is being read, such as `openh264`.
    pub encoder: Option<String>,
    pub source_fps: Option<f32>,
}

/// What is being published now. `None`: that kind is off.
#[derive(Default)]
struct Publishing {
    video: Option<VideoSender>,
    audio: Option<AudioSender>,
}

/// A session. Cheap to clone: the clones are one session.
#[derive(Clone)]
pub struct Session {
    inner: Arc<Inner>,
}

struct Inner {
    config: SessionConfig,
    endpoint: Endpoint,
    node: Node,
    router: Router,
    lookup: MemoryLookup,
    layout: LiveLayout,
    name: String,
    broadcast: LocalBroadcast,
    audience: Arc<RwLock<Audience>>,
    publishing: Mutex<Publishing>,
    video_frames_pushed: AtomicU64,
    audio_blocks_pushed: AtomicU64,
    closed: AtomicBool,
}

/// The largest picture the host can push, and the wire's own limit
/// (`MAX_MESSAGE_BYTES` in `crates/weave-live-bridge/src/wire.rs`).
const MAX_WIDTH: u32 = 1920;
const MAX_HEIGHT: u32 = 1080;

/// Refuses a size I420 cannot hold, a size above the limit and a zero rate.
fn check_video(video: &crate::VideoConfig) -> Result<(), Error> {
    let crate::VideoConfig { width, height, fps } = *video;
    let bad = |why: &str| Err(Error::BadConfig(format!("{width}x{height} at {fps}: {why}")));
    if width == 0 || height == 0 || width % 2 == 1 || height % 2 == 1 {
        return bad("the width and height are even and above zero");
    }
    if width > MAX_WIDTH || height > MAX_HEIGHT {
        return bad("the size is above 1920x1080");
    }
    if fps == 0 {
        return bad("the rate is above zero");
    }
    Ok(())
}

impl Session {
    /// Binds a new endpoint with a new key. Nothing is published yet.
    pub async fn open(config: SessionConfig) -> Result<Session, Error> {
        check_video(&config.video)?;
        let bind = |e: &dyn std::fmt::Display| Error::Bind(e.to_string());
        let lookup = MemoryLookup::new();
        let mut builder = EndpointConfig::default()
            .apply(Builder::empty())
            .clear_address_lookup()
            .address_lookup(lookup.clone());
        // One relay, the host's. The n0 address lookup is cleared above and never
        // runs: the host announces addresses. Direct paths stay on.
        builder = match &config.relay_url {
            Some(url) => {
                let url: RelayUrl = url.parse().map_err(|e| bind(&e))?;
                builder.relay_mode(RelayMode::custom([url]))
            }
            None => builder.relay_mode(RelayMode::Disabled),
        };
        let endpoint = builder.bind().await.map_err(|e| bind(&e))?;
        let layout = LiveLayout::default();
        let audience = Arc::new(RwLock::new(Audience::new()));
        let allowed = audience.clone();
        let granting = layout.clone();
        // Every peer may publish under its own path, so we can read any origin.
        // Only the audience may subscribe, so only it can read us. No session
        // is refused: a refusal would also cut our own reading of that peer.
        let policy = policy::from_fn(move |request: &PeerRequest| {
            let mut grant = iroh_live::layout::grant(&granting, *request.peer());
            if !allowed.read().unwrap().allows(&request.peer().to_string()) {
                grant.subscribe = Default::default();
            }
            Ok(grant.into())
        });
        let node = Node::new(
            endpoint.clone(),
            NodeConfig::default().with_policy(policy).with_layout(layout.clone()),
        );
        let router = node.mount(Router::builder(endpoint.clone())).spawn();
        let name = broadcast_name(&config.room_key);
        let broadcast: LocalBroadcast =
            layout.publish(&node, &name).map_err(|e| Error::Publish(e.to_string()))?;
        Ok(Session {
            inner: Arc::new(Inner {
                config,
                endpoint,
                node,
                router,
                lookup,
                layout,
                name,
                broadcast,
                audience,
                publishing: Mutex::new(Publishing::default()),
                video_frames_pushed: AtomicU64::new(0),
                audio_blocks_pushed: AtomicU64::new(0),
                closed: AtomicBool::new(false),
            }),
        })
    }

    /// This session's iroh endpoint id, as 64 hex characters.
    pub fn endpoint_id(&self) -> String {
        self.inner.endpoint.id().to_string()
    }

    /// This session as other seats address it.
    pub fn origin(&self) -> Origin {
        Origin {
            endpoint_id: self.endpoint_id(),
            relay_url: self.inner.config.relay_url.clone(),
            direct_addrs: self.inner.endpoint.addr().ip_addrs().copied().collect(),
        }
    }

    fn open_or_closed(&self) -> Result<(), Error> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(Error::Closed);
        }
        Ok(())
    }

    /// Turns each kind on or off. A kind that is on is encoded only while a reader exists.
    pub async fn set_publishing(&self, audio: bool, video: bool) -> Result<(), Error> {
        self.open_or_closed()?;
        let publish = |e: &dyn std::fmt::Display| Error::Publish(e.to_string());
        let inner = &self.inner;
        let mut now = inner.publishing.lock().unwrap();
        let video_was_on = now.video.is_some();
        match (video, now.video.is_some()) {
            (true, false) => {
                let c = inner.config.video;
                let size = video::Size::new(c.width, c.height);
                let rate = video::FrameRate::new(c.fps, 1).map_err(|e| publish(&e))?;
                let (tx, source) = VideoSource::push(VideoFormat { size, rate });
                let rungs = ladder_for(&c).into_iter().map(|rung| {
                    let mut r = VideoRendition::new(rung.name);
                    // The top rung has no size of its own: it is the source's.
                    if rung.height != c.height {
                        r.size = Some(video::Size::new(rung.width, rung.height));
                    }
                    r.config.join = JOIN_INTERVAL;
                    r
                });
                inner.broadcast.set_video(source, VideoEncoding::ladder(rungs)).map_err(|e| publish(&e))?;
                now.video = Some(tx);
            }
            (false, true) => {
                inner.broadcast.clear_video();
                now.video = None;
            }
            (true, true) | (false, false) => {}
        }
        match (audio, now.audio.is_some()) {
            (true, false) => {
                let format = AudioFormat { sample_rate: AUDIO_SAMPLE_RATE, layout: audio::Layout::Mono };
                let (tx, source) = AudioSource::push(format);
                if let Err(e) = inner.broadcast.set_audio(source, AudioEncoding::voice()) {
                    // Both kinds or neither: video that this call turned on goes off again.
                    if video && !video_was_on {
                        inner.broadcast.clear_video();
                        now.video = None;
                    }
                    return Err(publish(&e));
                }
                now.audio = Some(tx);
            }
            (false, true) => {
                inner.broadcast.clear_audio();
                now.audio = None;
            }
            (true, true) | (false, false) => {}
        }
        Ok(())
    }

    /// Makes `endpoint_ids` the only endpoints that can read this session's
    /// broadcast. A reader that left the list is cut, and one that joined can read.
    /// An id that does not parse is skipped and the rest are admitted. The
    /// answer is the list of skipped ids, in the order given.
    pub fn set_audience(&self, endpoint_ids: &[String]) -> Result<Vec<String>, Error> {
        self.open_or_closed()?;
        let mut peers = Vec::new();
        let mut skipped = Vec::new();
        for id in endpoint_ids {
            match parse_id(id) {
                Some(peer) => peers.push(peer),
                None => skipped.push(id.clone()),
            }
        }
        // The audience holds each id in the one form that `to_string` gives.
        let ids: Vec<String> = peers.iter().map(|p| p.to_string()).collect();
        let change = self.inner.audience.write().unwrap().replace(&ids);
        for id in change.added.iter().chain(&change.removed) {
            if let Some(peer) = parse_id(id) {
                self.inner.node.reauthorize(peer);
            }
        }
        Ok(skipped)
    }

    /// Hands over one frame. Dropped without an error while video is off.
    pub fn push_video(&self, frame: I420Frame) -> Result<(), Error> {
        self.open_or_closed()?;
        let c = self.inner.config.video;
        if (frame.width, frame.height) != (c.width, c.height) {
            return Err(Error::FrameSize { expected: (c.width, c.height), got: (frame.width, frame.height) });
        }
        let publishing = self.inner.publishing.lock().unwrap();
        let Some(tx) = &publishing.video else { return Ok(()) };
        let size = video::Size::new(frame.width, frame.height);
        let i420 = video::I420::new(size, frame.data).map_err(|e| Error::Publish(e.to_string()))?;
        let at = Timestamp::from_micros(frame.capture_micros).map_err(|e| Error::Publish(e.to_string()))?;
        if tx.push(video::Frame::new(at, video::Surface::I420(i420))).is_ok() {
            self.inner.video_frames_pushed.fetch_add(1, Ordering::Relaxed);
        }
        Ok(())
    }

    /// Hands over 20 ms of sound. Dropped without an error while audio is off.
    pub fn push_audio(&self, block: AudioBlock) -> Result<(), Error> {
        self.open_or_closed()?;
        if block.samples.len() != AUDIO_BLOCK_SAMPLES {
            return Err(Error::AudioBlockSize { got: block.samples.len() });
        }
        let publishing = self.inner.publishing.lock().unwrap();
        let Some(tx) = &publishing.audio else { return Ok(()) };
        let bytes: Vec<u8> = block.samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        let at = Timestamp::from_micros(block.capture_micros).map_err(|e| Error::Publish(e.to_string()))?;
        if tx.push(audio::Frame::new(at, bytes.into())).is_ok() {
            self.inner.audio_blocks_pushed.fetch_add(1, Ordering::Relaxed);
        }
        Ok(())
    }

    /// Starts to read `origin`'s broadcast in this room. Never blocks: the
    /// subscription's events say how it goes.
    pub fn subscribe(&self, origin: Origin, max_height: u32) -> Subscription {
        let inner = &self.inner;
        let mut peer: Result<iroh::EndpointId, String> =
            parse_id(&origin.endpoint_id).ok_or_else(|| format!("not an endpoint id: {}", origin.endpoint_id));
        // A relay that the origin names is used only if it is this session's own.
        // Any other URL would make this endpoint contact a host that a peer chose.
        let relay = |url: &Option<String>| url.as_deref().map(str::parse::<RelayUrl>);
        let own = relay(&inner.config.relay_url).and_then(Result::ok);
        match relay(&origin.relay_url) {
            Some(named) if named.as_ref().ok() != own.as_ref() => {
                peer = peer.and(Err("the origin names another relay".to_string()));
            }
            Some(_) | None => {}
        }
        if let Ok(peer) = peer {
            let mut addr = iroh::EndpointAddr::new(peer);
            if let (Some(_), Some(url)) = (&origin.relay_url, own) {
                addr = addr.with_relay_url(url);
            }
            for ip in origin.direct_addrs {
                addr = addr.with_ip_addr(ip);
            }
            inner.lookup.add_endpoint_info(addr);
        }
        Subscription::start(
            inner.node.clone(),
            inner.layout.clone(),
            inner.name.clone(),
            peer,
            max_height,
            inner.closed.load(Ordering::SeqCst),
        )
    }

    /// What this session pushed, and what encodes it.
    pub fn stats(&self) -> PublishStats {
        let status = self.inner.broadcast.status().borrow().clone();
        let encoder = status.renditions.values().find_map(|state| match state {
            RenditionState::Encoding { encoder } => Some(encoder.clone()),
            RenditionState::Idle | RenditionState::Failed(_) => None,
        });
        PublishStats {
            video_frames_pushed: self.inner.video_frames_pushed.load(Ordering::Relaxed),
            audio_blocks_pushed: self.inner.audio_blocks_pushed.load(Ordering::Relaxed),
            encoder,
            source_fps: self.inner.broadcast.stats().source_fps,
        }
    }

    /// Ends the session. Every later call returns [`Error::Closed`].
    pub async fn close(&self) {
        if self.inner.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let i = &self.inner;
        shutdown(i.node.clone(), i.router.clone(), i.endpoint.clone()).await;
    }
}

async fn shutdown(node: Node, router: Router, endpoint: Endpoint) {
    node.shutdown().await;
    let _ = router.shutdown().await;
    endpoint.close().await;
}

/// A session that is dropped without `close()` closes the same way. Its
/// subscriptions hold the node, so without this they keep the endpoint alive.
impl Drop for Inner {
    fn drop(&mut self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(shutdown(self.node.clone(), self.router.clone(), self.endpoint.clone()));
        }
    }
}

/// An endpoint id in either letter case.
fn parse_id(id: &str) -> Option<iroh::EndpointId> {
    id.parse().or_else(|_| id.to_lowercase().parse()).ok()
}

