//! The `screen_capture_*` commands (spec 5.2) over one capture at a time.
//! The page side is `ui/src/host/native-screen-source.ts`.

use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use tauri::State;
use tokio::time::{Duration, Instant};

use super::frame::FrameSlot;
use super::pipeline;
use super::policy::{decide_availability, Availability, CaptureError, Reason, Spec};
use super::portal::{self, SourceKind};
use super::session::ScreenSession;

/// A session with no `next_frame` call open and none for this long stops
/// itself, and a start may replace it. Serves releasing a capture whose page
/// is gone (a reload, a crash); NOT liveness of any peer.
pub const SESSION_IDLE_STOP_MS: u64 = 10_000;

/// What the session table needs of a capture. Dropping it stops it.
pub trait Capture: Send + Sync + 'static {
    fn slot(&self) -> &FrameSlot;
    fn set_spec(&self, spec: Spec);
}

struct Entry<C> {
    id: u32,
    capture: Arc<C>,
    open_pulls: usize,
    /// The start, or the end of the last `next_frame` call.
    last_pull: Instant,
}

impl<C: Capture> Entry<C> {
    fn idle(&self, now: Instant) -> bool {
        self.open_pulls == 0 && now.duration_since(self.last_pull) >= Duration::from_millis(SESSION_IDLE_STOP_MS)
    }
}

struct Inner<C> {
    entry: Option<Entry<C>>,
    starting: bool,
    next_id: u32,
}

/// At most one capture, its id, and the pulls on it.
pub struct Sessions<C> {
    inner: Arc<Mutex<Inner<C>>>,
}

impl<C> Default for Sessions<C> {
    fn default() -> Self {
        Self { inner: Arc::new(Mutex::new(Inner { entry: None, starting: false, next_id: 1 })) }
    }
}

fn lock<C>(m: &Mutex<Inner<C>>) -> MutexGuard<'_, Inner<C>> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn ended() -> CaptureError {
    CaptureError::new(Reason::Ended, None)
}

/// Ends a removed session's slot, so an open `next_frame` call returns
/// `ended` at once and releases the capture, which then drops and stops.
fn retire<C: Capture>(e: Entry<C>) {
    e.capture.slot().end();
}

/// Clears `starting` when a start finishes or is dropped.
struct Starting<C>(Arc<Mutex<Inner<C>>>);
impl<C> Drop for Starting<C> {
    fn drop(&mut self) {
        lock(&self.0).starting = false;
    }
}

/// Counts an open `next_frame` call; its end is the session's last pull.
struct Pull<C> {
    inner: Arc<Mutex<Inner<C>>>,
    id: u32,
}
impl<C> Drop for Pull<C> {
    fn drop(&mut self) {
        let mut g = lock(&self.inner);
        if let Some(e) = g.entry.as_mut().filter(|e| e.id == self.id) {
            e.open_pulls = e.open_pulls.saturating_sub(1);
            e.last_pull = Instant::now();
        }
    }
}

impl<C: Capture> Sessions<C> {
    /// Opens a capture with `open` and makes it the session. An existing
    /// session is replaced when it is idle or ended, else the start is
    /// refused with `failed`/`busy`.
    pub async fn start<T>(
        &self,
        open: impl Future<Output = Result<(C, T), CaptureError>>,
    ) -> Result<(u32, T), CaptureError> {
        let busy = || CaptureError::new(Reason::Failed, Some("busy".into()));
        let replaced = {
            let mut g = lock(&self.inner);
            if g.starting {
                return Err(busy());
            }
            let now = Instant::now();
            let replaced = match &g.entry {
                Some(e) if e.idle(now) || e.capture.slot().is_ended() => g.entry.take(),
                Some(_) => return Err(busy()),
                None => None,
            };
            g.starting = true;
            replaced
        };
        if let Some(e) = replaced {
            log::info!("screen capture {} replaced by a new start", e.id);
            retire(e);
        }
        let guard = Starting(self.inner.clone());
        let (capture, extra) = open.await?;
        let id = {
            let mut g = lock(&self.inner);
            let id = g.next_id;
            g.next_id = g.next_id.checked_add(1).unwrap_or(1);
            g.entry = Some(Entry { id, capture: Arc::new(capture), open_pulls: 0, last_pull: Instant::now() });
            id
        };
        drop(guard);
        tokio::spawn(watchdog(self.inner.clone(), id));
        Ok((id, extra))
    }

    /// The held frame once its seq is above `after_seq`; `ended` for an
    /// unknown or ended session.
    pub async fn next_frame(&self, id: u32, after_seq: u32) -> Result<Vec<u8>, CaptureError> {
        let capture = {
            let mut g = lock(&self.inner);
            let e = g.entry.as_mut().filter(|e| e.id == id).ok_or_else(ended)?;
            e.open_pulls += 1;
            e.capture.clone()
        };
        let _pull = Pull { inner: self.inner.clone(), id };
        let r = capture.slot().next(after_seq).await;
        if r.is_err() {
            // The capture ended inside Rust (pipeline Eos/Error, the portal
            // closed) or was stopped. The page reads `ended` and sends no
            // stop, so the session is removed here: the portal closes when
            // the page learns of the end, not at the watchdog.
            let taken = {
                let mut g = lock(&self.inner);
                match &g.entry {
                    Some(e) if e.id == id => g.entry.take(),
                    _ => None,
                }
            };
            if let Some(e) = taken {
                log::info!("screen capture {id} ended");
                retire(e);
            }
        }
        r.map_err(|_| ended())
    }

    pub fn set_spec(&self, id: u32, spec: Spec) -> Result<(), CaptureError> {
        let g = lock(&self.inner);
        let e = g.entry.as_ref().filter(|e| e.id == id).ok_or_else(ended)?;
        e.capture.set_spec(spec);
        Ok(())
    }

    /// Stops the session `id`; nothing for an unknown id.
    pub fn stop(&self, id: u32) {
        let taken = {
            let mut g = lock(&self.inner);
            match &g.entry {
                Some(e) if e.id == id => g.entry.take(),
                _ => None,
            }
        };
        if let Some(e) = taken {
            log::info!("screen capture {id} stopped");
            retire(e);
        }
    }

    #[cfg(test)]
    fn current(&self) -> Option<u32> {
        lock(&self.inner).entry.as_ref().map(|e| e.id)
    }
}

/// Stops session `id` once it has been idle for `SESSION_IDLE_STOP_MS`.
async fn watchdog<C: Capture>(inner: Arc<Mutex<Inner<C>>>, id: u32) {
    let mut deadline = Instant::now() + Duration::from_millis(SESSION_IDLE_STOP_MS);
    loop {
        tokio::time::sleep_until(deadline).await;
        let taken = {
            let mut g = lock(&inner);
            let now = Instant::now();
            match &g.entry {
                Some(e) if e.id == id => {
                    if e.idle(now) {
                        g.entry.take()
                    } else {
                        let from = if e.open_pulls > 0 { now } else { e.last_pull };
                        deadline = from + Duration::from_millis(SESSION_IDLE_STOP_MS);
                        None
                    }
                }
                _ => return,
            }
        };
        if let Some(e) = taken {
            log::info!("screen capture {id} stopped: not pulled for {SESSION_IDLE_STOP_MS} ms");
            retire(e);
            return;
        }
    }
}

/// The real capture: a portal session and its pipeline.
pub struct Running {
    session: ScreenSession,
    slot: Arc<FrameSlot>,
}

impl Capture for Running {
    fn slot(&self) -> &FrameSlot {
        &self.slot
    }
    fn set_spec(&self, spec: Spec) {
        self.session.set_spec(spec);
    }
}

pub type ScreenState = Sessions<Running>;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartAnswer {
    id: u32,
    width: u32,
    height: u32,
    format: String,
    source_type: SourceKind,
}

/// The portal's parent for `window`: its X11 id, so the dialog is modal to
/// it; none on Wayland (exporting a Wayland surface needs ashpd's `wayland`
/// feature, not taken) or when the handle is not available.
fn parent_of(window: &tauri::WebviewWindow) -> Option<ashpd::WindowIdentifier> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    match window.window_handle().ok()?.as_raw() {
        RawWindowHandle::Xlib(h) => Some(ashpd::WindowIdentifier::from_xid(h.window)),
        RawWindowHandle::Xcb(h) => Some(ashpd::WindowIdentifier::from_xid(h.window.get().into())),
        _ => None,
    }
}

#[tauri::command]
pub async fn screen_capture_available() -> Availability {
    // gst::init and the element lookups block (they load the plugin
    // registry), so they run off the async workers, beside the portal probe.
    let elements = tokio::task::spawn_blocking(pipeline::missing_elements);
    let has_screencast = portal::has_screencast().await;
    let missing = match elements.await {
        Ok(Ok(missing)) => missing,
        _ => pipeline::ELEMENTS.to_vec(),
    };
    decide_availability(true, has_screencast, &missing)
}

#[tauri::command]
pub async fn screen_capture_start(
    window: tauri::WebviewWindow,
    state: State<'_, ScreenState>,
    spec: Spec,
) -> Result<StartAnswer, CaptureError> {
    let parent = parent_of(&window);
    let (id, (negotiated, source_type)) = state
        .start(async move {
            let mut session = ScreenSession::open(parent.as_ref()).await.map_err(CaptureError::from)?;
            let slot = Arc::new(FrameSlot::new());
            let negotiated = session
                .frames(spec, slot.clone())
                .await
                .map_err(|e| CaptureError::new(Reason::Failed, Some(e)))?;
            let kind = session.source_kind();
            Ok((Running { session, slot }, (negotiated, kind)))
        })
        .await
        .inspect_err(|e| log::info!("screen capture start refused: {:?}", e.reason))?;
    log::info!(
        "screen capture {id} started: {}x{} {} {:?}",
        negotiated.width,
        negotiated.height,
        negotiated.format,
        source_type
    );
    Ok(StartAnswer {
        id,
        width: negotiated.width,
        height: negotiated.height,
        format: negotiated.format,
        source_type,
    })
}

#[tauri::command]
pub async fn screen_capture_next_frame(
    state: State<'_, ScreenState>,
    id: u32,
    after_seq: u32,
) -> Result<tauri::ipc::Response, CaptureError> {
    state.next_frame(id, after_seq).await.map(tauri::ipc::Response::new)
}

#[tauri::command]
pub fn screen_capture_set_spec(state: State<'_, ScreenState>, id: u32, spec: Spec) -> Result<(), CaptureError> {
    state.set_spec(id, spec)
}

#[tauri::command]
pub fn screen_capture_stop(state: State<'_, ScreenState>, id: u32) -> Result<(), CaptureError> {
    state.stop(id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct Fake {
        slot: FrameSlot,
        dropped: Arc<AtomicBool>,
    }
    impl Capture for Fake {
        fn slot(&self) -> &FrameSlot {
            &self.slot
        }
        fn set_spec(&self, _: Spec) {}
    }
    impl Drop for Fake {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    async fn start(s: &Sessions<Fake>) -> (u32, Arc<AtomicBool>) {
        let dropped = Arc::new(AtomicBool::new(false));
        let fake = Fake { slot: FrameSlot::new(), dropped: dropped.clone() };
        fake.slot.put(2, 2, b"j".to_vec());
        let (id, ()) = s.start(async move { Ok((fake, ())) }).await.unwrap();
        (id, dropped)
    }

    fn put(s: &Sessions<Fake>) {
        let g = lock(&s.inner);
        g.entry.as_ref().unwrap().capture.slot.put(2, 2, b"j".to_vec());
    }

    const IDLE: Duration = Duration::from_millis(SESSION_IDLE_STOP_MS);

    #[tokio::test(start_paused = true)]
    async fn an_unpulled_session_stops_itself() {
        let s = Sessions::default();
        let (id, dropped) = start(&s).await;
        tokio::time::sleep(IDLE - Duration::from_millis(100)).await;
        assert!(!dropped.load(Ordering::SeqCst));
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(dropped.load(Ordering::SeqCst));
        assert_eq!(s.current(), None);
        assert_eq!(s.next_frame(id, 0).await, Err(ended()));
    }

    #[tokio::test(start_paused = true)]
    async fn a_pulled_session_stays() {
        let s = Arc::new(Sessions::default());
        let (id, dropped) = start(&s).await;
        let mut seq = 0;
        for _ in 0..6 {
            tokio::time::sleep(IDLE / 2).await;
            put(&s);
            let f = s.next_frame(id, seq).await.unwrap();
            seq = u32::from_le_bytes([f[6], f[7], f[8], f[9]]);
        }
        // A call that stays open (a still screen with a long period) keeps
        // the session too.
        let s2 = s.clone();
        let open = tokio::spawn(async move { s2.next_frame(id, u32::MAX).await });
        tokio::time::sleep(IDLE * 3).await;
        assert!(!dropped.load(Ordering::SeqCst));
        assert_eq!(s.current(), Some(id));
        s.stop(id);
        assert_eq!(open.await.unwrap(), Err(ended()));
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[tokio::test(start_paused = true)]
    async fn start_replaces_an_idle_session() {
        let s = Sessions::default();
        let (a, a_dropped) = start(&s).await;
        tokio::time::sleep(IDLE).await;
        let (b, b_dropped) = start(&s).await;
        assert_ne!(a, b);
        assert!(a_dropped.load(Ordering::SeqCst));
        assert!(!b_dropped.load(Ordering::SeqCst));
        assert_eq!(s.current(), Some(b));
    }

    #[tokio::test(start_paused = true)]
    async fn start_replaces_an_ended_session() {
        let s = Sessions::default();
        let (a, a_dropped) = start(&s).await;
        lock(&s.inner).entry.as_ref().unwrap().capture.slot.end();
        let (b, _) = start(&s).await;
        assert_ne!(a, b);
        assert!(a_dropped.load(Ordering::SeqCst));
    }

    #[tokio::test(start_paused = true)]
    async fn start_refuses_while_a_session_is_pulled() {
        let s = Sessions::default();
        let (id, dropped) = start(&s).await;
        tokio::time::sleep(IDLE / 2).await;
        s.next_frame(id, 0).await.unwrap();
        tokio::time::sleep(IDLE / 2).await;
        let busy = s.start(async { Ok((Fake { slot: FrameSlot::new(), dropped: Arc::default() }, ())) }).await;
        assert_eq!(busy.unwrap_err(), CaptureError::new(Reason::Failed, Some("busy".into())));
        assert!(!dropped.load(Ordering::SeqCst));
        assert_eq!(s.current(), Some(id));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_open_leaves_no_session_and_allows_the_next_start() {
        let s: Sessions<Fake> = Sessions::default();
        let r = s.start(async { Err::<(Fake, ()), _>(CaptureError::new(Reason::Cancelled, None)) }).await;
        assert_eq!(r.unwrap_err().reason, Reason::Cancelled);
        assert_eq!(s.current(), None);
        start(&s).await;
    }

    #[tokio::test(start_paused = true)]
    async fn stop_ends_an_open_pull_and_unknown_ids_read_ended() {
        let s = Arc::new(Sessions::default());
        let (id, dropped) = start(&s).await;
        assert_eq!(s.set_spec(id + 1, Spec { period_ms: 1, max_side: 1, jpeg_quality: 1.0 }), Err(ended()));
        s.stop(id + 1);
        assert_eq!(s.current(), Some(id));
        let s2 = s.clone();
        let open = tokio::spawn(async move { s2.next_frame(id, u32::MAX).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        s.stop(id);
        assert_eq!(open.await.unwrap(), Err(ended()));
        assert!(dropped.load(Ordering::SeqCst), "the capture is released once its pull returned");
    }

    #[tokio::test(start_paused = true)]
    async fn an_ended_slots_session_is_gone_right_after_its_pull_returns() {
        // A capture that ended inside Rust (pipeline Eos or Error): the page
        // reads `ended` and sends no stop, so the pull itself must release
        // the capture (and with it the portal), not the watchdog.
        let s = Arc::new(Sessions::default());
        let (id, dropped) = start(&s).await;
        let s2 = s.clone();
        let open = tokio::spawn(async move { s2.next_frame(id, u32::MAX).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        lock(&s.inner).entry.as_ref().unwrap().capture.slot.end();
        assert_eq!(open.await.unwrap(), Err(ended()));
        assert_eq!(s.current(), None);
        assert!(dropped.load(Ordering::SeqCst), "released with the pull, not after the watchdog");
        // A pull on an already-ended slot does the same.
        let (id, dropped) = start(&s).await;
        lock(&s.inner).entry.as_ref().unwrap().capture.slot.end();
        assert_eq!(s.next_frame(id, 0).await, Err(ended()));
        assert_eq!(s.current(), None);
        assert!(dropped.load(Ordering::SeqCst));
    }

    /// Needs a desktop session with a ScreenCast portal and a person to pick
    /// a screen in the dialog: run by hand with
    /// `cargo test captures_frames_from_a_real_portal -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "opens the portal dialog; needs a person"]
    async fn captures_frames_from_a_real_portal() {
        let s: Sessions<Running> = Sessions::default();
        let spec = Spec { period_ms: 200, max_side: 1280, jpeg_quality: 0.6 };
        let (id, (negotiated, kind)) = s
            .start(async move {
                let mut session = ScreenSession::open(None).await.map_err(CaptureError::from)?;
                let slot = Arc::new(FrameSlot::new());
                let n = session.frames(spec, slot.clone()).await.map_err(|e| CaptureError::new(Reason::Failed, Some(e)))?;
                let kind = session.source_kind();
                Ok((Running { session, slot }, (n, kind)))
            })
            .await
            .expect("the portal started");
        println!("negotiated {negotiated:?} {kind:?}");
        let mut after = 0;
        for _ in 0..3 {
            let f = tokio::time::timeout(Duration::from_secs(10), s.next_frame(id, after))
                .await
                .expect("a frame within 10 s")
                .expect("not ended");
            assert_eq!(f[0], 1, "header version");
            let w = u16::from_le_bytes([f[2], f[3]]);
            let h = u16::from_le_bytes([f[4], f[5]]);
            let seq = u32::from_le_bytes([f[6], f[7], f[8], f[9]]);
            assert!(seq > after);
            assert!(w >= 2 && h >= 2 && u32::from(w.max(h)) <= 1280, "{w}x{h}");
            assert_eq!(&f[10..12], &[0xFF, 0xD8], "a JPEG");
            println!("frame seq={seq} {w}x{h} repeat={} bytes={}", f[1] & 1, f.len());
            after = seq;
        }
        s.stop(id);
        assert_eq!(s.next_frame(id, after).await, Err(ended()));
    }
}
