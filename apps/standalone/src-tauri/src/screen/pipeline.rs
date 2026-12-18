//! The capture pipeline: PipeWire buffers in, JPEG frames into a
//! [`FrameSlot`] (spec 5.1, R0 to R5).
//!
//! Two GStreamer pipelines and one thread:
//!
//! - capture: `pipewiresrc ! capsfilter (system-memory BGRx/BGRA) ! appsink
//!   (max-buffers=1, drop=true)`. The appsink holds only the newest buffer;
//!   every older one is dropped there, before any conversion (R1, R5).
//! - encode: `appsrc ! videoscale ! capsfilter ! videoconvert ! jpegenc !
//!   appsink`, fed one buffer at a time by the thread. Scaling comes first,
//!   so conversion runs at the output size.
//!
//! The thread follows [`decide_step`]: the first buffer is encoded when it
//! arrives; after that a frame is due once per period, and at the due time
//! the newest buffer is encoded, or the last frame repeated when the
//! compositor sent nothing (R2: Mutter sends buffers only on damage). This
//! replaces the G6 spike's pad probe, which passed the first buffer of a
//! burst and dropped the rest, so the last state of a burst never reached
//! the slot when the screen then went still. No `videorate`: it aborts on
//! PipeWire buffers, which carry no duration (spike finding 1).
//!
//! A bus `Error` or `Eos` on either pipeline ends the slot (`slot.end()`).

use std::os::fd::{AsRawFd, OwnedFd};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use gst::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;

use super::frame::FrameSlot;
use super::policy::{capped_spec, decide_step, quality_percent, Spec, Step};
use super::size::fit_dimensions;

/// The elements the pipelines name; `screen_capture_available` answers
/// `unavailable` when one is missing.
pub const ELEMENTS: &[&str] = &[
    "pipewiresrc",
    "capsfilter",
    "appsink",
    "appsrc",
    "videoconvert",
    "videoscale",
    "jpegenc",
];

/// How long the frame thread waits at most before it reads its controls and
/// the bus again. Bounds how late a stop or a pipeline error is acted on;
/// NOT liveness of anything.
const LOOP_SLICE_MS: u64 = 100;
/// Bounds one encode (push one buffer, pull one JPEG). NOT liveness.
const ENCODE_WAIT_MS: u64 = 2000;
/// Bounds how long a start waits for the source to negotiate its format.
/// NOT liveness.
pub const CAPS_WAIT_MS: u64 = 5000;

/// Elements of [`ELEMENTS`] that this GStreamer does not have.
pub fn missing_elements() -> Result<Vec<&'static str>, String> {
    gst::init().map_err(|e| e.to_string())?;
    Ok(ELEMENTS.iter().copied().filter(|e| gst::ElementFactory::find(e).is_none()).collect())
}

/// R3: system-memory BGRx or BGRA only (no `memory:DMABuf` feature), so the
/// portal negotiates shared memory.
fn source_caps() -> gst::Caps {
    gst::Caps::builder("video/x-raw").field("format", gst::List::new(["BGRx", "BGRA"])).build()
}

/// The source format the start negotiated: the PipeWire stream's size,
/// which for a window share on Mutter is the monitor's. The window's size is
/// a per-buffer crop, not known when the start answers; each frame carries
/// its own size in its header. The page uses these fields only for its
/// `ScreenCapture` log line (`ui/src/streams-store.ts`, `_logScreenCapture`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Negotiated {
    pub width: u32,
    pub height: u32,
    pub format: String,
}

fn caps_size(caps: &gst::CapsRef) -> Option<(u32, u32)> {
    let s = caps.structure(0)?;
    let w = u32::try_from(s.get::<i32>("width").ok()?).ok()?;
    let h = u32::try_from(s.get::<i32>("height").ok()?).ok()?;
    Some((w, h))
}

fn negotiated_of(caps: &gst::CapsRef) -> Option<Negotiated> {
    let (width, height) = caps_size(caps)?;
    let format = caps.structure(0)?.get::<String>("format").ok()?;
    Some(Negotiated { width, height, format })
}

/// The reason a pipeline's bus says it is done, if it does.
fn bus_end(pipeline: &gst::Pipeline) -> Option<String> {
    let msg = pipeline.bus()?.pop_filtered(&[gst::MessageType::Error, gst::MessageType::Eos])?;
    Some(match msg.view() {
        gst::MessageView::Error(e) => format!("error: {}", e.error()),
        _ => "end of stream".to_string(),
    })
}

fn make(name: &str) -> Result<gst::Element, String> {
    gst::ElementFactory::make(name).build().map_err(|e| format!("{name}: {e}"))
}

/// The region of a `bw` x `bh` buffer to send: the buffer's crop meta
/// (Mutter marks a window inside a monitor-size buffer with one), clamped to
/// the buffer, or the whole buffer when it has none. `None` for an empty
/// region, which is not encoded.
pub fn crop_rect(bw: u32, bh: u32, crop: Option<(u32, u32, u32, u32)>) -> Option<(u32, u32, u32, u32)> {
    clamp_rect(bw, bh, crop.unwrap_or((0, 0, bw, bh)))
}

/// `rect` clamped to a `bw` x `bh` buffer; `None` when nothing is left.
pub fn clamp_rect(bw: u32, bh: u32, rect: (u32, u32, u32, u32)) -> Option<(u32, u32, u32, u32)> {
    let (x, y, w, h) = rect;
    if x >= bw || y >= bh {
        return None;
    }
    let w = w.min(bw - x);
    let h = h.min(bh - y);
    (w > 0 && h > 0).then_some((x, y, w, h))
}

/// The rows of `rect` copied out of plane data whose first row starts at
/// `offset` and whose rows are `stride` bytes apart, `bpp` bytes a pixel.
/// `None` when the data is too short for the rect.
pub fn copy_region(data: &[u8], offset: usize, stride: usize, bpp: usize, rect: (u32, u32, u32, u32)) -> Option<Vec<u8>> {
    let (x, y, w, h) = rect;
    let (x, y, w, h) = (
        usize::try_from(x).ok()?,
        usize::try_from(y).ok()?,
        usize::try_from(w).ok()?,
        usize::try_from(h).ok()?,
    );
    let row = w.checked_mul(bpp)?;
    let mut out = Vec::with_capacity(row.checked_mul(h)?);
    for r in y..y.checked_add(h)? {
        let start = offset.checked_add(r.checked_mul(stride)?)?.checked_add(x.checked_mul(bpp)?)?;
        out.extend_from_slice(data.get(start..start.checked_add(row)?)?);
    }
    Some(out)
}

/// Bytes per pixel of the formats the capsfilter lets through (R3).
const BYTES_PER_PIXEL: usize = 4;

/// Whether a plane of `bh` rows of `row` bytes, the first at `offset` and
/// each `stride` bytes after the last, fits in `size` bytes.
fn plane_fits(size: usize, offset: usize, stride: usize, row: usize, bh: usize) -> bool {
    if bh == 0 {
        return true;
    }
    (bh - 1)
        .checked_mul(stride)
        .and_then(|v| v.checked_add(offset))
        .and_then(|v| v.checked_add(row))
        .is_some_and(|end| end <= size)
}

/// The row stride of a `size`-byte plane of `rows` rows of `row` bytes with
/// no VideoMeta: `row` when the size is exactly `row * rows`, else the size
/// over the rows when that divides evenly and is at least `row` (shared
/// memory with padded rows). `None` when it fits neither, which is no frame.
pub fn derived_stride(size: usize, row: usize, rows: usize) -> Option<usize> {
    if rows == 0 {
        return None;
    }
    if row.checked_mul(rows) == Some(size) {
        return Some(row);
    }
    (size % rows == 0 && size / rows >= row).then_some(size / rows)
}

/// The part `rect` of a captured BGRx/BGRA `buffer` described by `caps`, as
/// a new buffer and the caps that describe it. `rect` is clamped to the
/// buffer; `None` when nothing is left, and `None` when the buffer is
/// shorter than its caps say (no frame, M4: one bad buffer does not end the
/// share). Rows are read at the buffer's VideoMeta stride and offset when
/// it has one, else at [`derived_stride`] (M7). Where the rect comes from
/// is the caller's business: today the compositor's crop ([`crop_rect`]); a
/// user-chosen area would pass its own rect intersected with that one.
///
/// A rect that covers the whole buffer passes the buffer through uncopied
/// when videoconvert can read it (a VideoMeta, or tight rows); any other
/// rect, or padded rows with no VideoMeta, copies its rows, at most one
/// frame of bytes, once per sent frame.
pub fn crop_buffer(
    caps: &gst::CapsRef,
    buffer: &gst::Buffer,
    rect: (u32, u32, u32, u32),
) -> Result<Option<(gst::Caps, gst::Buffer)>, String> {
    let (bw, bh) = caps_size(caps).ok_or("captured caps have no size")?;
    let Some(rect) = clamp_rect(bw, bh, rect) else { return Ok(None) };
    let row = usize::try_from(bw).map_err(|e| e.to_string())?.checked_mul(BYTES_PER_PIXEL).ok_or("width overflow")?;
    let rows_n = usize::try_from(bh).map_err(|e| e.to_string())?;
    let (offset, stride) = match buffer.meta::<gst_video::VideoMeta>() {
        Some(m) => (
            *m.offset().first().ok_or("a video meta with no plane")?,
            usize::try_from(*m.stride().first().ok_or("a video meta with no plane")?)
                .map_err(|_| "a negative stride")?,
        ),
        None => match derived_stride(buffer.size(), row, rows_n) {
            Some(stride) => (0, stride),
            None => return Ok(None),
        },
    };
    if !plane_fits(buffer.size(), offset, stride, row, rows_n) {
        return Ok(None);
    }
    // A buffer with no VideoMeta and padded rows is copied, because
    // videoconvert would read it at the tight stride.
    let readable_whole = buffer.meta::<gst_video::VideoMeta>().is_some() || stride == row;
    if rect == (0, 0, bw, bh) && readable_whole {
        return Ok(Some((caps.to_owned(), buffer.clone())));
    }
    let map = buffer.map_readable().map_err(|e| e.to_string())?;
    let Some(rows) = copy_region(map.as_slice(), offset, stride, BYTES_PER_PIXEL, rect) else { return Ok(None) };
    let mut out_caps = caps.to_owned();
    {
        let st = out_caps.make_mut().structure_mut(0).ok_or("captured caps have no structure")?;
        st.set("width", i32::try_from(rect.2).map_err(|e| e.to_string())?);
        st.set("height", i32::try_from(rect.3).map_err(|e| e.to_string())?);
    }
    Ok(Some((out_caps, gst::Buffer::from_mut_slice(rows))))
}

struct Capture {
    pipeline: gst::Pipeline,
    filter: gst::Element,
    sink: gst_app::AppSink,
}

impl Capture {
    fn build(src: gst::Element) -> Result<Self, String> {
        let pipeline = gst::Pipeline::new();
        let filter = gst::ElementFactory::make("capsfilter")
            .property("caps", source_caps())
            .build()
            .map_err(|e| e.to_string())?;
        let sink = gst_app::AppSink::builder()
            .sync(false)
            .max_buffers(1)
            .drop(true)
            .build();
        pipeline
            .add_many([&src, &filter, sink.upcast_ref()])
            .map_err(|e| e.to_string())?;
        gst::Element::link_many([&src, &filter, sink.upcast_ref()]).map_err(|e| e.to_string())?;
        Ok(Self { pipeline, filter, sink })
    }

    fn current(&self) -> Option<Negotiated> {
        let caps = self.filter.static_pad("src")?.current_caps()?;
        negotiated_of(&caps)
    }
}

struct Encoder {
    pipeline: gst::Pipeline,
    src: gst_app::AppSrc,
    scaled: gst::Element,
    jpeg: gst::Element,
    sink: gst_app::AppSink,
    src_caps: Option<gst::Caps>,
    src_size: (u32, u32),
    max_side: u32,
    out: Option<(u32, u32)>,
}

impl Encoder {
    fn build(spec: &Spec) -> Result<Self, String> {
        let pipeline = gst::Pipeline::new();
        // Live and unsynced: one buffer in, one JPEG out, no preroll.
        let src = gst_app::AppSrc::builder().is_live(true).format(gst::Format::Time).build();
        let convert = make("videoconvert")?;
        let scale = gst::ElementFactory::make("videoscale")
            .property("add-borders", false)
            .build()
            .map_err(|e| e.to_string())?;
        let scaled = make("capsfilter")?;
        let jpeg = gst::ElementFactory::make("jpegenc")
            .property("quality", quality_percent(spec.jpeg_quality))
            .build()
            .map_err(|e| e.to_string())?;
        let sink = gst_app::AppSink::builder().sync(false).build();
        sink.set_property("async", false);
        // Scale first, in the source's own BGRx/BGRA (videoscale keeps the
        // format; the capsfilter names only the size), then convert the
        // scaled frame for jpegenc, so a 2560x1600 frame is converted at the
        // output size, not its own.
        let chain = [src.upcast_ref(), &scale, &scaled, &convert, &jpeg, sink.upcast_ref()];
        pipeline.add_many(chain).map_err(|e| e.to_string())?;
        gst::Element::link_many(chain).map_err(|e| e.to_string())?;
        Ok(Self {
            pipeline,
            src,
            scaled,
            jpeg,
            sink,
            src_caps: None,
            src_size: (0, 0),
            max_side: spec.max_side,
            out: None,
        })
    }

    fn apply_spec(&mut self, spec: &Spec) {
        self.jpeg.set_property("quality", quality_percent(spec.jpeg_quality));
        if spec.max_side != self.max_side {
            self.max_side = spec.max_side;
            self.set_out();
        }
    }

    /// R4: the output size from the source size and the spec's side.
    fn set_out(&mut self) {
        if self.src_caps.is_none() {
            return;
        }
        let (w, h) = fit_dimensions(self.src_size.0, self.src_size.1, self.max_side);
        if self.out == Some((w, h)) {
            return;
        }
        let (Ok(cw), Ok(ch)) = (i32::try_from(w), i32::try_from(h)) else { return };
        self.scaled
            .set_property("caps", gst::Caps::builder("video/x-raw").field("width", cw).field("height", ch).build());
        self.out = Some((w, h));
    }

    /// The JPEG of `sample`'s crop; `None` when its crop is empty or the
    /// buffer is short or corrupted (no frame).
    fn encode(&mut self, sample: gst::Sample) -> Result<Option<(u16, u16, Vec<u8>)>, String> {
        let caps = sample.caps().ok_or("a captured buffer has no caps")?;
        let format = caps.structure(0).and_then(|s| s.get::<String>("format").ok());
        if !matches!(format.as_deref(), Some("BGRx" | "BGRA")) {
            return Err("a captured buffer is not BGRx or BGRA".into());
        }
        let buffer = sample.buffer_owned().ok_or("a captured sample has no buffer")?;
        // A buffer the source marked corrupted is no frame (M4): the next
        // due step repeats the last frame, or waits for a first one (A1).
        if buffer.flags().contains(gst::BufferFlags::CORRUPTED) {
            return Ok(None);
        }
        let (bw, bh) = caps_size(caps).ok_or("captured caps have no size")?;
        // Mutter sends a window as a monitor-size buffer with a crop meta;
        // the crop can change on every buffer (the window moves or resizes).
        let crop = buffer.meta::<gst_video::VideoCropMeta>().map(|m| m.rect());
        let Some(rect) = crop_rect(bw, bh, crop) else { return Ok(None) };
        let Some((caps, buffer)) = crop_buffer(caps, &buffer, rect)? else { return Ok(None) };
        if self.src_caps.as_ref() != Some(&caps) {
            // R4: the cropped size changed (a resized or moved window, a
            // resized stream), or this is the first.
            self.src_size = caps_size(&caps).ok_or("cropped caps have no size")?;
            self.src.set_caps(Some(&caps));
            self.src_caps = Some(caps);
            self.set_out();
        }
        // A JPEG of an earlier encode that timed out must not answer this one.
        while self.sink.try_pull_sample(gst::ClockTime::ZERO).is_some() {}
        self.src.push_buffer(buffer).map_err(|e| format!("push: {e}"))?;
        let out = self
            .sink
            .try_pull_sample(gst::ClockTime::from_mseconds(ENCODE_WAIT_MS))
            .ok_or("no JPEG within the encode bound")?;
        let (w, h) = out.caps().and_then(caps_size).ok_or("the JPEG has no size")?;
        let w = u16::try_from(w).map_err(|_| "JPEG width out of range")?;
        let h = u16::try_from(h).map_err(|_| "JPEG height out of range")?;
        let map = out.buffer().ok_or("the JPEG sample has no buffer")?.map_readable().map_err(|e| e.to_string())?;
        Ok(Some((w, h, map.as_slice().to_vec())))
    }
}

enum Ctl {
    Spec(Spec),
    Stop,
}

/// A running capture. `set_spec` changes rate, size and quality in place;
/// dropping it stops the pipelines (on the frame thread, so a drop does not
/// block).
pub struct FrameStream {
    ctl: mpsc::Sender<Ctl>,
}

impl FrameStream {
    /// Starts capturing the portal's PipeWire stream `node` over `fd`.
    pub fn pipewire(fd: OwnedFd, node: u32, spec: Spec, slot: Arc<FrameSlot>) -> Result<(Self, Negotiated), String> {
        gst::init().map_err(|e| e.to_string())?;
        let src = gst::ElementFactory::make("pipewiresrc")
            .property("fd", fd.as_raw_fd())
            .property("path", node.to_string())
            .property("do-timestamp", true)
            .build()
            .map_err(|e| format!("pipewiresrc: {e}"))?;
        // `fd` stays open until the pipeline is stopped (moved into the thread).
        Self::start(src, Some(fd), spec, slot)
    }

    /// Starts capturing `src`, whose output must meet the capsfilter
    /// ([`source_caps`]). Waits until the source negotiated its format.
    pub(super) fn start(
        src: gst::Element,
        fd: Option<OwnedFd>,
        spec: Spec,
        slot: Arc<FrameSlot>,
    ) -> Result<(Self, Negotiated), String> {
        gst::init().map_err(|e| e.to_string())?;
        let spec = capped_spec(spec);
        let capture = Capture::build(src)?;
        let encoder = Encoder::build(&spec)?;
        let stop_both = |c: &Capture, e: &Encoder| {
            let _ = c.pipeline.set_state(gst::State::Null);
            let _ = e.pipeline.set_state(gst::State::Null);
        };
        if let Err(e) = encoder.pipeline.set_state(gst::State::Playing) {
            stop_both(&capture, &encoder);
            return Err(format!("encoder: {e}"));
        }
        if let Err(e) = capture.pipeline.set_state(gst::State::Playing) {
            stop_both(&capture, &encoder);
            return Err(format!("capture: {e}"));
        }
        let started = Instant::now();
        let negotiated = loop {
            if let Some(n) = capture.current() {
                break n;
            }
            if let Some(why) = bus_end(&capture.pipeline) {
                stop_both(&capture, &encoder);
                return Err(format!("capture {why}"));
            }
            if started.elapsed() >= Duration::from_millis(CAPS_WAIT_MS) {
                stop_both(&capture, &encoder);
                return Err("the source negotiated no format".into());
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("screen-capture".into())
            .spawn(move || {
                run(&capture, encoder, spec, &slot, &rx);
                let _ = capture.pipeline.set_state(gst::State::Null);
                drop(fd);
            })
            .map_err(|e| e.to_string())?;
        Ok((Self { ctl: tx }, negotiated))
    }

    pub fn set_spec(&self, spec: Spec) {
        let _ = self.ctl.send(Ctl::Spec(capped_spec(spec)));
    }
}

impl Drop for FrameStream {
    fn drop(&mut self) {
        let _ = self.ctl.send(Ctl::Stop);
    }
}

/// The frame loop; returns when stopped or when the slot was ended.
fn run(capture: &Capture, mut encoder: Encoder, mut spec: Spec, slot: &FrameSlot, rx: &mpsc::Receiver<Ctl>) {
    let t0 = Instant::now();
    let now_ms = || u64::try_from(t0.elapsed().as_millis()).unwrap_or(u64::MAX);
    let mut last_emit: Option<u64> = None;
    // Applies one control; false on stop.
    let apply = |msg: Ctl, spec: &mut Spec, encoder: &mut Encoder| match msg {
        Ctl::Spec(s) => {
            *spec = s;
            encoder.apply_spec(&s);
            true
        }
        Ctl::Stop => false,
    };
    loop {
        loop {
            match rx.try_recv() {
                Ok(msg) => {
                    if !apply(msg, &mut spec, &mut encoder) {
                        let _ = encoder.pipeline.set_state(gst::State::Null);
                        return;
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    let _ = encoder.pipeline.set_state(gst::State::Null);
                    return;
                }
            }
        }
        if let Some(why) = bus_end(&capture.pipeline).or_else(|| bus_end(&encoder.pipeline)) {
            log::info!("screen capture ended: {why}");
            slot.end();
            break;
        }
        if slot.is_ended() {
            break;
        }
        let period = u64::from(spec.period_ms);
        let pending = match decide_step(now_ms(), last_emit, period, false) {
            Step::Wait(ms) => {
                match rx.recv_timeout(Duration::from_millis(ms.min(LOOP_SLICE_MS))) {
                    Ok(msg) => {
                        if !apply(msg, &mut spec, &mut encoder) {
                            break;
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
                continue;
            }
            Step::WaitFirst => capture.sink.try_pull_sample(gst::ClockTime::from_mseconds(LOOP_SLICE_MS)),
            Step::Encode | Step::Repeat => capture.sink.try_pull_sample(gst::ClockTime::ZERO),
        };
        let now = now_ms();
        match (decide_step(now, last_emit, period, pending.is_some()), pending) {
            (Step::Encode, Some(sample)) => match encoder.encode(sample) {
                Ok(Some((w, h, jpeg))) => {
                    slot.put(w, h, jpeg);
                    last_emit = Some(now);
                }
                // An empty crop, a short or a corrupted buffer is no frame:
                // the next due step repeats the last frame, or keeps waiting
                // for a first one. Errors from the encoder pipeline itself
                // stay fatal.
                Ok(None) => {}
                Err(e) => {
                    log::warn!("screen capture encode failed: {e}");
                    slot.end();
                    break;
                }
            },
            (Step::Repeat, _) => {
                slot.repeat();
                last_emit = Some(now);
            }
            _ => {}
        }
    }
    let _ = encoder.pipeline.set_state(gst::State::Null);
}

#[cfg(test)]
mod tests {
    use super::super::frame::{Ended, HEADER_LEN};
    use super::*;

    fn spec(period_ms: u32, max_side: u32) -> Spec {
        Spec { period_ms, max_side, jpeg_quality: 0.6 }
    }

    fn header(f: &[u8]) -> (bool, u16, u16, u32) {
        (
            f[1] & 1 == 1,
            u16::from_le_bytes([f[2], f[3]]),
            u16::from_le_bytes([f[4], f[5]]),
            u32::from_le_bytes([f[6], f[7], f[8], f[9]]),
        )
    }

    /// A stand-in for `pipewiresrc`: an appsrc whose buffers the test pushes.
    fn fake_source() -> gst_app::AppSrc {
        gst::init().unwrap();
        gst_app::AppSrc::builder().is_live(true).format(gst::Format::Time).build()
    }

    fn push(src: &gst_app::AppSrc, w: i32, h: i32, format: &str) {
        let caps = gst::Caps::builder("video/x-raw")
            .field("format", format)
            .field("width", w)
            .field("height", h)
            .field("framerate", gst::Fraction::new(0, 1))
            .build();
        src.set_caps(Some(&caps));
        let len = usize::try_from(w * h * 4).unwrap();
        src.push_buffer(gst::Buffer::from_mut_slice(vec![128u8; len])).unwrap();
    }

    /// Starts a stream over a fake source; the first buffer is pushed from
    /// another thread, because the start waits for negotiated caps.
    fn start(spec: Spec, w: i32, h: i32) -> (FrameStream, Negotiated, gst_app::AppSrc, Arc<FrameSlot>) {
        let src = fake_source();
        let slot = Arc::new(FrameSlot::new());
        let pusher = src.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            push(&pusher, w, h, "BGRx");
        });
        let (stream, n) = FrameStream::start(src.clone().upcast(), None, spec, slot.clone()).unwrap();
        t.join().unwrap();
        (stream, n, src, slot)
    }

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap()
    }

    fn next(slot: &FrameSlot, after: u32) -> Vec<u8> {
        rt().block_on(async { tokio::time::timeout(Duration::from_secs(5), slot.next(after)).await })
            .expect("a frame within 5 s")
            .expect("not ended")
    }

    #[test]
    fn the_first_buffer_is_a_jpeg_of_the_fitted_size() {
        let (_s, n, _src, slot) = start(spec(200, 64), 320, 200);
        assert_eq!(n, Negotiated { width: 320, height: 200, format: "BGRx".into() });
        let f = next(&slot, 0);
        assert_eq!(header(&f), (false, 64, 40, 1));
        assert_eq!(&f[HEADER_LEN..HEADER_LEN + 2], &[0xFF, 0xD8], "a JPEG");
    }

    #[test]
    fn a_still_source_repeats_the_last_frame_every_period() {
        let (_s, _n, _src, slot) = start(spec(150, 64), 320, 200);
        let started = Instant::now();
        let first = next(&slot, 0);
        let second = next(&slot, 1);
        let third = next(&slot, 2);
        assert_eq!(header(&second), (true, 64, 40, 2));
        assert_eq!(header(&third), (true, 64, 40, 3));
        assert_eq!(&second[HEADER_LEN..], &first[HEADER_LEN..]);
        assert!(started.elapsed() >= Duration::from_millis(250), "paced at the period");
    }

    #[test]
    fn the_newest_buffer_of_a_burst_wins_and_a_resize_changes_the_size() {
        let (_s, _n, src, slot) = start(spec(400, 64), 320, 200);
        assert_eq!(header(&next(&slot, 0)).0, false);
        // A burst inside one period, then nothing: the last state is sent
        // at the next due time (R1 drops the rest unconverted; R4 follows
        // the new size).
        push(&src, 200, 320, "BGRA");
        push(&src, 100, 50, "BGRx");
        let f = next(&slot, 1);
        assert_eq!(header(&f), (false, 64, 32, 2));
    }

    #[test]
    fn set_spec_changes_size_in_place() {
        let (s, _n, src, slot) = start(spec(150, 64), 320, 200);
        next(&slot, 0);
        s.set_spec(spec(150, 160));
        // Repeats keep the encoded frame; the next new buffer takes the side.
        let mut after = 1;
        let f = loop {
            push(&src, 320, 200, "BGRx");
            let f = next(&slot, after);
            let h = header(&f);
            after = h.3;
            if !h.0 && h.1 == 160 {
                break f;
            }
            assert!(after < 20, "the new side never applied");
        };
        assert_eq!(header(&f).2, 100);
    }

    #[test]
    fn end_of_stream_ends_the_slot() {
        let (_s, _n, src, slot) = start(spec(150, 64), 320, 200);
        next(&slot, 0);
        src.end_of_stream().unwrap();
        let r = rt().block_on(async { tokio::time::timeout(Duration::from_secs(5), slot.next(u32::MAX)).await });
        assert_eq!(r.expect("ended within 5 s"), Err(Ended));
    }

    #[test]
    fn dropping_the_stream_stops_the_frames() {
        let (s, _n, _src, slot) = start(spec(100, 64), 320, 200);
        next(&slot, 0);
        drop(s);
        std::thread::sleep(Duration::from_millis(300));
        let seq = header(&next(&slot, 0)).3;
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(header(&next(&slot, 0)).3, seq, "no repeats after the drop");
    }

    #[test]
    fn a_source_that_never_negotiates_fails_the_start() {
        // Not run at the full bound: checks only that a DMA-BUF-only or
        // silent source is refused rather than started. Uses the real bound.
        let src = fake_source();
        let r = FrameStream::start(src.upcast(), None, spec(100, 64), Arc::new(FrameSlot::new()));
        assert!(r.is_err());
    }

    #[test]
    fn crop_rect_table() {
        let rows = [
            // No meta: the whole buffer.
            (2560, 1600, None, Some((0, 0, 2560, 1600))),
            // The field case: a window in the corner, odd width.
            (2560, 1600, Some((0, 0, 1159, 872)), Some((0, 0, 1159, 872))),
            (320, 200, Some((13, 7, 115, 87)), Some((13, 7, 115, 87))),
            // Clamped to the buffer.
            (320, 200, Some((300, 190, 100, 100)), Some((300, 190, 20, 10))),
            (320, 200, Some((0, 0, u32::MAX, u32::MAX)), Some((0, 0, 320, 200))),
            // Empty: not encoded.
            (320, 200, Some((10, 10, 0, 5)), None),
            (320, 200, Some((10, 10, 5, 0)), None),
            (320, 200, Some((320, 0, 10, 10)), None),
            (320, 200, Some((0, 200, 10, 10)), None),
            (0, 0, None, None),
        ];
        for (bw, bh, crop, want) in rows {
            assert_eq!(crop_rect(bw, bh, crop), want, "{bw}x{bh} {crop:?}");
        }
    }

    #[test]
    fn derived_stride_table() {
        // (size, row, rows, stride)
        let rows = [
            (1280 * 200, 1280, 200, Some(1280)),
            (1344 * 200, 1280, 200, Some(1344)),
            (1280 * 200 + 7, 1280, 200, None),
            // Divides evenly but shorter than a row.
            (1200 * 200, 1280, 200, None),
            (0, 1280, 0, None),
            (0, 0, 1, Some(0)),
        ];
        for (size, row, n, want) in rows {
            assert_eq!(derived_stride(size, row, n), want, "{size} {row} {n}");
        }
    }

    #[test]
    fn the_encoder_scales_before_it_converts() {
        // M6: a 2560x1600 frame is scaled in its own BGRx/BGRA before any
        // conversion, so videoconvert works on the output size.
        gst::init().unwrap();
        let e = Encoder::build(&spec(200, 64)).unwrap();
        let upstream_of = |factory: &str| -> String {
            let el = e
                .pipeline
                .iterate_elements()
                .into_iter()
                .filter_map(Result::ok)
                .find(|el| el.factory().is_some_and(|f| f.name() == factory))
                .unwrap();
            let peer = el.static_pad("sink").unwrap().peer().unwrap();
            // The type, not the factory: the appsrc is built with no factory.
            peer.parent_element().unwrap().type_().name().to_string()
        };
        assert_eq!(upstream_of("videoscale"), "GstAppSrc");
        assert_eq!(upstream_of("videoconvert"), "GstCapsFilter");
        assert_eq!(upstream_of("jpegenc"), "GstVideoConvert");
    }

    #[test]
    fn plane_fits_table() {
        // (size, offset, stride, row, rows, fits)
        let rows = [
            (12, 0, 4, 4, 3, true),
            (11, 0, 4, 4, 3, false),
            // The last row needs only its own bytes, not a full stride.
            (16, 0, 6, 4, 3, true),
            (15, 0, 6, 4, 3, false),
            (18, 2, 6, 4, 3, true),
            (17, 2, 6, 4, 3, false),
            (0, 0, 4, 4, 0, true),
            (8, 0, usize::MAX, 4, 3, false),
        ];
        for (size, offset, stride, row, n, want) in rows {
            assert_eq!(plane_fits(size, offset, stride, row, n), want, "{size} {offset} {stride} {row} {n}");
        }
    }

    #[test]
    fn copy_region_reads_rows_at_the_stride_and_offset() {
        // 3x3 pixels of 1 byte, stride 5, offset 2: row r col c = 10*r + c.
        let mut data = vec![0u8; 2 + 5 * 3];
        for r in 0..3 {
            for c in 0..3 {
                data[2 + 5 * r + c] = u8::try_from(10 * r + c).unwrap();
            }
        }
        assert_eq!(copy_region(&data, 2, 5, 1, (1, 1, 2, 2)), Some(vec![11, 12, 21, 22]));
        assert_eq!(copy_region(&data, 2, 5, 1, (0, 0, 3, 1)), Some(vec![0, 1, 2]));
        assert_eq!(copy_region(&data, 2, 5, 1, (0, 2, 3, 2)), None, "past the end");
        assert_eq!(copy_region(&data[..9], 2, 5, 1, (0, 1, 3, 1)), None, "short data");
    }

    /// Pushes a `w` x `h` BGRx buffer whose rows are `stride` bytes apart
    /// (declared in a VideoMeta), white inside `region` and black outside,
    /// with `crop` as its VideoCropMeta when given.
    fn push_marked(
        src: &gst_app::AppSrc,
        w: u32,
        h: u32,
        stride: usize,
        region: (u32, u32, u32, u32),
        crop: Option<(u32, u32, u32, u32)>,
    ) {
        push_marked_meta(src, w, h, stride, region, crop, true);
    }

    /// `push_marked`, with the VideoMeta only when `meta`.
    fn push_marked_meta(
        src: &gst_app::AppSrc,
        w: u32,
        h: u32,
        stride: usize,
        region: (u32, u32, u32, u32),
        crop: Option<(u32, u32, u32, u32)>,
        meta: bool,
    ) {
        let caps = gst::Caps::builder("video/x-raw")
            .field("format", "BGRx")
            .field("width", i32::try_from(w).unwrap())
            .field("height", i32::try_from(h).unwrap())
            .field("framerate", gst::Fraction::new(0, 1))
            .build();
        src.set_caps(Some(&caps));
        let (wu, hu) = (usize::try_from(w).unwrap(), usize::try_from(h).unwrap());
        let mut data = vec![0u8; stride * hu];
        let (rx, ry, rw, rh) = region;
        for y in ry..ry + rh {
            for x in rx..rx + rw {
                let i = usize::try_from(y).unwrap() * stride + usize::try_from(x).unwrap() * 4;
                data[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
            }
        }
        assert!(wu * 4 <= stride);
        let mut buf = gst::Buffer::from_mut_slice(data);
        {
            let b = buf.get_mut().unwrap();
            if meta {
                gst_video::VideoMeta::add_full(
                    b,
                    gst_video::VideoFrameFlags::empty(),
                    gst_video::VideoFormat::Bgrx,
                    w,
                    h,
                    &[0],
                    &[i32::try_from(stride).unwrap()],
                )
                .unwrap();
            }
            if let Some(c) = crop {
                gst_video::VideoCropMeta::add(b, c);
            }
        }
        src.push_buffer(buf).unwrap();
    }

    /// Decodes a JPEG to BGRx through jpegdec: (w, h, pixels).
    fn decode(jpeg: &[u8]) -> (usize, usize, Vec<u8>) {
        let p = gst::parse::launch(
            "appsrc name=in caps=image/jpeg ! jpegdec ! videoconvert ! video/x-raw,format=BGRx ! appsink name=out sync=false",
        )
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap();
        let src = p.by_name("in").unwrap().downcast::<gst_app::AppSrc>().unwrap();
        let sink = p.by_name("out").unwrap().downcast::<gst_app::AppSink>().unwrap();
        p.set_state(gst::State::Playing).unwrap();
        src.push_buffer(gst::Buffer::from_slice(jpeg.to_vec())).unwrap();
        src.end_of_stream().unwrap();
        let sample = sink.try_pull_sample(gst::ClockTime::from_seconds(5)).expect("decoded");
        let (w, h) = caps_size(sample.caps().unwrap()).unwrap();
        let px = sample.buffer().unwrap().map_readable().unwrap().as_slice().to_vec();
        p.set_state(gst::State::Null).unwrap();
        (usize::try_from(w).unwrap(), usize::try_from(h).unwrap(), px)
    }

    /// The share of pixels whose green is above 200 (white), over a decoded frame.
    fn white_share(w: usize, h: usize, px: &[u8]) -> f64 {
        let stride = px.len() / h;
        let mut white = 0usize;
        for y in 0..h {
            for x in 0..w {
                if px[y * stride + x * 4 + 1] > 200 {
                    white += 1;
                }
            }
        }
        white as f64 / (w * h) as f64
    }

    /// Like `start`, with the first buffer from `first`.
    fn start_with(spec: Spec, first: impl FnOnce(&gst_app::AppSrc) + Send + 'static) -> (FrameStream, gst_app::AppSrc, Arc<FrameSlot>) {
        let src = fake_source();
        let slot = Arc::new(FrameSlot::new());
        let pusher = src.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            first(&pusher);
        });
        let (stream, _n) = FrameStream::start(src.clone().upcast(), None, spec, slot.clone()).unwrap();
        t.join().unwrap();
        (stream, src, slot)
    }

    #[test]
    fn a_window_crop_sends_only_the_window() {
        // A monitor-size buffer with padded rows and a window at (13, 7),
        // 115 x 87 (odd width), as Mutter sends a window stream.
        let crop = (13, 7, 115, 87);
        let (_s, _src, slot) = start_with(spec(200, 64), move |s| push_marked(s, 320, 200, 320 * 4 + 64, crop, Some(crop)));
        let f = next(&slot, 0);
        assert_eq!(header(&f), (false, 64, 48, 1), "the window's fitted size");
        let (w, h, px) = decode(&f[HEADER_LEN..]);
        assert_eq!((w, h), (64, 48));
        assert!(white_share(w, h, &px) > 0.97, "pixels from the window region only");
    }

    #[test]
    fn a_crop_that_changes_changes_the_output_size() {
        let (_s, src, slot) =
            start_with(spec(150, 64), |s| push_marked(s, 320, 200, 1280, (0, 0, 100, 50), Some((0, 0, 100, 50))));
        assert_eq!(header(&next(&slot, 0)), (false, 64, 32, 1));
        // The window moved and became tall.
        push_marked(&src, 320, 200, 1280, (10, 10, 40, 60), Some((10, 10, 40, 60)));
        let mut after = 1;
        let f = loop {
            let f = next(&slot, after);
            after = header(&f).3;
            if !header(&f).0 {
                break f;
            }
            assert!(after < 20, "the moved window never arrived");
        };
        assert_eq!(header(&f).1..=header(&f).2, 40..=60);
        let (w, h, px) = decode(&f[HEADER_LEN..]);
        assert!(white_share(w, h, &px) > 0.97);
    }

    #[test]
    fn a_buffer_without_crop_meta_sends_the_whole_frame() {
        let (_s, _src, slot) = start_with(spec(200, 64), |s| push_marked(s, 320, 200, 320 * 4 + 64, (0, 0, 320, 200), None));
        let f = next(&slot, 0);
        assert_eq!(header(&f), (false, 64, 40, 1));
        let (w, h, px) = decode(&f[HEADER_LEN..]);
        assert!(white_share(w, h, &px) > 0.97);
    }

    /// Pushes a `w` x `h` BGRx buffer of `len` bytes of `fill`, with no
    /// VideoMeta, `crop` as its VideoCropMeta when given, and the CORRUPTED
    /// flag when `corrupted`.
    fn push_raw(src: &gst_app::AppSrc, w: i32, h: i32, len: usize, fill: u8, crop: Option<(u32, u32, u32, u32)>, corrupted: bool) {
        let caps = gst::Caps::builder("video/x-raw")
            .field("format", "BGRx")
            .field("width", w)
            .field("height", h)
            .field("framerate", gst::Fraction::new(0, 1))
            .build();
        src.set_caps(Some(&caps));
        let mut buf = gst::Buffer::from_mut_slice(vec![fill; len]);
        {
            let b = buf.get_mut().unwrap();
            if let Some(c) = crop {
                gst_video::VideoCropMeta::add(b, c);
            }
            if corrupted {
                b.set_flags(gst::BufferFlags::CORRUPTED);
            }
        }
        src.push_buffer(buf).unwrap();
    }

    #[test]
    fn a_short_buffer_is_no_frame_and_the_share_goes_on() {
        // Shorter than its caps say, cropped and whole: neither ends the
        // share (M4); the next good buffer is the first frame.
        let (_s, src, slot) = start_with(spec(150, 64), |s| push_raw(s, 320, 200, 320 * 4 * 100, 128, Some((0, 150, 100, 50)), false));
        std::thread::sleep(Duration::from_millis(300));
        push_raw(&src, 320, 200, 320 * 4 * 100, 128, None, false);
        std::thread::sleep(Duration::from_millis(300));
        assert!(!slot.is_ended(), "a short buffer ended the share");
        push(&src, 100, 50, "BGRx");
        assert_eq!(header(&next(&slot, 0)), (false, 64, 32, 1));
    }

    #[test]
    fn a_corrupted_buffer_is_never_encoded() {
        let (_s, src, slot) = start_with(spec(150, 64), |s| push_raw(s, 320, 200, 320 * 4 * 200, 128, None, true));
        std::thread::sleep(Duration::from_millis(300));
        assert!(!slot.is_ended());
        push(&src, 100, 50, "BGRx");
        // The first frame is the good buffer's, not the corrupted one's.
        assert_eq!(header(&next(&slot, 0)), (false, 64, 32, 1));
    }

    /// The share of white pixels in columns `x0..x1` of a decoded frame.
    fn white_share_cols(w: usize, h: usize, px: &[u8], x0: usize, x1: usize) -> f64 {
        let stride = px.len() / h;
        let mut white = 0usize;
        for y in 0..h {
            for x in x0..x1.min(w) {
                if px[y * stride + x * 4 + 1] > 200 {
                    white += 1;
                }
            }
        }
        white as f64 / ((x1.min(w) - x0) * h) as f64
    }

    #[test]
    fn padded_rows_without_video_meta_are_read_at_the_derived_stride() {
        // Shared memory with rows padded to 1344 bytes and no VideoMeta:
        // the stride is the buffer's size over its height (M7).
        let crop = (13, 7, 115, 87);
        let (_s, src, slot) =
            start_with(spec(150, 64), move |s| push_marked_meta(s, 320, 200, 320 * 4 + 64, crop, Some(crop), false));
        let f = next(&slot, 0);
        assert_eq!(header(&f), (false, 64, 48, 1));
        let (w, h, px) = decode(&f[HEADER_LEN..]);
        assert!(white_share(w, h, &px) > 0.97, "the window's rows, not sheared ones");
        // The whole buffer, left half white.
        push_marked_meta(&src, 320, 200, 320 * 4 + 64, (0, 0, 160, 200), None, false);
        let mut after = 1;
        let f = loop {
            let f = next(&slot, after);
            after = header(&f).3;
            if !header(&f).0 {
                break f;
            }
            assert!(after < 20, "the whole buffer never arrived");
        };
        assert_eq!(header(&f), (false, 64, 40, after));
        let (w, h, px) = decode(&f[HEADER_LEN..]);
        assert!(white_share_cols(w, h, &px, 0, w / 2 - 2) > 0.95, "left half white");
        assert!(white_share_cols(w, h, &px, w / 2 + 2, w) < 0.05, "right half black");
    }

    #[test]
    fn a_buffer_whose_size_fits_no_stride_is_no_frame() {
        let (_s, src, slot) = start_with(spec(150, 64), |s| push_raw(s, 320, 200, 320 * 4 * 200 + 7, 128, None, false));
        std::thread::sleep(Duration::from_millis(300));
        assert!(!slot.is_ended());
        push(&src, 100, 50, "BGRx");
        assert_eq!(header(&next(&slot, 0)), (false, 64, 32, 1));
    }

    #[test]
    fn an_empty_crop_is_not_a_frame() {
        let (_s, src, slot) =
            start_with(spec(150, 64), |s| push_marked(s, 320, 200, 1280, (0, 0, 0, 0), Some((5, 5, 0, 0))));
        std::thread::sleep(Duration::from_millis(400));
        push_marked(&src, 320, 200, 1280, (0, 0, 100, 50), Some((0, 0, 100, 50)));
        // The first frame is the window that had a size.
        assert_eq!(header(&next(&slot, 0)), (false, 64, 32, 1));
    }
}
