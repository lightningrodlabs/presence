//! The listener. One task per connection, each with its own session.
use std::sync::Arc;

use tokio::net::TcpListener;
use tokio::task::{JoinHandle, JoinSet};

use crate::connection;

/// The connections one bridge holds at a time. One more is closed at once.
/// It bounds what programs on this machine can make the bridge hold before a
/// hello. Not a liveness threshold.
pub const MAX_CONNECTIONS: usize = 16;
/// The pause after a failed accept, so that a lasting error (no file
/// descriptor left) does not spin. Not a liveness threshold.
const ACCEPT_ERROR_PAUSE: std::time::Duration = std::time::Duration::from_millis(100);

/// What the host gives the bridge.
#[derive(Debug, Clone, Default)]
pub struct BridgeConfig {
    /// The one relay that every session uses: the host's. The page names none.
    pub relay_url: Option<String>,
}

pub struct Bridge {
    port: u16,
    token: Arc<str>,
    accept: JoinHandle<()>,
}

impl Bridge {
    /// Binds 127.0.0.1 on a free port and makes a random token. Only a page
    /// that holds the token can use the bridge.
    pub async fn start(config: BridgeConfig) -> std::io::Result<Bridge> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let mut secret = [0u8; 32];
        getrandom::getrandom(&mut secret).map_err(std::io::Error::other)?;
        let token: Arc<str> = secret.iter().map(|b| format!("{b:02x}")).collect::<String>().into();
        let accept = tokio::spawn({
            let token = token.clone();
            async move {
                // Dropping the set, when this task is aborted, aborts every connection.
                let mut connections = JoinSet::new();
                loop {
                    tokio::select! {
                        accepted = listener.accept() => {
                            let Ok((stream, _)) = accepted else {
                                tokio::time::sleep(ACCEPT_ERROR_PAUSE).await;
                                continue;
                            };
                            if connections.len() >= MAX_CONNECTIONS {
                                // Dropping the stream closes it.
                                continue;
                            }
                            connections.spawn(connection::run(stream, token.clone(), config.relay_url.clone()));
                        }
                        Some(_) = connections.join_next() => {}
                    }
                }
            }
        });
        Ok(Bridge { port, token, accept })
    }

    pub fn url(&self) -> String {
        format!("ws://127.0.0.1:{}", self.port)
    }

    /// 64 hex characters.
    pub fn token(&self) -> String {
        self.token.to_string()
    }

    /// Stops listening and ends every connection and its session.
    pub async fn stop(self) {
        self.accept.abort();
        let _ = self.accept.await;
    }
}
