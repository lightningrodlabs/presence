# Handoff: iOS stand-alone app aborts when a zome host function returns an error

Status: HISTORICAL. This is the diagnosis written before the fix, about the first three reports. The fix, the fourth report, the review and the answers to "Not checked" are in the CLAUDE.md bullet "iOS abort on a host function error".

Date: 2026-12-19. Branch to start from: `main-0.7`. This is a diagnosis, not a fix. Nothing is changed in the repository.

## Symptom

TestFlight build 0.17.6 (0.17.6.114) crashes on an iPhone14,2 with iOS 27.2.1. One tester sent three reports. The tester's comments, quoted without change:

```text
Report 1: It crashed when I tried to go into the growth room
Report 3: Crashed three times in a row
```
 The app was up for about 27 s, 2.2 s and 2.1 s. So after the first crash, the app crashes at each start.

The three reports are TestFlight feedback archives. Each holds `crashlog.crash` and `feedback.json`.

## Stack (the same in all three reports)

The crashing thread is 56, 50 and 48 in the three reports. Its frames, from the top:

1. `abort`
2. `panic_cannot_unwind`
3. `wasmi_wasm_trap_new`
4. `wasmer::backend::wasmi::error::Trap::into_wasm_trap`
5. a wasmi host function frame
6. wasmi execute
7. `holochain_wasmer_host::guest::call`
8. `RealRibosome::call_zome_fn`

## Cause

On iOS the conductor runs zomes on wasmer's wasmi backend (an interpreter), because iOS allows no JIT. A host function error during a zome call becomes a wasm trap through `Trap::into_wasm_trap`.

`wasmer-7.1.0/src/backend/wasmi/error.rs`, around line 68: `into_wasm_trap` builds the trap message with `format!("🐛{err_ptr:p}")`. The message has no trailing NUL byte. It then calls `wasm_byte_vec_new` and `wasm_trap_new`.

`wasmi_c_api_impl-1.1.0/src/trap.rs:51`:

```rust
let message = message.as_slice();
if message[message.len() - 1] != 0 {
    panic!("wasm_trap_new: expected `message` to be a null-terminated C-string");
}
```

`wasm_trap_new` is an `extern "C"` function. A panic in it cannot unwind, so Rust calls `panic_cannot_unwind`, which aborts the process. The result: any host function error in any zome call kills the iOS app. The underlying host function error is never shown.

Versions in `apps/standalone/src-tauri/Cargo.lock`: wasmer 7.1.0, wasmi 1.1.0, wasmi_c_api_impl 1.1.0, holochain_wasmer_host 0.0.104. Wasmer 7.6.0, the newest on crates.io at 2026-12-18, has no wasmi backend (only js, sys and v8). So a version bump is not a fix.

## Where the work goes

The work is in two repositories:

1. The fix is in a fork of `wasmerio/wasmer`. Branch from the `v7.1.0` tag and change `lib/api/src/backend/wasmi/error.rs`. The regression test goes in the same fork. Use a checkout beside this one, for example `~/code/metacurrency/holochain/wasmer`.
2. The integration is in this repository, `presence`, on a new branch off `main-0.7`. Add a `[patch.crates-io]` entry for `wasmer` to `apps/standalone/src-tauri/Cargo.toml`, with the fork's git branch as its source, and commit the `Cargo.lock` change.

`apps/standalone/src-tauri` is the root of its own Cargo workspace. Cargo applies `[patch]` only in the root workspace and ignores it in dependencies. So a patch in the Holochain fork (`lightningrodlabs/holochain`) or in `zippy/runtime-tauri` does not reach this build. Neither of those repositories needs a change for this fix. On 2026-12-19, `Cargo.lock` showed wasmer 7.1.0, `wasmi_c_api_impl` 1.1.0 and `holochain_wasmer_host` 0.0.104 from crates.io, and `Cargo.toml` had no `[patch]` section.

This patch fixes only this app. For other Holochain apps on iOS, wasmer must release the fix, or each app must add the same patch.

## Fix to make

1. Patch wasmer 7.1.0 so that `into_wasm_trap` appends `\0` to the message before `wasm_byte_vec_new`. Use a fork and a `[patch.crates-io]` entry in `apps/standalone/src-tauri/Cargo.toml`. That crate is its own Cargo workspace.
2. Before you patch, find the code that reads the message back. The `🐛{ptr}` format suggests that wasmer parses the pointer out of the message to recover the original error. Make sure that the parser accepts a trailing NUL, or strip the NUL there. If you do not, the abort becomes a wrong error or a memory fault.
3. Add a test in the fork: a host function that returns an error on the wasmi backend must give a trap, not an abort. Write it before the fix, and make sure that it fails without the fix.
4. Report the defect upstream to wasmer.

## Second question: which host function failed

The fix stops the abort. It does not explain the error. A crash at each start suggests a zome call that runs at every launch, maybe after the user opened one room ("growth room"). After the fix, the error reaches the logs. Find it with an iOS simulator build or a TestFlight build, and look at the conductor log.

## Not checked

- Whether Android uses the same wasmi backend. If it does, Android has the same abort.
- Whether the iOS simulator build uses wasmi. If it does, the simulator can reproduce the crash without a device.
- Which host function returned the error.

## Repository rules for this work

- Read `CLAUDE.md` first. Run commands with `nix develop -c`. The `tauri` shell builds the app (`nix develop .#tauri`).
- One intent per branch. No Claude co-author lines in commits.
- iOS build and signing steps are in `apps/standalone/MOBILE.md`. The CI workflow is `.github/workflows/standalone-release.yaml` (it calls `standalone-build-ios.yaml`).
- The stand-alone app runs on the Moss Holochain fork (tag `holochain-0.7.2-mdns.17`) and the runtime from `zippy/runtime-tauri`. See the "Stand-alone app, mobile" bullet in `CLAUDE.md`.
