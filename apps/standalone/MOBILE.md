# Presence stand-alone app on Android and iOS

Status on 2026-12-15: an Android debug build ran in an emulator and on a phone. A signed iOS build is on TestFlight and was not started on a phone at this writing.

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

The workflow `.github/workflows/standalone-build-android.yaml` runs the same build. The release workflow `.github/workflows/standalone-release.yaml` calls it, attaches the APK to the same release as the desktop installers, and sends the iOS build to TestFlight in the same run. Runs of the workflow it replaced, `standalone-mobile-build`, built the APK and the iOS build on 2026-12-15 and 2026-12-16.

### The runtime revision

`src-tauri/Cargo.toml` pins `tauri-plugin-holochain` at `5ddbcdb` on branch `fix/ios-lair-store-path` of `zippy/runtime-tauri`. That branch has four commits on top of `moss-0.16`:

- `dcc0eea` removes the plugin's `JNI_OnLoad`. The plugin and tao 0.37 both initialized `ndk_context`, and tao asserts that it was empty, so every APK aborted at launch.
- `e238fc0` moves to the Moss Holochain fork tag `holochain-0.7.2-mdns.17`, with lair 0.9.0.
- `bf4d7bb` removes the check that the data root's `socket` path fits the Unix socket limit. The fork's keystore binds no socket, and on an iPhone that path is about 130 bytes against a limit of 103, so `app_paths` failed and every iOS launch aborted (TestFlight build 12, 2026-12-15).
- `5ddbcdb` repoints the lair config's `storeFile` into the data root before lair starts. iOS moves an app's data container (the simulator on every install, a device on some updates), the saved config named the old path, and lair failed with `NotFound`, so the conductor never started and the window stayed black.

### Install

The APK is for arm64 phones, Android 7 and later. Open the file on the phone, or run `adb install -r <apk>`. A debug APK is signed with the debug key of the machine that built it. If Android refuses an update, uninstall the earlier build first. That deletes its spaces.

A debug build lets anyone with adb access to the unlocked phone copy the app's data, its agent keys included.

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

On 2026-12-15 the room owner reported a three-way call between Moss, a desktop stand-alone build and an Android phone.

Not observed: a scan, and the app in the background.

## Files on a phone

A file received in the Hearth cannot be saved on Android or iOS. `can_save_files` answers false there, so the page has no `saveFile` and the Hearth disables Accept with the reason. Tauri does not pass a raw IPC body on Android, the dialog plugin has no save dialog on mobile, and the app's download directory is private to the app.

The log export (`save_text_file`) writes into that private directory on Android, so a user cannot open the file there.

## iOS

The Xcode project is committed in `src-tauri/gen/apple`. The `ios-simulator` job of the mobile workflow generated it on 2026-12-15. To generate it again, run `tauri ios init` on a Mac.

### Run in the simulator

On a Mac with Xcode, `npm run start:ios-sim` builds the app for the iOS Simulator and runs it there, with the app's output in the terminal (`scripts/ios-sim.mjs`). It adds the Rust target, installs the npm packages and fetches the released happ when they are missing. It builds again only when the source changed since its last build. `npm run start:ios-sim -- --rebuild` forces a build. `IOS_SIM_DEVICE="iPhone 17 Pro"` picks a simulator by name.

It is a release build, so the app joins Moss's production network. The simulator has no camera, and the microphone is the Mac's. The simulator's data folder path is longer than an iPhone's, so a launch there also covers the path-length crash of TestFlight build 12.

### Edits to the generated project

- `project.yml` and both target configurations of `project.pbxproj` set `OTHER_LDFLAGS` to `-lresolv`. `netdev` calls `res_9_ninit`, which is in `libresolv`, and Tauri's configuration can add frameworks only.
- `assets/.gitkeep` keeps the empty `assets` folder that the project names.

### The lockfile pin

`src-tauri/Cargo.toml` pins `human-panic` at `=2.0.4` as an iOS dependency, and so `Cargo.lock` holds 2.0.4 for every target. Later versions depend on `sysinfo` 0.38.4, which calls `proc_pidinfo`. `libc` 0.2.190 and later have that call on macOS only, so the iOS build failed. Holochain uses `human-panic` only in its own binary.

### What was observed

On 2026-12-15 the `ios-simulator` job built the app for the simulator on the self-hosted Mac. Nobody started that app. On the same day the `ios-testflight` job built the app for phones, signed it, and uploaded it to TestFlight as version 0.17.5, build 12. The app was not started on a phone at this writing.

### Signing

An iPhone installs only a signed app. You need a paid Apple Developer account. A team is the account that owns the app, and each team has a ten-character team id.

Do these steps one time, in a browser:

1. Open developer.apple.com, then Account, then Membership details. Copy the team id.
2. Open Certificates, Identifiers and Profiles, then Identifiers. Register an App ID with the bundle id `org.lightningrodlabs.presence`.
3. Open appstoreconnect.apple.com, then Apps. Create an app with that bundle id.
4. Open Users and Access, then Integrations, then App Store Connect API. Create a team key with the Admin role. See the note below the secrets.
5. Download the `AuthKey_<key id>.p8` file. Apple lets you download it one time.
6. Copy the key id and the issuer id from that page.

CI reads four secrets of the `lightningrodlabs` organization, the ones the Moss notarization uses. On 2026-12-15 all four were visible to this repository.

- `APPLE_TEAM_ID`: the team id.
- `APPLE_API_ISSUER`: the issuer id.
- `APPLE_API_KEY_ID`: the key id.
- `APPLE_API_KEY_P8`: the `.p8` file, as text or as base64.

A secret of the same name in this repository overrides the organization's. This repository has its own key, because Xcode signs a TestFlight build with a certificate that Apple holds, and Apple allows that only for a key with the Admin role. The key must belong to the team that owns the app record.

Then run the `standalone-release` workflow by hand, with `ios` checked. Its `ios-testflight` job (`standalone-build-ios.yaml`) builds the app, signs it with the key, and uploads it to TestFlight. GitHub shows the run button only for a workflow on the default branch. Enter the bundle id with no team id in front of it when you register the App ID.

To build on a Mac instead, run these commands in the repository. The Mac needs Xcode, Rust with the `aarch64-apple-ios` target, and Node 22.

```
npm ci
npm run fetch:happ
export APPLE_DEVELOPMENT_TEAM=<team id>
export APPLE_API_ISSUER=<issuer id>
export APPLE_API_KEY=<key id>
export APPLE_API_KEY_PATH=$HOME/private_keys/AuthKey_<key id>.p8
npm run tauri -w apps/standalone -- ios build --export-method app-store-connect --build-number 1
xcrun altool --upload-app --type ios --file apps/standalone/src-tauri/gen/apple/build/arm64/Presence.ipa --apiKey $APPLE_API_KEY --apiIssuer $APPLE_API_ISSUER
```

Use a higher build number for each upload of one version. The CI run produced the `.ipa` at that path.

For one phone on a cable, no upload is needed. Run `npm run tauri -w apps/standalone -- ios dev` with `APPLE_DEVELOPMENT_TEAM` set, and trust the developer on the phone under Settings, General, VPN and Device Management. That build runs on the dev network, so it does not meet Moss peers.

After the upload, open the app in App Store Connect, then TestFlight. Apple processes a build for some minutes. The build number is the release workflow's run number plus 100, and the release notes name it. Answer the export compliance question for the build. Add yourself to an internal testing group, and install the TestFlight app on the phone.

Already in place: the fork tag `holochain-0.7.2-mdns.17` runs lair in process and binds no unix socket, which the iOS container path needs. `Info.plist` has the camera and microphone texts, `Info.ios.plist` has the local network text (iOS asks for local network access before the conductor connects to peers on the same network), and `tauri.conf.json` links `SystemConfiguration` and sets iOS 15.0 as the minimum.
