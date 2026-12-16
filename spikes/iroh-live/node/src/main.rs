//! Throwaway spike binary. See ../README.md.
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use clap::{Parser, Subcommand};
use iroh::{Endpoint, RelayMode, RelayUrl, endpoint::Builder, protocol::Router};
use iroh_live::{
    BroadcastTicket, EndpointConfig, Node, NodeConfig,
    layout::LiveLayout,
    media::{
        AudioEncoding, AudioFormat, AudioMode, AudioSource, Delay, LocalBroadcast, MediaSpec,
        PlayerConfig, SubscriptionExt, VideoEncoding, VideoFormat, VideoRendition, VideoSource,
        audio, video,
    },
};

type Res<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[derive(Parser)]
struct Cli {
    /// Use this one iroh relay and no IP transport, so every path is relayed.
    #[arg(long, global = true)]
    relay_only: Option<String>,
    /// With --relay-only: use no n0 address lookup. A watcher builds the
    /// publisher's address from the ticket's endpoint id and the relay URL.
    #[arg(long, global = true)]
    no_n0: bool,
    /// Watch through this media relay (its endpoint id) and never dial the publisher.
    #[arg(long, global = true)]
    via: Option<String>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Publish a test pattern (or the camera) and print the ticket.
    Publish {
        #[arg(long)]
        camera: bool,
    },
    /// Publish frames and PCM that this program makes, stamped with wall-clock time.
    Push {
        #[arg(long, default_value_t = 1280)]
        width: u32,
        #[arg(long, default_value_t = 720)]
        height: u32,
        #[arg(long, default_value_t = 30)]
        fps: u32,
        #[arg(long, default_value_t = 30)]
        seconds: u64,
        /// Hand over I420 frames instead of RGBA.
        #[arg(long)]
        i420: bool,
        /// Offer 180, 360 and 720 line renditions instead of one.
        #[arg(long)]
        ladder: bool,
        #[arg(long)]
        no_audio: bool,
    },
    /// Publish an H.264 Annex-B file that another encoder made, without an encoder here.
    PushAnnexb {
        file: std::path::PathBuf,
        #[arg(long, default_value_t = 30)]
        fps: u32,
    },
    /// Print the endpoint id of the key in IROH_SECRET.
    Id,
    /// Publish a test pattern to an audience that changes while it runs.
    Audience {
        /// In the audience from the start.
        #[arg(long)]
        first: String,
        /// Joins the audience after 10 s.
        #[arg(long)]
        second: String,
    },
    /// Read frames of a ticket and print one line per frame.
    Watch {
        ticket: String,
        #[arg(long, default_value_t = 100)]
        frames: u32,
        /// Also decode the audio and count its frames.
        #[arg(long)]
        audio: bool,
        /// Convert every decoded frame on the CPU: rgba or i420.
        #[arg(long)]
        convert: Option<String>,
        /// Do not read the capture time out of the picture.
        #[arg(long)]
        no_stamp: bool,
        /// Keep trying to subscribe, and report when frames start and stop.
        #[arg(long)]
        retry: bool,
    },
}

#[tokio::main]
async fn main() -> Res {
    tracing_subscriber::fmt().with_writer(std::io::stderr).with_max_level(tracing_subscriber::filter::LevelFilter::WARN).init();
    let cli = Cli::parse();
    let relay = Net { relay_only: cli.relay_only, no_n0: cli.no_n0, via: cli.via };
    match cli.cmd {
        Cmd::Publish { camera } => publish(relay, camera).await,
        Cmd::Push { width, height, fps, seconds, i420, ladder, no_audio } => {
            push(relay, width, height, fps, seconds, i420, ladder, !no_audio).await
        }
        Cmd::PushAnnexb { file, fps } => push_annexb(relay, file, fps).await,
        Cmd::Id => {
            println!("{}", bind(relay, None).await?.id());
            Ok(())
        }
        Cmd::Audience { first, second } => audience(relay, first, second).await,
        Cmd::Watch { ticket, frames, audio, convert, no_stamp, retry } => {
            if retry {
                return watch_retry(relay, ticket).await;
            }
            watch(relay, ticket, frames, audio, convert, no_stamp).await
        }
    }
}

struct Net {
    relay_only: Option<String>,
    no_n0: bool,
    via: Option<String>,
}

/// Binds the endpoint. `peer` is the ticket of the endpoint a watcher will dial.
async fn bind(net: Net, peer: Option<&str>) -> Res<Endpoint> {
    let mut builder = EndpointConfig::from_env()?.apply(Builder::empty());
    if let Some(url) = net.relay_only {
        let url: RelayUrl = url.parse()?;
        builder = builder.relay_mode(RelayMode::custom([url.clone()])).clear_ip_transports();
        if net.no_n0 {
            builder = builder.clear_address_lookup();
            let lookup = iroh::address_lookup::memory::MemoryLookup::new();
            if let Some(ticket) = peer {
                let id = ticket.trim_start_matches("ilv1:").split('/').next().unwrap_or("");
                let id: iroh::EndpointId = id.parse()?;
                lookup.add_endpoint_info(iroh::EndpointAddr::new(id).with_relay_url(url));
            }
            builder = builder.address_lookup(lookup);
        }
    }
    let endpoint = builder.bind().await?;
    eprintln!("bound sockets: {:?}", endpoint.bound_sockets());
    Ok(endpoint)
}

fn now_micros() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_micros() as u64
}

async fn publish(relay: Net, camera: bool) -> Res {
    let endpoint = bind(relay, None).await?;
    let layout = LiveLayout::default();
    let node = Node::new(endpoint.clone(), layout.config());
    let router = node.mount(Router::builder(endpoint)).spawn();
    let broadcast: LocalBroadcast = layout.publish(&node, "hello")?;
    let spec = if camera { MediaSpec::camera() } else { MediaSpec::test() };
    broadcast.set_media(spec).await?;
    println!("{}", layout.ticket(node.id(), "hello")?);
    tokio::signal::ctrl_c().await?;
    router.shutdown().await?;
    Ok(())
}

async fn audience(relay: Net, first: String, second: String) -> Res {
    use iroh_live::node::policy::Policy;
    use std::{collections::BTreeSet, sync::{Arc, RwLock}};
    let first: iroh::EndpointId = first.parse()?;
    let second: iroh::EndpointId = second.parse()?;
    let allowed = Arc::new(RwLock::new(BTreeSet::from([first])));
    let known = allowed.clone();
    let layout = LiveLayout::default();
    let policy = layout
        .policy()
        .filter(move |request| known.read().unwrap().contains(request.peer()));
    let endpoint = bind(relay, None).await?;
    let node = Node::new(endpoint.clone(), NodeConfig::default().with_policy(policy));
    let router = node.mount(Router::builder(endpoint)).spawn();
    let broadcast: LocalBroadcast = layout.publish(&node, "hello")?;
    broadcast.set_media(MediaSpec::test()).await?;
    println!("{}", layout.ticket(node.id(), "hello")?);
    let start = Instant::now();
    tokio::time::sleep(Duration::from_secs(10)).await;
    allowed.write().unwrap().insert(second);
    node.reauthorize(second);
    eprintln!("t={:.1} added the second watcher", start.elapsed().as_secs_f64());
    tokio::time::sleep(Duration::from_secs(10)).await;
    allowed.write().unwrap().remove(&first);
    node.reauthorize(first);
    eprintln!("t={:.1} removed the first watcher", start.elapsed().as_secs_f64());
    tokio::time::sleep(Duration::from_secs(10)).await;
    router.shutdown().await?;
    Ok(())
}

/// Tries to subscribe once a second for 30 s. Prints when frames start and stop.
async fn watch_retry(relay: Net, ticket: String) -> Res {
    let endpoint = bind(relay, Some(&ticket)).await?;
    let ticket: BroadcastTicket = ticket.parse()?;
    let node = Node::new(endpoint.clone(), NodeConfig::default());
    let start = Instant::now();
    let t = || start.elapsed().as_secs_f64();
    while t() < 28.0 {
        let subscription = match node.subscribe_ticket(&ticket).await {
            Ok(s) => s,
            Err(e) => {
                println!("t={:.1} subscribe failed: {e}", t());
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        let player = subscription.remote_broadcast().play(PlayerConfig::default())?;
        let mut frames = player.video_frames();
        let mut n = 0u32;
        loop {
            match tokio::time::timeout(Duration::from_secs(2), frames.next()).await {
                Ok(Some(_)) => {
                    n += 1;
                    if n == 1 {
                        println!("t={:.1} first frame", t());
                    }
                }
                Ok(None) => {
                    println!("t={:.1} the video ended after {n} frames", t());
                    break;
                }
                Err(_) => {
                    println!("t={:.1} no frame for 2 s after {n} frames", t());
                    break;
                }
            }
            if t() > 28.0 {
                println!("t={:.1} still receiving, {n} frames", t());
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Ok(())
}

fn encoding(ladder: bool) -> VideoEncoding {
    encoding_for(ladder, 1280)
}

/// A source that is not 1280 wide gets one rendition at its own size.
fn encoding_for(ladder: bool, width: u32) -> VideoEncoding {
    if width != 1280 {
        let mut own = VideoRendition::new("src");
        own.config.join = Duration::from_secs(1);
        return VideoEncoding::single(own);
    }
    let mut high = VideoRendition::p720();
    high.config.join = Duration::from_secs(1);
    if !ladder {
        return VideoEncoding::single(high);
    }
    let mut mid = VideoRendition::p360();
    mid.config.join = Duration::from_secs(1);
    let mut low = VideoRendition::new("180p");
    low.size = Some(video::Size::new(320, 180));
    low.config.join = Duration::from_secs(1);
    VideoEncoding::ladder([low, mid, high])
}

/// Thirty frames of a moving pattern, made once so the loop measures the hand-over.
fn pattern(width: u32, height: u32) -> Vec<Vec<u8>> {
    (0..30u32)
        .map(|n| {
            let mut buf = vec![0u8; (width * height * 4) as usize];
            for y in 0..height {
                for x in 0..width {
                    let i = ((y * width + x) * 4) as usize;
                    let bar = ((x + n * 16) / 64) % 2 == 0;
                    buf[i] = if bar { 220 } else { 30 };
                    buf[i + 1] = (y * 255 / height) as u8;
                    buf[i + 2] = ((x + y + n * 8) % 256) as u8;
                    buf[i + 3] = 255;
                }
            }
            buf
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
async fn push(
    relay: Net,
    width: u32,
    height: u32,
    fps: u32,
    seconds: u64,
    i420: bool,
    ladder: bool,
    with_audio: bool,
) -> Res {
    let endpoint = bind(relay, None).await?;
    let layout = LiveLayout::default();
    let node = Node::new(endpoint.clone(), layout.config());
    let router = node.mount(Router::builder(endpoint)).spawn();
    let broadcast: LocalBroadcast = layout.publish(&node, "hello")?;

    let size = video::Size::new(width, height);
    let format = VideoFormat { size, rate: video::FrameRate::new(fps, 1).expect("a rate") };
    let (video_tx, video_source) = VideoSource::push(format);
    broadcast.set_video(video_source, encoding_for(ladder, width))?;

    let audio_tx = if with_audio {
        let format = AudioFormat { sample_rate: 48_000, layout: audio::Layout::Mono };
        let (tx, source) = AudioSource::push(format);
        broadcast.set_audio(source, AudioEncoding::voice())?;
        Some(tx)
    } else {
        None
    };
    println!("{}", layout.ticket(node.id(), "hello")?);

    let rgba = pattern(width, height);
    let frames: Vec<Vec<u8>> = rgba
        .iter()
        .map(|b| {
            let surface = video::Surface::rgba(b, size).expect("a surface");
            surface.to_i420().expect("i420").into_owned().into_data()
        })
        .collect();

    let video_thread = std::thread::spawn(move || {
        let period = Duration::from_secs_f64(1.0 / fps as f64);
        let start = Instant::now();
        let mut n = 0u64;
        let mut hand_over = Duration::ZERO;
        while start.elapsed() < Duration::from_secs(seconds) {
            let t0 = Instant::now();
            let i = (n % 30) as usize;
            // RGBA pays the conversion on every frame, as a page-pushed frame would.
            let now = now_micros();
            let surface = if i420 {
                let mut data = frames[i].clone();
                stamp(&mut data, width, 1, now);
                video::Surface::I420(video::I420::new(size, data).expect("i420"))
            } else {
                let mut data = rgba[i].clone();
                stamp(&mut data, width, 4, now);
                video::Surface::rgba(&data, size).expect("a surface")
            };
            let at = moq_ts(now);
            if video_tx.push(video::Frame::new(at, surface)).is_err() {
                break;
            }
            hand_over += t0.elapsed();
            n += 1;
            let next = start + period * n as u32;
            std::thread::sleep(next.saturating_duration_since(Instant::now()));
        }
        eprintln!(
            "pushed video frames={n} mean_hand_over_ms={:.2}",
            hand_over.as_secs_f64() * 1000.0 / n.max(1) as f64
        );
    });

    let audio_thread = audio_tx.map(|tx| {
        std::thread::spawn(move || {
            let start = Instant::now();
            let mut n = 0u64;
            while start.elapsed() < Duration::from_secs(seconds) {
                // 20 ms of a 440 Hz tone, mono f32.
                let mut bytes = Vec::with_capacity(960 * 4);
                for k in 0..960u64 {
                    let t = (n * 960 + k) as f32 / 48_000.0;
                    let v = (t * 440.0 * std::f32::consts::TAU).sin() * 0.2;
                    bytes.extend_from_slice(&v.to_le_bytes());
                }
                let at = moq_ts(now_micros());
                if tx.push(audio::Frame::new(at, bytes.into())).is_err() {
                    break;
                }
                n += 1;
                let next = start + Duration::from_millis(20) * n as u32;
                std::thread::sleep(next.saturating_duration_since(Instant::now()));
            }
            eprintln!("pushed audio blocks={n}");
        })
    });

    let status = broadcast.status();
    let reporter = {
        let broadcast = broadcast.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                eprintln!("status {:?}", *status.borrow());
                eprintln!("stats {:?}", broadcast.stats());
            }
        })
    };

    tokio::task::spawn_blocking(move || {
        video_thread.join().ok();
        if let Some(t) = audio_thread {
            t.join().ok();
        }
    })
    .await?;
    reporter.abort();
    router.shutdown().await?;
    Ok(())
}

/// Writes `micros` as 64 black or white blocks along the top edge. The
/// broadcast re-anchors timestamps, so the picture carries the capture time.
fn stamp(buf: &mut [u8], width: u32, bytes_per_pixel: usize, micros: u64) {
    let bs = (width / 80) as usize;
    for bit in 0..64 {
        let v = if micros >> bit & 1 == 1 { 255 } else { 0 };
        for y in 0..bs {
            for x in 0..bs {
                let i = (y * width as usize + bit * bs + x) * bytes_per_pixel;
                for c in 0..bytes_per_pixel.min(3) {
                    buf[i + c] = v;
                }
            }
        }
    }
}

/// Reads the stamp back from a luma plane without row padding.
fn read_stamp(y_plane: &[u8], width: u32) -> u64 {
    let bs = (width / 80) as usize;
    (0..64).fold(0u64, |acc, bit| {
        let i = (bs / 2) * width as usize + bit * bs + bs / 2;
        acc | ((y_plane[i] > 128) as u64) << bit
    })
}

fn moq_ts(micros: u64) -> iroh_live::moq_net::Timestamp {
    iroh_live::moq_net::Timestamp::from_micros(micros).expect("in range")
}

async fn watch(
    relay: Net,
    ticket: String,
    count: u32,
    with_audio: bool,
    convert: Option<String>,
    no_stamp: bool,
) -> Res {
    let via = relay.via.clone();
    let endpoint = bind(relay, Some(&ticket)).await?;
    let node = Node::new(endpoint.clone(), LiveLayout::default().config());
    // Held for the whole watch: dropping the link detaches from the media relay.
    let mut _link = None;
    let subscription = match via {
        Some(id) => {
            use iroh_live::node::{Reach, RelayConfig};
            // The relay pulls the ticket that the link URL names as its path.
            _link = Some(node.attach_relay(RelayConfig::new(format!("iroh://{id}/{ticket}").parse()?))?);
            // The media relay pulls a name that parses as a ticket.
            node.subscribe(&ticket, Reach::Relays).await?
        }
        None => node.subscribe_ticket(&ticket.parse::<BroadcastTicket>()?).await?,
    };
    let mut config = PlayerConfig::default().with_latency(Delay {
        min: Some(Duration::from_millis(60)),
        max: Some(Duration::from_millis(100)),
    });
    if with_audio {
        config = config.with_audio(AudioMode::Decode);
    }
    let player = subscription.remote_broadcast().play(config)?;

    let audio_count = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    if with_audio {
        let mut audio_frames = player.audio_frames();
        let counter = audio_count.clone();
        tokio::spawn(async move {
            while audio_frames.next().await.is_some() {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        });
    }

    let mut frames = player.video_frames();
    let mut delays: Vec<f64> = Vec::new();
    let mut first = None;
    // Which kind of address carries the data: sampled every 30 frames.
    let peer = ticket.parse::<BroadcastTicket>().ok().map(|t| t.peer());
    let (mut direct, mut relayed, mut unknown) = (0u32, 0u32, 0u32);
    for i in 1..=count {
        if i % 30 == 0 {
            let info = match peer {
                Some(p) => endpoint.remote_info(p).await,
                None => None,
            };
            let active: Vec<_> = info
                .iter()
                .flat_map(|r| r.addrs())
                .filter(|a| format!("{:?}", a.usage()) == "Active")
                .collect();
            if active.iter().any(|a| a.addr().is_ip()) {
                direct += 1;
            } else if active.iter().any(|a| a.addr().is_relay()) {
                relayed += 1;
            } else {
                unknown += 1;
            }
        }
        let frame = tokio::time::timeout(Duration::from_secs(10), frames.next())
            .await?
            .ok_or("the video ended")?;
        first.get_or_insert_with(Instant::now);
        match convert.as_deref() {
            Some("rgba") => {
                frame.surface.to_rgba(&Default::default())?;
            }
            Some("i420") => {
                frame.surface.to_i420()?;
            }
            _ => {}
        }
        let now = now_micros();
        let delay = if no_stamp {
            None
        } else {
            let i420 = frame.surface.to_i420()?;
            let ts = read_stamp(i420.y(), i420.width());
            // A frame without a stamp reads as a time far from now.
            let d = (now as f64 - ts as f64) / 1000.0;
            (0.0..60_000.0).contains(&d).then_some(d)
        };
        match delay {
            Some(d) => {
                delays.push(d);
                println!("frame {i} {} {d:.1}", frame.size());
            }
            None => println!("frame {i} {} -", frame.size()),
        }
    }
    let secs = first.map(|t| t.elapsed().as_secs_f64()).unwrap_or(0.0);
    delays.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let pick = |q: f64| delays.get(((delays.len() as f64 - 1.0) * q) as usize).copied();
    println!(
        "summary frames={count} fps={:.1} delay_p50={:?} delay_p99={:?} delay_max={:?} audio_frames={} decoder={:?} path_samples=direct:{direct},relay:{relayed},unknown:{unknown}",
        (count.saturating_sub(1)) as f64 / secs.max(0.001),
        pick(0.5),
        pick(0.99),
        delays.last(),
        audio_count.load(std::sync::atomic::Ordering::Relaxed),
        player.status().borrow().decoder,
    );
    node.shutdown().await;
    endpoint.close().await;
    Ok(())
}

/// Splits an Annex-B stream into access units. A unit starts at a parameter set
/// that follows a slice, or at a slice whose first macroblock is 0.
fn access_units(data: &[u8]) -> Vec<bytes::Bytes> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && (data[i + 2] == 1 || (data[i + 2] == 0 && data[i + 3] == 1)) {
            let header = if data[i + 2] == 1 { i + 3 } else { i + 4 };
            starts.push((i, header));
            i = header;
        } else {
            i += 1;
        }
    }
    let mut units = Vec::new();
    let mut unit_start = 0;
    let mut seen_slice = false;
    for &(at, header) in &starts {
        let kind = data[header] & 0x1f;
        let slice = kind == 1 || kind == 5;
        let first_slice = slice && data.get(header + 1).is_some_and(|b| b & 0x80 != 0);
        if seen_slice && (first_slice || !slice) {
            units.push(bytes::Bytes::copy_from_slice(&data[unit_start..at]));
            unit_start = at;
            seen_slice = false;
        }
        seen_slice |= slice;
    }
    units.push(bytes::Bytes::copy_from_slice(&data[unit_start..]));
    units
}

async fn push_annexb(relay: Net, file: std::path::PathBuf, fps: u32) -> Res {
    use iroh_live::media::EncodedVideo;
    use n0_future::StreamExt as _;
    let units = access_units(&std::fs::read(&file)?);
    eprintln!("access units={}", units.len());
    let endpoint = bind(relay, None).await?;
    let layout = LiveLayout::default();
    let node = Node::new(endpoint.clone(), layout.config());
    let router = node.mount(Router::builder(endpoint)).spawn();
    let broadcast: LocalBroadcast = layout.publish(&node, "hello")?;
    let (tx, rx) = tokio::sync::mpsc::channel::<bytes::Bytes>(8);
    let stream = n0_future::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|b| (b, rx)) });
    broadcast.set_encoded_video(EncodedVideo::AnnexB(stream.boxed()))?;
    println!("{}", layout.ticket(node.id(), "hello")?);
    // Wait for a watcher, then pace the units as the encoder made them.
    tokio::time::sleep(Duration::from_secs(6)).await;
    let start = tokio::time::Instant::now();
    for (n, unit) in units.into_iter().enumerate() {
        tokio::time::sleep_until(start + Duration::from_micros(n as u64 * 1_000_000 / fps as u64)).await;
        if tx.send(unit).await.is_err() {
            break;
        }
    }
    eprintln!("status {:?}", *broadcast.status().borrow());
    eprintln!("stats {:?}", broadcast.stats());
    router.shutdown().await?;
    Ok(())
}
