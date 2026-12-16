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
            "save_file",
            "can_save_files",
        ]),
    ))
    .expect("failed to run tauri-build");
}
