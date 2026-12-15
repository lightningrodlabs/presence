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

use crate::{pick_rendition, AudioBlock, I420Frame};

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

pub struct Subscription {
    events: mpsc::Receiver<SubscriptionEvent>,
    shared: Arc<Shared>,
    task: tokio::task::JoinHandle<()>,
}

pub(crate) struct Shared {
    pub(crate) max_height: watch::Sender<u32>,
    pub(crate) video_frames: AtomicU64,
    pub(crate) video_frames_dropped: AtomicU64,
    pub(crate) audio_blocks: AtomicU64,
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
        let shared = Arc::new(Shared {
            max_height: watch::Sender::new(max_height),
            video_frames: AtomicU64::new(0),
            video_frames_dropped: AtomicU64::new(0),
            audio_blocks: AtomicU64::new(0),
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
        Subscription { events, shared, task }
    }

    /// The next event. `None` after `Failed` or `Closed`.
    pub async fn next(&mut self) -> Option<SubscriptionEvent> {
        self.events.recv().await
    }

    /// The tallest picture the reader wants.
    pub fn set_max_height(&self, height: u32) {
        self.shared.max_height.send_replace(height);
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
    loop {
        tokio::select! {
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
                let i420 = frame.surface.to_i420().map_err(|x| e(&x))?;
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
                let out = AudioBlock { samples: block.samples.to_vec(), capture_micros: 0 };
                if tx.send(SubscriptionEvent::Audio(out)).await.is_err() {
                    return Ok(());
                }
                shared.audio_blocks.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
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
