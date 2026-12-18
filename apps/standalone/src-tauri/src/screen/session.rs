//! One screen capture: a portal session and the pipeline that reads its
//! stream into a frame slot (spec 5.1). The interface a later consumer (an
//! iroh-live sender, G4) uses as well as the Tauri commands.

use std::sync::Arc;

use ashpd::WindowIdentifier;
use futures_util::StreamExt;
use tokio::sync::oneshot;

use super::frame::FrameSlot;
use super::pipeline::{FrameStream, Negotiated};
use super::policy::{OpenError, Spec};
use super::portal::{self, PortalSession, SourceKind};

/// An open capture. Dropping it stops the pipeline, ends the slot and
/// closes the portal session.
pub struct ScreenSession {
    // `Drop` tells the pipeline to stop before the portal closes, but the
    // stop is a message the frame thread reads between its steps
    // (`Ctl::Stop`), so the portal can close while the pipelines are
    // still on their way to Null. The PipeWire fd stays open until the
    // frame thread has set the capture pipeline to Null.
    stream: Option<FrameStream>,
    slot: Option<Arc<FrameSlot>>,
    closed_watch: Option<oneshot::Sender<()>>,
    portal: PortalSession,
}

impl ScreenSession {
    /// Runs the portal flow (the user's dialog, modal to `parent` where the
    /// window system lets the portal take one).
    pub async fn open(parent: Option<&WindowIdentifier>) -> Result<Self, OpenError> {
        let portal = portal::open(parent).await?;
        Ok(Self { stream: None, slot: None, closed_watch: None, portal })
    }

    pub fn source_kind(&self) -> SourceKind {
        self.portal.source_kind
    }

    /// Starts the pipeline into `slot` and waits until the source negotiated
    /// its format. The slot is ended when the pipeline or the portal session
    /// ends. Once only.
    pub async fn frames(&mut self, spec: Spec, slot: Arc<FrameSlot>) -> Result<Negotiated, String> {
        let fd = self.portal.fd.take().ok_or("frames already started")?;
        let node = self.portal.node;
        let s = slot.clone();
        let (stream, negotiated) = tokio::task::spawn_blocking(move || FrameStream::pipewire(fd, node, spec, s))
            .await
            .map_err(|e| e.to_string())??;
        self.stream = Some(stream);
        self.slot = Some(slot.clone());
        // The desktop's own stop control closes the portal session.
        if let Some(session) = self.portal.session() {
            let (tx, rx) = oneshot::channel::<()>();
            self.closed_watch = Some(tx);
            tokio::spawn(async move {
                let closed = async {
                    if let Ok(mut signals) = session.receive_closed().await {
                        signals.next().await;
                        true
                    } else {
                        false
                    }
                };
                tokio::select! {
                    c = closed => if c {
                        log::info!("screen capture: the portal session was closed");
                        slot.end();
                    },
                    _ = rx => {}
                }
            });
        }
        Ok(negotiated)
    }

    pub fn set_spec(&self, spec: Spec) {
        if let Some(s) = &self.stream {
            s.set_spec(spec);
        }
    }

    /// Whether the capture ended (pipeline error or end, or the portal
    /// session closed). Part of the interface for a later consumer (G4);
    /// the commands read the slot instead.
    #[allow(dead_code)]
    pub fn ended(&self) -> bool {
        self.slot.as_ref().is_some_and(|s| s.is_ended())
    }
}

impl Drop for ScreenSession {
    fn drop(&mut self) {
        self.stream.take();
        if let Some(s) = &self.slot {
            s.end();
        }
        self.closed_watch.take();
    }
}
