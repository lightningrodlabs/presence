# Presence stand-alone app on Android and iOS

Status on 2026-12-15: an Android debug build runs in an emulator. No iOS build exists.

## Android

### Build

Build the happ or fetch the released one first. The app bundles `workdir/presence.happ`.

```
nix develop .#tauriAndroid
npm ci
npm run fetch:happ
npm run tauri -w apps/standalone -- android build --debug --target aarch64 --apk
```

The APK is at `apps/standalone/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`. For an x86_64 emulator, use `--target x86_64`.

The workflow `.github/workflows/standalone-mobile-build.yaml` runs the same build. A run by hand creates a prerelease `standalone-mobile-v<version>-test.<run number>` with the APK. No run of that workflow was observed at this writing.

### The runtime revision

`src-tauri/Cargo.toml` pins `tauri-plugin-holochain` at `e238fc0` on branch `fix/android-context-double-init` of `zippy/runtime-tauri`. That branch has two commits on top of `moss-0.16`:

- `dcc0eea` removes the plugin's `JNI_OnLoad`. The plugin and tao 0.37 both initialized `ndk_context`, and tao asserts that it was empty, so every APK aborted at launch.
- `e238fc0` moves to the Moss Holochain fork tag `holochain-0.7.2-mdns.17`, with lair 0.9.0.

### Install

The APK is for arm64 phones, Android 7 and later. Open the file on the phone, or run `adb install -r <apk>`. A debug APK is signed with the debug key of the machine that built it. If Android refuses an update, uninstall the earlier build first. That deletes its spaces.

### Debug

Rust panics go to logcat under the tag `presence`: `adb logcat -s presence`. The webview of a debug build shows in `chrome://inspect`.

### The generated project

`src-tauri/gen/android` is committed. These edits differ from what `tauri android init` generates:

- Android Gradle plugin 8.7.3 and Gradle 8.9. Version 9 needs build-tools 36, and the SDK in the nix store has 34.0.0 and is read-only. The scanner plugin's camera library needs 8.6 or later.
- `compileSdk` and `targetSdk` 36, NDK 28.2.13676358.
- `AndroidManifest.xml` declares `CAMERA`, `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS`.
- `MainActivity.kt` pads the page by the system bars, the display cutout and the keyboard.

### What was observed

These were observed in an Android 14 x86_64 emulator on the earlier fork tag (0.7.1), with the launch fix. On the 0.7.2 tag only the first item was observed.

- The conductor starts and the home screen shows.
- A name persists across a cold start.
- The "Scan code" button shows.
- A new space opens its lobby.
- The microphone and camera prompts appear, and the own tile shows the camera.

Not observed: a scan, a second peer, media between peers, the app in the background, and any real phone.

## iOS: what is missing

1. The Xcode project. `tauri ios init` runs only on macOS. The `ios-simulator` job of the mobile workflow generates `gen/apple` and uploads it. Its first run, on 2026-12-15, generated the project and uploaded it. The Rust build failed in `sysinfo` 0.38.4, which calls `proc_pidinfo`, and `libc` 0.2.190 and later have that call on macOS only.
   `Cargo.lock` now holds `human-panic` at 2.0.4, the last version that does not depend on `sysinfo`. Holochain uses `human-panic` only in its own binary. A simulator build with this pin was not run yet.
2. Signing. An install on a phone needs an Apple team, an app record for `org.lightningrodlabs.presence`, and a provisioning profile or TestFlight.

Already in place: the fork tag `holochain-0.7.2-mdns.17` runs lair in process and binds no unix socket, which the iOS container path needs. `Info.plist` has the camera and microphone texts, `Info.ios.plist` has the local network text, and `tauri.conf.json` links `SystemConfiguration` and sets iOS 15.0 as the minimum.
