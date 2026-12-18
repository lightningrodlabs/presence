//! G6 spike (throwaway): xdg-desktop-portal ScreenCast via ashpd, frames through
//! a GStreamer 1.20 pipeline (pipewiresrc -> capsfilter (frame-dropping probe) -> jpegenc -> appsink).
//! Prints SRC CAPS, FRAMES, JPEG_MEDIAN, CPU_PERCENT and writes first.jpg.
use ashpd::desktop::{
    screencast::{CursorMode, Screencast, SelectSourcesOptions, SourceType},
    PersistMode,
};
use gstreamer as gst;
use gst::prelude::*;
use std::os::fd::AsRawFd;
use std::time::{Duration, Instant};

fn arg(name: &str, default: u64) -> u64 {
    let a: Vec<String> = std::env::args().collect();
    a.iter()
        .position(|x| x == name)
        .and_then(|i| a.get(i + 1))
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

fn arg_str(name: &str) -> String {
    let a: Vec<String> = std::env::args().collect();
    a.iter().position(|x| x == name).and_then(|i| a.get(i + 1)).cloned().unwrap_or_default()
}

fn cpu_seconds() -> f64 {
    // /proc/self/stat: utime and stime are fields 14 and 15, after the ")" of comm.
    let s = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
    let rest = s.rsplit_once(')').map(|x| x.1).unwrap_or("");
    let f: Vec<&str> = rest.split_whitespace().collect();
    let ticks: f64 = f.get(11).and_then(|v| v.parse().ok()).unwrap_or(0.0)
        + f.get(12).and_then(|v| v.parse().ok()).unwrap_or(0.0);
    ticks / 100.0 // CLK_TCK is 100 on Linux
}

#[tokio::main]
async fn main() {
    let fps = arg("--fps", 5);
    let side = arg("--side", 1280);
    let seconds = arg("--seconds", 10);
    match tokio::time::timeout(Duration::from_secs(60), portal()).await {
        Ok(Ok((fd, node, size))) => {
            if let Err(e) = capture(fd, node, size, fps, side, seconds, &arg_str("--src-props")) {
                eprintln!("capture failed: {e}");
                std::process::exit(1);
            }
        }
        Ok(Err(e)) => {
            eprintln!("portal failed: {e}");
            std::process::exit(1);
        }
        Err(_) => {
            eprintln!("portal did not answer within 60 s (no dialog answered, or no portal running)");
            std::process::exit(2);
        }
    }
}

async fn portal() -> Result<(std::os::fd::OwnedFd, u32, Option<(i32, i32)>), Box<dyn std::error::Error>> {
    let proxy = Screencast::new().await?;
    let session = proxy.create_session(Default::default()).await?;
    let cursor = proxy.available_cursor_modes().await.unwrap_or_default();
    let cursor_mode = if cursor.contains(CursorMode::EMBEDDED) {
        CursorMode::EMBEDDED
    } else {
        CursorMode::HIDDEN
    };
    eprintln!("available cursor modes {cursor:?}, using {cursor_mode:?}");
    proxy
        .select_sources(
            &session,
            SelectSourcesOptions::default()
                .set_cursor_mode(cursor_mode)
                .set_sources(SourceType::MONITOR | SourceType::WINDOW)
                .set_multiple(false)
                .set_persist_mode(PersistMode::DoNot),
        )
        .await?;
    let response = proxy.start(&session, None, Default::default()).await?.response()?;
    let stream = response.streams().first().ok_or("portal returned no stream")?;
    let node = stream.pipe_wire_node_id();
    let size = stream.size();
    eprintln!("portal stream node {node} size {size:?}");
    let fd = proxy.open_pipe_wire_remote(&session, Default::default()).await?;
    // The session must stay open while we capture; leak it for the process life.
    std::mem::forget(session);
    Ok((fd, node, size))
}

fn capture(
    fd: std::os::fd::OwnedFd,
    node: u32,
    size: Option<(i32, i32)>,
    fps: u64,
    side: u64,
    seconds: u64,
    src_props: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    gst::init()?;
    let (sw, sh) = size.map(|(w, h)| (w.max(1) as u64, h.max(1) as u64)).unwrap_or((16, 9));
    let (w, h) = if sw >= sh {
        (side, (side * sh / sw).max(2))
    } else {
        ((side * sw / sh).max(2), side)
    };
    let (w, h) = (w & !1, h & !1);
    let desc = format!(
        "pipewiresrc name=src fd={} path={} do-timestamp=true {} ! capsfilter name=cf caps=\"video/x-raw,format=(string){{BGRx,BGRA}}\" ! videoconvert ! videoscale ! video/x-raw,width={},height={} ! jpegenc quality=60 ! appsink name=sink sync=false max-buffers=4 drop=true",
        fd.as_raw_fd(), node, src_props, w, h
    );
    eprintln!("pipeline: {desc}");
    let pipeline = gst::parse::launch(&desc)?.downcast::<gst::Pipeline>().map_err(|_| "not a pipeline")?;
    let sink = pipeline.by_name("sink").ok_or("no sink")?.downcast::<gstreamer_app::AppSink>().map_err(|_| "sink type")?;
    let src = pipeline.by_name("src").ok_or("no src")?;
    // R1: limit the rate by dropping buffers in a pad probe (PipeWire buffers carry
    // no duration, which videorate asserts on). Drop any buffer arriving less than
    // 1000/fps ms after the last one passed.
    let seen = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let arrivals: std::sync::Arc<std::sync::Mutex<Vec<Instant>>> = Default::default();
    {
        let seen = seen.clone();
        let arrivals = arrivals.clone();
        let min_gap = Duration::from_micros(1_000_000 / fps.max(1));
        let last: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
        let pad = pipeline.by_name("cf").ok_or("no capsfilter")?.static_pad("src").ok_or("no cf src pad")?;
        pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
            seen.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let now = Instant::now();
            arrivals.lock().unwrap().push(now);
            let mut l = last.lock().unwrap();
            match *l {
                Some(t) if now.duration_since(t) < min_gap => gst::PadProbeReturn::Drop,
                _ => {
                    *l = Some(now);
                    gst::PadProbeReturn::Ok
                }
            }
        });
    }
    let play_at = Instant::now();
    pipeline.set_state(gst::State::Playing)?;

    let start = Instant::now();
    let cpu0 = cpu_seconds();
    let window = Duration::from_secs(seconds);
    let mut sizes: Vec<usize> = Vec::new();
    let mut printed_caps = false;
    let mut pipeline_failed = false;
    while start.elapsed() < window {
        if let Some(sample) = sink.try_pull_sample(gst::ClockTime::from_mseconds(200)) {
            if !printed_caps {
                if let Some(c) = src.static_pad("src").and_then(|p| p.current_caps()) {
                    println!("SRC CAPS {c}");
                    printed_caps = true;
                }
            }
            if let Some(buf) = sample.buffer() {
                if let Ok(map) = buf.map_readable() {
                    if sizes.is_empty() {
                        std::fs::write("first.jpg", map.as_slice())?;
                    }
                    sizes.push(map.len());
                }
            }
        }
        if let Some(bus) = pipeline.bus() {
            if let Some(msg) = bus.pop_filtered(&[gst::MessageType::Error]) {
                if let gst::MessageView::Error(e) = msg.view() {
                    eprintln!("pipeline error: {} ({:?})", e.error(), e.debug());
                }
                pipeline_failed = true;
                break;
            }
        }
    }
    let wall = start.elapsed().as_secs_f64();
    let cpu = cpu_seconds() - cpu0;
    let caps = src.static_pad("src").and_then(|p| p.current_caps());
    if !printed_caps {
        println!("SRC CAPS {}", caps.as_ref().map(|c| c.to_string()).unwrap_or_else(|| "none".into()));
    }
    let dmabuf = caps.as_ref().map(|c| c.to_string().contains("memory:DMABuf")).unwrap_or(false);
    println!("SRC_DMABUF {}", if dmabuf { "YES (FAIL: R3 wants system memory)" } else { "no" });
    let _ = pipeline.set_state(gst::State::Null);
    sizes.sort();
    {
        let a = arrivals.lock().unwrap();
        match a.first() {
            Some(f) => println!("SRC_FIRST_MS {}", f.duration_since(play_at).as_millis()),
            None => println!("SRC_FIRST_MS none"),
        }
        let mut gaps: Vec<f64> = a.windows(2).map(|w| w[1].duration_since(w[0]).as_secs_f64() * 1000.0).collect();
        gaps.sort_by(|x, y| x.partial_cmp(y).unwrap());
        let q = |f: f64| gaps.get(((gaps.len() as f64 - 1.0) * f) as usize).copied().unwrap_or(0.0);
        println!("SRC_GAP_MS {:.0}/{:.0}/{:.0}", q(0.5), q(0.9), gaps.last().copied().unwrap_or(0.0));
    }
    println!("SRC_BUFFERS {}", seen.load(std::sync::atomic::Ordering::Relaxed));
    println!("FRAMES {}", sizes.len());
    println!("JPEG_MEDIAN {}", sizes.get(sizes.len() / 2).copied().unwrap_or(0));
    println!("CPU_PERCENT {:.1}", cpu / wall * 100.0);
    // Where PipeWire and SPA libraries and modules were loaded from (AppImage isolation).
    for l in std::fs::read_to_string("/proc/self/maps").unwrap_or_default().lines() {
        if l.contains("pipewire") || l.contains("spa") || l.contains("gstpipewire") {
            if let Some(path) = l.split_whitespace().nth(5) {
                println!("MAPS {path}");
            }
        }
    }
    if pipeline_failed {
        return Err("pipeline reported an error".into());
    }
    Ok(())
}
