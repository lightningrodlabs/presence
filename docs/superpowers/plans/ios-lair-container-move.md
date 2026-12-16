# iOS: the conductor fails to start after the app's data container moves

## Status

- Landed (option 2): `zippy/runtime-tauri` commit `5ddbcdb` on branch `fix/ios-lair-store-path`, stacked on `fix/ios-no-socket-path-check`. `repair_lair_store_path` (`crates/runtime/src/lair_store_path.rs`) runs before phase (a) and repoints `storeFile` through `LairServerConfigInner`. It writes the corrected config back to disk, because `spawn_lair_keystore_in_proc` takes a path and reads the file itself. It leaves `connectionUrl` alone. Its test moves a keystore directory and reads a seed back. That test fails without the repair, and a separate test keeps the `NotFound` failure as a negative control.
- Landed in Presence: the pin moved to `5ddbcdb`, and `lair_config.rs`, its `mod` line and its call in `lib.rs` are deleted in the same commit.
- Not done: option 1 in the Holochain fork, and an error page in place of the black window when conductor setup fails.
- Not verified: the iOS simulator run in "Done when" below.

## Symptom

After a reinstall or an update, the stand-alone Presence app on iOS shows a black screen. No webview is created, so Safari's Develop menu does not list the app. The app's log file (`Library/Application Support/org.lightningrodlabs.presence/logs/Presence.log` in the data container) shows:

```
[tauri_plugin_holochain] Holochain conductor setup failed: Runtime(Lair({"error":"NotFound"}))
```

The stand-alone app builds its only window in `tauri_plugin_holochain::on_ready` (`apps/standalone/src-tauri/src/lib.rs`), so a failed conductor setup leaves an empty UIWindow.

## Cause

iOS does not keep an app's data container at a fixed path. The simulator gives it a new UUID on every `simctl install` (observed 2026-12-16: `9BD123BC…`, then `D6482040…`, then `2F1E6461…`). Apple documents that a device can do the same across updates.

Holochain writes `<data_root>/lair-keystore-config.yaml` once, with absolute paths in it. On every later start it reads the file back verbatim. In the Moss Holochain fork at tag `holochain-0.7.2-mdns.17`, `crates/holochain_keystore/src/lair_keystore.rs` does this: `spawn_lair_keystore_in_proc`, then `get_config`, then `read_config`, and it calls `write_config` only when the read fails. After a move, `storeFile` names a directory that no longer exists, and the in-process keystore fails with `NotFound`. The caller is `crates/runtime/src/runtime.rs` (phase (a)) in `zippy/runtime-tauri` at rev `bf4d7bb`.

The config cannot simply be deleted and recreated. It holds the salts that unlock the sqlcipher store, so a new config would lose the agent keys.

## Former workaround (in Presence, commit `23df7e1` on branch `fix/phone-layout-ios`, deleted with the pin move)

`apps/standalone/src-tauri/src/lair_config.rs` runs in `run()` before the plugin starts. It rewrites only the `storeFile:` line to `<holochain_dir>/store_file`, the path a fresh config uses (`LairServerConfigInner::new`), and logs the old path. Unit tests: `cargo test --lib lair_config`. It was checked in the simulator on 2026-12-16: the config was repointed, the conductor started, and the webview came up.

Limits of the workaround:
- It edits YAML by line prefix, not with a parser.
- It knows lair's file layout from outside lair.
- It fixes only this app. Every other app built on runtime-tauri for iOS has the same bug.

## Better fix (the task)

Fix it where the path is trusted, so no app needs the workaround. In order of preference:

1. **Holochain fork (`lightningrodlabs/holochain`, `holochain_keystore::lair_keystore`).** After `read_config`, override `store_file` with `config_path.parent().join("store_file")` before `InProcKeystore::new`, since `lair_root` is always the config's own directory there. This is a typed field change, so no YAML handling is needed. Persist the corrected config, or keep the override in memory only; say which and why. Also decide whether `connection_url` needs the same treatment. It is unused by the in-process keystore, which binds no socket.
2. **runtime-tauri fork (`zippy/runtime-tauri`, `crates/runtime/src/runtime.rs`).** If (1) cannot land soon, repair the config before calling `spawn_lair_keystore_in_proc`, using lair's own config type (`LairServerConfigInner::from_bytes`, then set `store_file`, then `to_string`) rather than editing text.

Also worth doing in runtime-tauri: when conductor setup fails, the app should show something, not a black screen. That could be a minimal error page, or building the window before `on_ready`.

## Done when

- A test that writes a config whose `storeFile` points elsewhere, then spawns the keystore from the moved directory, passes, and the keys created before the move are still readable. It must fail without the fix.
- The fix is on the fork branch Presence pins, and the pin in `apps/standalone/src-tauri/Cargo.toml` (`tauri-plugin-holochain` rev, `holochain` tag) is moved to it.
- `apps/standalone/src-tauri/src/lair_config.rs`, its `mod` line and its call in `lib.rs` are deleted, in the same Presence commit as the pin move.
- In the iOS simulator, `npm run start:ios-sim` after a rebuild, where `simctl install` moves the container, starts with no `Lair NotFound`, and the agent key is the same as before the reinstall.
