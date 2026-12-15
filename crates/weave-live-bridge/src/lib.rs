//! A localhost WebSocket in front of `weave-live`. A page pushes raw media to
//! it and plays what it returns. JSON text messages carry control, and binary
//! messages carry media. The crate knows nothing about Tauri or Electron.
pub mod control;
pub mod wire;
