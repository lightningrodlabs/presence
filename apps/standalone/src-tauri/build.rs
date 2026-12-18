fn main() {
    // Declaring the app's commands generates an `allow-<command>` permission
    // for each and makes every one of them need a capability grant
    // (capabilities/default.json).
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "list_spaces",
            "join_space",
            "open_space",
            "remove_space",
            "network_in_use",
            "save_text_file",
            "asr_models",
            "asr_download_model",
            "asr_remove_model",
            "asr_set_active_model",
            "asr_status",
            "asr_warm_up",
            "asr_unload",
            "asr_transcribe",
            "save_file",
            "can_save_files",
            "screen_capture_available",
            "screen_capture_start",
            "screen_capture_next_frame",
            "screen_capture_set_spec",
            "screen_capture_stop",
        ]),
    ))
    .expect("failed to run tauri-build");
}
