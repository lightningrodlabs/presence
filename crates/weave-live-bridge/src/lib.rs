//! A localhost WebSocket in front of `weave-live`. A page pushes raw media to
//! it and plays what it returns. JSON text messages carry control, and binary
//! messages carry media. The crate knows nothing about Tauri or Electron.
mod connection;
pub mod control;
mod server;
pub mod wire;

pub use connection::{HELLO_TIMEOUT, MEDIA_QUEUE};
pub use server::MAX_CONNECTIONS;
pub use server::{Bridge, BridgeConfig};
