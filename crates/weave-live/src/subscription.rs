//! Reading one origin's broadcast.
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use iroh_live::{
    layout::LiveLayout,
    media::{AudioMode, Delay, PlayerConfig, RenditionMode, SubscriptionExt},
    BroadcastTicket, Node,
};
use tokio::sync::{mpsc, watch};

use iroh_live::media::{audio, AudioFormat};
use crate::{path_kind, pick_rendition, AudioBlock, I420Frame, PathKind, AUDIO_BLOCK_SAMPLES, AUDIO_SAMPLE_RATE};

/// The player's hold. Not liveness: it trades delay for smooth playout, and
/// 60 to 100 ms are the values of every Stage 0 run.
pub const PLAYOUT_DELAY_MIN: Duration = Duration::from_millis(60);
pub const PLAYOUT_DELAY_MAX: Duration = Duration::from_millis(100);

/// How many events wait for a slow reader before video frames are dropped.
const EVENT_QUEUE: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubscriptionState {
    /// Dialing the origin, or waiting for its catalog.
    Connecting,
    /// A session to the origin is up and its catalog was read.
    Connected,
    /// The subscription ended by an error. No event follows.
    Failed { reason: String },
    /// The subscription was closed here. No event follows.
    Closed,
}

#[derive(Debug, Clone)]
pub enum SubscriptionEvent {
    State(SubscriptionState),
    /// A decoded frame. `capture_micros` is 0: the broadcast re-anchors
    /// timestamps, so the sender's capture time does not arrive.
    Video(I420Frame),
    Audio(AudioBlock),
}

/// What a subscription received so far, and how.
#[derive(Debug, Clone, PartialEq)]
pub struct SubscriptionStats {
    pub path: PathKind,
    /// The rendition on screen.
    pub rendition: Option<String>,
    /// The decoder in use, such as `openh264`.
    pub decoder: Option<String>,
    /// Frames handed to the reader.
    pub video_frames: u64,
    /// Frames dropped because the reader was slow.
    pub video_frames_dropped: u64,
    /// Frames lost because they did not convert to I420.
    pub video_frames_failed: u64,
    pub audio_blocks: u64,
    /// Blocks dropped because the reader was slow.
    pub audio_blocks_dropped: u64,
    /// How far behind the live edge the player runs.
    pub playout_delay_ms: Option<f64>,
    /// iroh's round-trip estimate for the selected path of the connection
    /// the broadcast is read over (`Session::network_paths`), read every
    /// `RTT_READ_EVERY`. `None` before the first read, and while no direct
    /// session serves the broadcast (a media relay does).
    pub rtt_ms: Option<f64>,
}

/// What the player last reported: the rendition, the decoder, the delay in ms.
type PlayerReport = (Option<String>, Option<String>, Option<f64>);

/// How many arrivals, video frames or audio blocks, pass between two reads of
/// the player's report. A voice-only origin has no frames, so audio counts too.
/// Reporting cadence, not liveness.
const REPORT_EVERY_ARRIVALS: u64 = 15;

/// How often the round-trip time of the serving connection is read. It
/// does not wait for arrivals: an origin sending only a heartbeat delivers
/// one audio block a second. Reporting cadence, not liveness.
const RTT_READ_EVERY: Duration = Duration::from_secs(1);

pub struct Subscription {
    endpoint: iroh::Endpoint,
    peer: Option<iroh::EndpointId>,
    events: mpsc::Receiver<SubscriptionEvent>,
    shared: Arc<Shared>,
    task: tokio::task::JoinHandle<()>,
}

pub(crate) struct Shared {
    pub(crate) max_height: watch::Sender<u32>,
    pub(crate) video_frames: AtomicU64,
    pub(crate) video_frames_dropped: AtomicU64,
    pub(crate) video_frames_failed: AtomicU64,
    pub(crate) audio_blocks: AtomicU64,
    pub(crate) audio_blocks_dropped: AtomicU64,
    report: watch::Sender<PlayerReport>,
    rtt_ms: watch::Sender<Option<f64>>,
    closing: tokio::sync::Notify,
}

impl Subscription {
    pub(crate) fn start(
        node: Node,
        layout: LiveLayout,
        name: String,
        peer: Result<iroh::EndpointId, String>,
        max_height: u32,
        session_closed: bool,
    ) -> Subscription {
        let (tx, events) = mpsc::channel(EVENT_QUEUE);
        let endpoint = node.endpoint().clone();
        let peer_id = peer.as_ref().ok().copied();
        let shared = Arc::new(Shared {
            max_height: watch::Sender::new(max_height),
            video_frames: AtomicU64::new(0),
            video_frames_dropped: AtomicU64::new(0),
            video_frames_failed: AtomicU64::new(0),
            audio_blocks: AtomicU64::new(0),
            audio_blocks_dropped: AtomicU64::new(0),
            report: watch::Sender::new((None, None, None)),
            rtt_ms: watch::Sender::new(None),
            closing: tokio::sync::Notify::new(),
        });
        let task = tokio::spawn({
            let shared = shared.clone();
            async move {
                let _ = tx.send(SubscriptionEvent::State(SubscriptionState::Connecting)).await;
                let end = tokio::select! {
                    r = async {
                        if session_closed {
                            return Err("the session is closed".to_string());
                        }
                        run(&node, &layout, &name, peer?, &tx, &shared).await
                    } => match r {
                        Ok(()) => SubscriptionState::Failed { reason: "the broadcast ended".into() },
                        Err(reason) => SubscriptionState::Failed { reason },
                    },
                    _ = shared.closing.notified() => SubscriptionState::Closed,
                };
                let _ = tx.send(SubscriptionEvent::State(end)).await;
            }
        });
        Subscription { endpoint, peer: peer_id, events, shared, task }
    }

    /// The next event. `None` after `Failed` or `Closed`.
    pub async fn next(&mut self) -> Option<SubscriptionEvent> {
        self.events.recv().await
    }

    /// The tallest picture the reader wants.
    pub fn set_max_height(&self, height: u32) {
        self.shared.max_height.send_replace(height);
    }

    /// A snapshot of the counters, the player's last report and the path in use.
    pub async fn stats(&self) -> SubscriptionStats {
        let active: Vec<(bool, bool)> = match self.peer {
            Some(peer) => self
                .endpoint
                .remote_info(peer)
                .await
                .iter()
                .flat_map(|info| info.addrs())
                .filter(|a| matches!(a.usage(), iroh::endpoint::TransportAddrUsage::Active))
                .map(|a| (a.addr().is_ip(), a.addr().is_relay()))
                .collect(),
            None => vec![],
        };
        let (rendition, decoder, playout_delay_ms) = self.shared.report.borrow().clone();
        SubscriptionStats {
            path: path_kind(&active),
            rendition,
            decoder,
            video_frames: self.shared.video_frames.load(Ordering::Relaxed),
            video_frames_dropped: self.shared.video_frames_dropped.load(Ordering::Relaxed),
            video_frames_failed: self.shared.video_frames_failed.load(Ordering::Relaxed),
            audio_blocks: self.shared.audio_blocks.load(Ordering::Relaxed),
            audio_blocks_dropped: self.shared.audio_blocks_dropped.load(Ordering::Relaxed),
            playout_delay_ms,
            rtt_ms: *self.shared.rtt_ms.borrow(),
        }
    }

    /// Stops reading. The event stream ends with `Closed`.
    pub fn close(&self) {
        self.shared.closing.notify_one();
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn run(
    node: &Node,
    layout: &LiveLayout,
    name: &str,
    peer: iroh::EndpointId,
    tx: &mpsc::Sender<SubscriptionEvent>,
    shared: &Shared,
) -> Result<(), String> {
    let e = |e: &dyn std::fmt::Display| e.to_string();
    let path = layout.path(peer, name).map_err(|x| e(&x))?;
    let ticket = BroadcastTicket::at(peer, path);
    let subscription = node.subscribe_ticket(&ticket).await.map_err(|x| e(&x))?;
    let remote = subscription.remote_broadcast();
    let mut catalog = remote.catalog();
    catalog.wait_for(|c| c.is_some()).await.map_err(|x| e(&x))?;
    let _ = tx.send(SubscriptionEvent::State(SubscriptionState::Connected)).await;

    let mut max_height = shared.max_height.subscribe();
    // The rendition for the catalog and the limit as they are now.
    type CatalogRx = watch::Receiver<Option<std::sync::Arc<iroh_live::media::Catalog>>>;
    let pick = |catalog: &CatalogRx, max_height: &watch::Receiver<u32>| {
        let available = renditions(catalog.borrow().as_deref());
        match pick_rendition(&available, *max_height.borrow()) {
            Some(name) => RenditionMode::Pinned(name),
            None => RenditionMode::Auto,
        }
    };
    let config = PlayerConfig::default()
        .with_rendition(pick(&catalog, &max_height))
        .with_latency(Delay { min: Some(PLAYOUT_DELAY_MIN), max: Some(PLAYOUT_DELAY_MAX) })
        .with_audio(AudioMode::Decode);
    let player = remote.play(config).map_err(|x| e(&x))?;
    let mut video = player.video_frames();
    let mut audio = player.audio_frames();
    let mut seen = 0u64;
    let mut reblock = crate::reblock::Reblock::default();
    let mut rtt_tick = tokio::time::interval(RTT_READ_EVERY);
    rtt_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = rtt_tick.tick() => {
                shared.rtt_ms.send_replace(selected_rtt_ms(&subscription));
            }
            changed = max_height.changed() => {
                if changed.is_err() { return Ok(()) }
                player.set_rendition(pick(&catalog, &max_height));
            }
            changed = catalog.changed() => {
                if changed.is_err() { return Ok(()) }
                player.set_rendition(pick(&catalog, &max_height));
            }
            frame = video.next() => {
                let Some(frame) = frame else { return Ok(()) };
                seen += 1;
                if seen % REPORT_EVERY_ARRIVALS == 1 { read_report(&player, shared) }
                // One frame that does not convert is lost. The subscription goes on.
                let Ok(i420) = frame.surface.to_i420() else {
                    shared.video_frames_failed.fetch_add(1, Ordering::Relaxed);
                    continue;
                };
                let out = I420Frame {
                    width: i420.width(),
                    height: i420.height(),
                    data: i420.into_owned().into_data(),
                    capture_micros: 0,
                };
                match tx.try_send(SubscriptionEvent::Video(out)) {
                    Ok(()) => { shared.video_frames.fetch_add(1, Ordering::Relaxed); }
                    Err(mpsc::error::TrySendError::Full(_)) => { shared.video_frames_dropped.fetch_add(1, Ordering::Relaxed); }
                    Err(mpsc::error::TrySendError::Closed(_)) => return Ok(()),
                }
            }
            block = audio.next() => {
                let Some(block) = block else { return Ok(()) };
                seen += 1;
                if seen % REPORT_EVERY_ARRIVALS == 1 { read_report(&player, shared) }
                // A reader plays 960-sample blocks of 48 kHz mono. Another format is not played.
                let mono_48k = AudioFormat { sample_rate: AUDIO_SAMPLE_RATE, layout: audio::Layout::Mono };
                if block.format != mono_48k {
                    shared.audio_blocks_dropped.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                for samples in reblock.push(&block.samples, AUDIO_BLOCK_SAMPLES) {
                    let out = AudioBlock { samples, capture_micros: 0 };
                    // Never wait for a slow reader: waiting delivers this audio late
                    // and stops the video arm from running, so it drops nothing.
                    match tx.try_send(SubscriptionEvent::Audio(out)) {
                        Ok(()) => { shared.audio_blocks.fetch_add(1, Ordering::Relaxed); }
                        Err(mpsc::error::TrySendError::Full(_)) => { shared.audio_blocks_dropped.fetch_add(1, Ordering::Relaxed); }
                        Err(mpsc::error::TrySendError::Closed(_)) => return Ok(()),
                    }
                }
            }
        }
    }
}

/// The round-trip estimate of the selected path of the session serving the
/// broadcast, in ms. `None` when no direct session serves it.
fn selected_rtt_ms(subscription: &iroh_live::node::Subscription) -> Option<f64> {
    let session = subscription.session()?;
    let paths = session.network_paths();
    let path = paths.iter().find(|p| p.selected)?;
    Some(path.rtt.as_secs_f64() * 1000.0)
}

/// Stores what the player reports now.
fn read_report(player: &iroh_live::media::Player, shared: &Shared) {
    let status = player.status().borrow().clone();
    let delay = player.stats().latency.as_secs_f64() * 1000.0;
    shared.report.send_replace((status.rendition, status.decoder, Some(delay)));
}

/// The video renditions a catalog offers, as `(name, height)`.
fn renditions(catalog: Option<&iroh_live::media::Catalog>) -> Vec<(String, u32)> {
    let Some(catalog) = catalog else { return vec![] };
    catalog
        .video
        .renditions
        .iter()
        .filter_map(|(name, config)| Some((name.clone(), config.coded_height?)))
        .collect()
}
