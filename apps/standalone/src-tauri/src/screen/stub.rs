//! The `screen_capture_*` commands on every target but a Linux desktop
//! (mobile, macOS, Windows): no native capture. The page asks
//! `screen_capture_available` and, on `not-applicable`, uses
//! `getDisplayMedia` where the webview has it.

use super::policy::{Availability, CaptureError, Reason, Spec};

fn unavailable() -> CaptureError {
    CaptureError::new(Reason::Unavailable, None)
}

#[tauri::command]
pub fn screen_capture_available() -> Availability {
    Availability::NotApplicable
}

#[tauri::command]
pub fn screen_capture_start(spec: Spec) -> Result<(), CaptureError> {
    let _ = spec;
    Err(unavailable())
}

#[tauri::command]
pub fn screen_capture_next_frame(id: u32, after_seq: u32) -> Result<tauri::ipc::Response, CaptureError> {
    let _ = (id, after_seq);
    Err(unavailable())
}

#[tauri::command]
pub fn screen_capture_set_spec(id: u32, spec: Spec) -> Result<(), CaptureError> {
    let _ = (id, spec);
    Err(unavailable())
}

#[tauri::command]
pub fn screen_capture_stop(id: u32) -> Result<(), CaptureError> {
    let _ = id;
    Err(unavailable())
}
