//! Throwaway. A whole call in one process: the page (or a host thread) makes
//! one stream, iroh-live encodes and publishes it, and N remote broadcasts are
//! decoded and sent to the page as I420 over a localhost WebSocket.
//! Env: ILCALL=<w>x<h>:<fps>:<page|native>, ILPEERS=<ticket>,<ticket>,...
use std::{
    sync::{atomic::{AtomicU64, Ordering}, mpsc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use iroh::{endpoint::Builder, protocol::Router};
use iroh_live::{
    layout::LiveLayout,
    media::{video, Delay, LocalBroadcast, PlayerConfig, SubscriptionExt, VideoEncoding, VideoFormat, VideoRendition, VideoSource},
    BroadcastTicket, EndpointConfig, Node,
};
use n0_future::StreamExt as _;
use tauri::{ipc::{InvokeBody, Request}, AppHandle};

type Res<T = ()> = Result<T, Box<dyn std::error::Error>>;

struct Call { w: u32, h: u32, fps: u32, native: bool }

fn call() -> Call {
    let v = std::env::var("ILCALL").unwrap_or_else(|_| "640x360:15:page".into());
    let p: Vec<&str> = v.split(':').collect();
    let (w, h) = p[0].split_once('x').expect("a size");
    Call { w: w.parse().unwrap(), h: h.parse().unwrap(), fps: p[1].parse().unwrap(), native: p[2] == "native" }
}

static WS_PORT: AtomicU64 = AtomicU64::new(0);
static OUT: OnceLock<Mutex<Box<dyn FnMut(Vec<u8>) + Send>>> = OnceLock::new();
static IN_RX: OnceLock<Mutex<Option<mpsc::Receiver<Vec<u8>>>>> = OnceLock::new();

#[tauri::command]
fn config() -> (u32, u32, u32, bool, usize, u64) {
    let c = call();
    let peers = std::env::var("ILPEERS").map(|p| p.split(',').count()).unwrap_or(0);
    (c.w, c.h, c.fps, c.native, peers, WS_PORT.load(Ordering::Relaxed))
}

#[tauri::command]
fn frame_out(request: Request<'_>) -> Result<usize, String> {
    match request.body() {
        InvokeBody::Raw(bytes) => {
            if let Some(push) = OUT.get() {
                (push.lock().unwrap())(bytes.clone());
            }
            Ok(bytes.len())
        }
        _ => Err("the body is not raw".into()),
    }
}

#[tauri::command]
fn report(line: String) { println!("{line}"); }

#[tauri::command]
fn quit(app: AppHandle) { app.exit(0); }

fn now_micros() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_micros() as u64
}

async fn run(in_tx: mpsc::Sender<Vec<u8>>) -> Res {
    let c = call();
    let endpoint = EndpointConfig::from_env()?.apply(Builder::empty()).bind().await?;
    let layout = LiveLayout::default();
    let node = Node::new(endpoint.clone(), layout.config());
    let _router = node.mount(Router::builder(endpoint)).spawn();
    let broadcast: LocalBroadcast = layout.publish(&node, "hello")?;
    let size = video::Size::new(c.w, c.h);
    let format = VideoFormat { size, rate: video::FrameRate::new(c.fps, 1).expect("a rate") };
    let (video_tx, source) = VideoSource::push(format);
    let mut rendition = VideoRendition::new("src");
    rendition.config.join = Duration::from_secs(1);
    broadcast.set_video(source, VideoEncoding::single(rendition))?;
    println!("ticket {}", layout.ticket(node.id(), "hello")?);

    let push = move |data: Vec<u8>| {
        if let Ok(i420) = video::I420::new(size, data) {
            let at = iroh_live::moq_net::Timestamp::from_micros(now_micros()).expect("in range");
            video_tx.push(video::Frame::new(at, video::Surface::I420(i420))).ok();
        }
    };
    if c.native {
        // The engine makes the frames itself: nothing crosses from the page.
        let mut push = push;
        thread::spawn(move || {
            let len = (c.w * c.h * 3 / 2) as usize;
            let frames: Vec<Vec<u8>> = (0..30u32).map(|n| {
                let mut f = vec![128u8; len];
                for y in 0..c.h { for x in 0..c.w {
                    f[(y * c.w + x) as usize] = if ((x + n * 16) / 64) % 2 == 0 { 200 } else { (y * 255 / c.h) as u8 };
                } }
                f
            }).collect();
            let start = Instant::now();
            let mut n = 0u64;
            loop {
                push(frames[(n % 30) as usize].clone());
                n += 1;
                let next = start + Duration::from_secs_f64(n as f64 / c.fps as f64);
                thread::sleep(next.saturating_duration_since(Instant::now()));
            }
        });
    } else {
        OUT.set(Mutex::new(Box::new(push))).ok();
    }

    let peers = std::env::var("ILPEERS").unwrap_or_default();
    let mut tasks = Vec::new();
    for (s, ticket) in peers.split(',').filter(|t| !t.is_empty()).enumerate() {
        let subscription = node.subscribe_ticket(&ticket.parse::<BroadcastTicket>()?).await?;
        let config = PlayerConfig::default().with_latency(Delay {
            min: Some(Duration::from_millis(60)),
            max: Some(Duration::from_millis(100)),
        });
        let player = subscription.remote_broadcast().play(config)?;
        let tx = in_tx.clone();
        tasks.push(tokio::spawn(async move {
            let _keep = (subscription, player.status());
            let mut frames = player.video_frames();
            while let Some(frame) = frames.next().await {
                let Ok(i420) = frame.surface.to_i420() else { continue };
                let (w, h) = (i420.width(), i420.height());
                let data = i420.into_owned().into_data();
                let mut buf = Vec::with_capacity(16 + data.len());
                buf.extend_from_slice(&(s as u32).to_le_bytes());
                buf.extend_from_slice(&(w as u16).to_le_bytes());
                buf.extend_from_slice(&(h as u16).to_le_bytes());
                buf.extend_from_slice(&(now_micros() as f64 / 1000.0).to_le_bytes());
                buf.extend_from_slice(&data);
                if tx.send(buf).is_err() { break; }
            }
        }));
    }
    std::future::pending::<()>().await;
    Ok(())
}

fn serve_ws(listener: std::net::TcpListener) {
    for stream in listener.incoming().flatten() {
        let Some(rx) = IN_RX.get().and_then(|m| m.lock().unwrap().take()) else { continue };
        thread::spawn(move || {
            stream.set_nodelay(true).ok();
            let Ok(mut ws) = tungstenite::accept(stream) else { return };
            for buf in rx {
                if ws.send(tungstenite::Message::Binary(buf.into())).is_err() { return; }
            }
        });
    }
}

fn main() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a port");
    WS_PORT.store(listener.local_addr().unwrap().port() as u64, Ordering::Relaxed);
    let (in_tx, in_rx) = mpsc::channel();
    IN_RX.set(Mutex::new(Some(in_rx))).ok();
    thread::spawn(move || serve_ws(listener));
    thread::spawn(move || {
        let runtime = tokio::runtime::Runtime::new().expect("a runtime");
        if let Err(e) = runtime.block_on(run(in_tx)) {
            println!("failed: {e}");
        }
    });
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![config, frame_out, report, quit])
        .run(tauri::generate_context!())
        .expect("the shell");
}
