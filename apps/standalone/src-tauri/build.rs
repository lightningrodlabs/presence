fn main() {
    // `logging::build_line` reads it with `option_env!`.
    println!("cargo:rerun-if-env-changed=PRESENCE_BUILD_NUMBER");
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
            "open_log_folder",
            "background_throttling_mode",
            "arm_background_throttling_off",
            "restart_app",
        ]),
    ))
    .expect("failed to run tauri-build");
}
