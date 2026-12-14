//! Throwaway spike binary. See ../README.md.
use std::time::Duration;

use clap::{Parser, Subcommand};
use iroh::protocol::Router;
use iroh_live::{
    BroadcastTicket, EndpointConfig, Node, NodeConfig,
    layout::LiveLayout,
    media::{LocalBroadcast, MediaSpec, PlayerConfig, SubscriptionExt},
};

type Res<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[derive(Parser)]
struct Cli {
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
    /// Read frames of a ticket and print one line per frame.
    Watch {
        ticket: String,
        #[arg(long, default_value_t = 100)]
        frames: u32,
    },
}

#[tokio::main]
async fn main() -> Res {
    match Cli::parse().cmd {
        Cmd::Publish { camera } => publish(camera).await,
        Cmd::Watch { ticket, frames } => watch(ticket, frames).await,
    }
}

async fn publish(camera: bool) -> Res {
    let endpoint = EndpointConfig::from_env()?.bind().await?;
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

async fn watch(ticket: String, count: u32) -> Res {
    let ticket: BroadcastTicket = ticket.parse()?;
    let endpoint = EndpointConfig::from_env()?.bind().await?;
    let node = Node::new(endpoint.clone(), NodeConfig::default());
    let subscription = node.subscribe_ticket(&ticket).await?;
    let player = subscription.remote_broadcast().play(PlayerConfig::default())?;
    let mut frames = player.video_frames();
    for i in 1..=count {
        let frame = tokio::time::timeout(Duration::from_secs(10), frames.next())
            .await?
            .ok_or("the video ended")?;
        println!("frame {i} {} -", frame.size());
    }
    node.shutdown().await;
    endpoint.close().await;
    Ok(())
}
