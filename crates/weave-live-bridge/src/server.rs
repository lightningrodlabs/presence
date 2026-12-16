//! The listener. One task per connection, each with its own session.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::net::TcpListener;
use tokio::task::{JoinHandle, JoinSet};

use weave_live::Session;

use crate::connection;

/// The open sessions of one bridge, by endpoint id. A connection adds its
/// session when it opens and removes it when it ends, so `Bridge::stop` can
/// close what is left.
#[derive(Clone, Default)]
pub(crate) struct Sessions(Arc<Mutex<HashMap<String, Session>>>);

impl Sessions {
    pub(crate) fn add(&self, session: &Session) {
        self.0.lock().expect("the sessions lock").insert(session.endpoint_id(), session.clone());
    }

    pub(crate) fn remove(&self, session: &Session) {
        self.0.lock().expect("the sessions lock").remove(&session.endpoint_id());
    }

    fn take_all(&self) -> Vec<Session> {
        self.0.lock().expect("the sessions lock").drain().map(|(_, s)| s).collect()
    }
}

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
    sessions: Sessions,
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
        let sessions = Sessions::default();
        let accept = tokio::spawn({
            let token = token.clone();
            let sessions = sessions.clone();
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
                            connections.spawn(connection::run(stream, token.clone(), config.relay_url.clone(), sessions.clone()));
                        }
                        Some(_) = connections.join_next() => {}
                    }
                }
            }
        });
        Ok(Bridge { port, token, accept, sessions })
    }

    /// The registry, for a test that registers a session without a connection.
    #[cfg(test)]
    fn sessions(&self) -> Sessions {
        self.sessions.clone()
    }

    pub fn url(&self) -> String {
        format!("ws://127.0.0.1:{}", self.port)
    }

    /// 64 hex characters.
    pub fn token(&self) -> String {
        self.token.to_string()
    }

    /// Stops listening, ends every connection and closes every session. It
    /// returns after the last session closed, so a reader of ours sees the end
    /// at once and does not wait for its own timeout.
    pub async fn stop(self) {
        self.accept.abort();
        let _ = self.accept.await;
        for session in self.sessions.take_all() {
            session.close().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use weave_live::{AudioBlock, Error, SessionConfig, VideoConfig};

    async fn open() -> Session {
        Session::open(SessionConfig {
            room_key: "room".into(),
            relay_url: None,
            video: VideoConfig { width: 320, height: 180, fps: 15 },
        })
        .await
        .expect("a session opens")
    }

    #[tokio::test]
    async fn the_registry_holds_a_session_until_it_ends_and_hands_back_the_rest_open() {
        let (ended, left) = (open().await, open().await);
        let sessions = Sessions::default();
        sessions.add(&ended);
        sessions.add(&left);
        sessions.remove(&ended);
        let taken = sessions.take_all();
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].endpoint_id(), left.endpoint_id());
        assert!(sessions.take_all().is_empty());
        ended.close().await;
        left.close().await;
    }

    /// Pins that `Bridge::stop` closes the sessions itself: with the close loop
    /// removed from `stop`, this fails.
    #[tokio::test]
    async fn stop_closes_a_registered_session_before_it_returns() {
        let bridge = Bridge::start(BridgeConfig::default()).await.unwrap();
        let session = open().await;
        bridge.sessions().add(&session);
        let block = || AudioBlock { samples: vec![0.0; 960], capture_micros: 0 };
        assert!(session.push_audio(block()).is_ok());
        bridge.stop().await;
        assert!(matches!(session.push_audio(block()), Err(Error::Closed)));
    }
}
