//! The capture pipeline: PipeWire buffers in, JPEG frames into a
//! [`FrameSlot`] (spec 5.1, R0 to R5).
//!
//! Two GStreamer pipelines and one thread:
//!
//! - capture: `pipewiresrc ! capsfilter (system-memory BGRx/BGRA) ! appsink
//!   (max-buffers=1, drop=true)`. The appsink holds only the newest buffer;
//!   every older one is dropped there, before any conversion (R1, R5).
//! - encode: `appsrc ! videoconvert ! videoscale ! capsfilter ! jpegenc !
//!   appsink`, fed one buffer at a time by the thread.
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

/// The source format the start negotiated.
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
        let chain = [src.upcast_ref(), &convert, &scale, &scaled, &jpeg, sink.upcast_ref()];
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

    fn encode(&mut self, sample: gst::Sample) -> Result<(u16, u16, Vec<u8>), String> {
        let caps = sample.caps_owned().ok_or("a captured buffer has no caps")?;
        if self.src_caps.as_ref() != Some(&caps) {
            // R4: the source changed size (a resized window), or this is the first.
            self.src_size = caps_size(&caps).ok_or("captured caps have no size")?;
            self.src.set_caps(Some(&caps));
            self.src_caps = Some(caps);
            self.set_out();
        }
        let buffer = sample.buffer_owned().ok_or("a captured sample has no buffer")?;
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
        Ok((w, h, map.as_slice().to_vec()))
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
                Ok((w, h, jpeg)) => {
                    slot.put(w, h, jpeg);
                    last_emit = Some(now);
                }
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
}
