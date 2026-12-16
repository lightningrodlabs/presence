//! Starts a bridge with no relay, prints `{"url":…,"token":…}` on one line and
//! runs until stdin closes. The page-side end-to-end test starts it.
use tokio::io::AsyncReadExt;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let bridge = weave_live_bridge::Bridge::start(Default::default()).await?;
    println!("{}", serde_json::json!({ "url": bridge.url(), "token": bridge.token() }));
    let mut sink = Vec::new();
    let _ = tokio::io::stdin().read_to_end(&mut sink).await;
    bridge.stop().await;
    Ok(())
}
