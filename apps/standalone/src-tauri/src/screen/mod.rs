//! Native screen capture (spec docs/superpowers/specs/2026-12-17-native-screen-capture-design.md,
//! 5.1 and 5.2). `policy` (the pure decisions) is on every target. On a
//! Linux desktop build the portal, the pipeline and the commands do the
//! work; on every other target `commands` is `stub.rs`, which answers
//! `not-applicable` and refuses the rest.
#[cfg_attr(not(all(target_os = "linux", not(target_os = "android"))), allow(dead_code))]
pub mod policy;

#[cfg(all(target_os = "linux", not(target_os = "android")))]
pub mod commands;
#[cfg(all(target_os = "linux", not(target_os = "android")))]
pub mod frame;
#[cfg(all(target_os = "linux", not(target_os = "android")))]
pub mod pipeline;
#[cfg(all(target_os = "linux", not(target_os = "android")))]
pub mod portal;
#[cfg(all(target_os = "linux", not(target_os = "android")))]
pub mod session;
#[cfg(all(target_os = "linux", not(target_os = "android")))]
pub mod size;

#[cfg(not(all(target_os = "linux", not(target_os = "android"))))]
#[path = "stub.rs"]
pub mod commands;
