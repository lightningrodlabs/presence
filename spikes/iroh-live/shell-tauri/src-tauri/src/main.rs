//! Throwaway. The host half of the frame transport spike. See ../../../README.md.
use std::{
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tauri::{
    ipc::{Channel, InvokeBody, InvokeResponseBody, Request},
    AppHandle, Manager,
};

static OUT_FRAMES: AtomicU64 = AtomicU64::new(0);

fn test() -> String {
    std::env::var("ILTEST").unwrap_or_else(|_| "out-rgba".into())
}

#[tauri::command]
fn test_name() -> String {
    test()
}

/// The page calls this when its test starts. A hidden test minimizes the
/// window from 12 s to 32 s and prints what the host received in between.
#[tauri::command]
fn ready(app: AppHandle) {
    if !test().ends_with("hidden") {
        return;
    }
    thread::spawn(move || {
        let window = app.get_webview_window("main").expect("the window");
        thread::sleep(Duration::from_secs(12));
        window.minimize().ok();
        thread::sleep(Duration::from_secs(2));
        let before = OUT_FRAMES.load(Ordering::Relaxed);
        thread::sleep(Duration::from_secs(16));
        let got = OUT_FRAMES.load(Ordering::Relaxed) - before;
        println!("host hidden window 14 s to 30 s: out_fps={:.1}", got as f64 / 16.0);
        thread::sleep(Duration::from_secs(2));
        window.unminimize().ok();
    });
}

#[tauri::command]
fn frame_out(request: Request<'_>) -> Result<usize, String> {
    match request.body() {
        InvokeBody::Raw(bytes) => {
            OUT_FRAMES.fetch_add(1, Ordering::Relaxed);
            Ok(bytes.len())
        }
        _ => Err("the body is not raw".into()),
    }
}

#[tauri::command]
fn start_in(
    streams: u32,
    width: u32,
    height: u32,
    i420: bool,
    seconds: u64,
    on_frame: Channel<InvokeResponseBody>,
) {
    let pixels = (width * height) as usize;
    let body = if i420 { pixels * 3 / 2 } else { pixels * 4 };
    for s in 0..streams {
        let channel = on_frame.clone();
        thread::spawn(move || {
            let start = Instant::now();
            let mut n = 0u64;
            while start.elapsed() < Duration::from_secs(seconds) {
                if channel.send(InvokeResponseBody::Raw(frame(s, n, body))).is_err() {
                    break;
                }
                n += 1;
                let next = start + Duration::from_secs_f64(n as f64 / 30.0);
                thread::sleep(next.saturating_duration_since(Instant::now()));
            }
        });
    }
}

/// One frame: stream index (u32), padding, send time in ms (f64), then the pixels.
fn frame(s: u32, n: u64, body: usize) -> Vec<u8> {
    let mut buf = vec![(n as u8).wrapping_mul(3).wrapping_add(s as u8 * 30) | 0x40; 16 + body];
    buf[0..4].copy_from_slice(&s.to_le_bytes());
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0;
    buf[8..16].copy_from_slice(&now.to_le_bytes());
    buf
}

/// The WebSocket variant of both directions, on a localhost port.
fn serve_ws(listener: std::net::TcpListener) {
    use tungstenite::Message;
    for stream in listener.incoming().flatten() {
        thread::spawn(move || {
            stream.set_nodelay(true).ok();
            let Ok(mut ws) = tungstenite::accept(stream) else { return };
            while let Ok(message) = ws.read() {
                match message {
                    // Page to host: answer each frame with its byte count.
                    Message::Binary(bytes) => {
                        OUT_FRAMES.fetch_add(1, Ordering::Relaxed);
                        if ws.send(Message::Text(bytes.len().to_string().into())).is_err() {
                            return;
                        }
                    }
                    // Host to page: "in <streams> <width> <height> <i420> <seconds>".
                    Message::Text(text) => {
                        let p: Vec<u64> = text.split(' ').skip(1).filter_map(|v| v.parse().ok()).collect();
                        let (streams, pixels, i420, seconds) = (p[0] as u32, (p[1] * p[2]) as usize, p[3] == 1, p[4]);
                        let body = if i420 { pixels * 3 / 2 } else { pixels * 4 };
                        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
                        for s in 0..streams {
                            let tx = tx.clone();
                            thread::spawn(move || {
                                let start = Instant::now();
                                let mut n = 0u64;
                                while start.elapsed() < Duration::from_secs(seconds) {
                                    if tx.send(frame(s, n, body)).is_err() {
                                        break;
                                    }
                                    n += 1;
                                    let next = start + Duration::from_secs_f64(n as f64 / 30.0);
                                    thread::sleep(next.saturating_duration_since(Instant::now()));
                                }
                            });
                        }
                        drop(tx);
                        for buf in rx {
                            if ws.send(Message::Binary(buf.into())).is_err() {
                                return;
                            }
                        }
                    }
                    _ => {}
                }
            }
        });
    }
}

static WS_PORT: AtomicU64 = AtomicU64::new(0);

#[tauri::command]
fn ws_port() -> u64 {
    WS_PORT.load(Ordering::Relaxed)
}

#[tauri::command]
fn report(line: String) {
    println!("{line}");
}

#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

fn main() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a port");
    WS_PORT.store(listener.local_addr().unwrap().port() as u64, Ordering::Relaxed);
    thread::spawn(move || serve_ws(listener));
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![test_name, ready, frame_out, start_in, report, quit, ws_port])
        .run(tauri::generate_context!())
        .expect("the shell");
}
