# Presence stand-alone app on Android and iOS

Status on 2026-12-15: an Android debug build runs in an emulator with a local fix to the runtime (see "The launch fix"). No iOS build exists.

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

### The launch fix

An APK built from the pinned runtime revision (`051d777` in `src-tauri/Cargo.toml`) aborts at launch. The plugin's `JNI_OnLoad` initializes `ndk_context`, then tao 0.37 initializes it again in `onCreate` and asserts that it was empty. The fix removes the plugin's `JNI_OnLoad`. It is commit `dcc0eea` on branch `fix/android-context-double-init` of the `zippy/runtime-tauri` checkout, and it is not pushed at this writing. After the push, set `rev` in `src-tauri/Cargo.toml` to that commit and update `Cargo.lock`.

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

These were observed in an Android 14 x86_64 emulator, with the launch fix:

- The conductor starts and the home screen shows.
- A name persists across a cold start.
- The "Scan code" button shows.
- A new space opens its lobby.
- The microphone and camera prompts appear, and the own tile shows the camera.

Not observed: a scan, a second peer, media between peers, the app in the background, and any real phone.

## iOS: what is missing

1. The keystore. The Moss Holochain fork tag `holochain-0.7.1-mdns.16` runs lair as a server on a unix socket. The iOS container path is longer than a socket path allows, so the app panics at launch. Commit `62e90831c` on `holochain/holochain` branch `fix/lair-inproc-no-unix-socket` fixes it in one file, `crates/holochain_keystore/src/lair_keystore.rs`. That file is identical at the Moss tag. The fix needs a new Moss fork tag and a runtime fork commit that names it.
2. The Xcode project. `tauri ios init` runs only on macOS. The `ios-simulator` job of the mobile workflow generates `gen/apple` and uploads it. That job was never run.
3. Signing. An install on a phone needs an Apple team, an app record for `org.lightningrodlabs.presence`, and a provisioning profile or TestFlight.

Already in place: `Info.plist` has the camera and microphone texts, `Info.ios.plist` has the local network text, and `tauri.conf.json` links `SystemConfiguration` and sets iOS 15.0 as the minimum.
