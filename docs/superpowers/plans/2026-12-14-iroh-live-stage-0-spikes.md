# iroh-live Stage 0 Spikes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Measure the five unknowns behind the decision to use iroh-live as a Presence carrier, and write each result down.

**Architecture:** Throwaway programs under `spikes/iroh-live/`. Each task runs one spike and records numbers in `spikes/iroh-live/RESULTS.md`. No product code changes. The last task writes the go or no-go summary and updates the spec.

**Tech Stack:** Rust, iroh-live at a pinned git revision (`https://github.com/n0-computer/iroh-live`), Tauri 2, Electron, the repository's nix shells.

**Spec:** `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md`, Section 8 (Stage 0) and Section 12 (Not verified).

## Global Constraints

- Branch: `feat/iroh-live-carrier`, worktree `../presence-iroh-live`, base `main-0.7`.
- Run every command that needs dependencies inside a nix shell: `nix develop .#tauri -c <command>` for Rust and Tauri work, `nix develop -c <command>` for npm work.
- Spike code is throwaway. It has no unit tests. Each task's proof is a measured number or an observed fact, written in `RESULTS.md` with the command that produced it.
- Do not change `ui/`, `packages/`, `dnas/` or `apps/standalone/` on this branch. Task 2 changes a copy of the stand-alone crate, not the crate.
- Pass bars from the spec, S2: under one CPU core, and under 20 ms of added delay. These are spike bars, not product thresholds.
- Target picture from the spec: 1280x720 at 30 fps out. Lower renditions at 360 and 180 lines.
- The stand-alone app links iroh 1.6.0 through the Moss Holochain fork (`apps/standalone/src-tauri/Cargo.lock`). Its release relay is `https://bootstrap-relay.moss.social./` (`apps/standalone/src-tauri/src/network.rs`).
- Every `RESULTS.md` entry states the date, the machine (CPU, GPU, OS, WebKitGTK or Electron version), and the iroh-live revision.
- A result that fails a bar is a valid result. Record it and continue with the other tasks. Do not tune a spike until it passes.
- Commit messages carry no attribution lines.
- Stage files by name. Do not use `git add -A`.

## Review Focus

These conditions can make a spike pass and the product fail. Each one has a step in the task that owns it.

1. A hidden or unfocused page. WebKitGTK and Chromium throttle timers and animation frames in a hidden page, so frame push can stop there. Expected: audio and video push continue. Owner: Task 4, Step 6.
2. A relay path that connects but is slow. A relay-only run can deliver frames with seconds of delay. Expected: the delay is measured, not only the frame count. Owner: Task 2, Step 5.
3. Two iroh endpoints in one process. The carrier's endpoint and kitsune2's endpoint bind separate UDP sockets. Expected: both work at the same time. Owner: Task 2, Step 3.
4. A machine with no hardware codec. The software encoder at 720p can use more than one core. Expected: its CPU cost is measured. Owner: Task 3, Step 4.
5. Many received streams. One stream can pass where eight fail. Expected: the receive test runs eight streams. Owner: Task 4, Step 4.

---

### Task 1: Two iroh-live nodes exchange media (S1, first half)

**Files:**
- Create: `spikes/iroh-live/README.md` (one paragraph: what this directory is, that it is throwaway, how to run each spike)
- Create: `spikes/iroh-live/RESULTS.md`
- Create: `spikes/iroh-live/node/Cargo.toml` (its own workspace root, like `apps/standalone/src-tauri/Cargo.toml`)
- Create: `spikes/iroh-live/node/src/main.rs`
- Modify: root `Cargo.toml`. If the root workspace claims the new crate, add `spikes/iroh-live/node` to `exclude`.

**Interfaces:**
- Produces: binary `ilspike` with subcommands `publish [--camera] [--relay-only <url>]` (prints a ticket) and `watch <ticket> [--frames <n>] [--relay-only <url>]` (prints one line per frame: index, width, height, and the frame's delay in ms, or `-` with no capture time). Later tasks add subcommands to this binary.
- Produces: `RESULTS.md` with one `## S<n>` heading per spike.

- [ ] **Step 1: Pin the revision.** Read the newest commit of `https://github.com/n0-computer/iroh-live` on its default branch. Use that commit hash as `rev` in `Cargo.toml`. Record the hash under `## Revision` in `RESULTS.md`.

- [ ] **Step 2: Write `ilspike publish` and `ilspike watch`.** Start from the two programs in `https://iroh.live/docs/getting-started/library-quickstart`. `publish` uses `MediaSpec::test()` by default and `MediaSpec::camera()` with `--camera`. `watch` reads `--frames` frames (default 100) with a 10 s timeout per frame, then exits 0. Enable the features that the quickstart needs (`publisher`, `player`) and `pipewire` on Linux.

- [ ] **Step 3: Build.**

Run: `nix develop .#tauri -c cargo build --release --manifest-path spikes/iroh-live/node/Cargo.toml`
Expected: exit 0. If the shell lacks a system library, add it to a new `devShells.irohLiveSpike` in `flake.nix` that takes `inputsFrom` the `tauri` shell. Record each added library in `RESULTS.md`.

- [ ] **Step 4: Run the pair.** In one command, start `ilspike publish` in the background, read its ticket, and run `ilspike watch <ticket>`.
Expected: `watch` prints 100 frame lines and exits 0.

- [ ] **Step 5: Record.** Under `## S1 Build and exchange` write: the iroh version that iroh-live resolved (`grep -A1 'name = "iroh"' spikes/iroh-live/node/Cargo.lock`), the build time, the size of the release binary, and the result of Step 4.

- [ ] **Step 6: Commit.**

```bash
git add spikes/iroh-live/README.md spikes/iroh-live/RESULTS.md spikes/iroh-live/node Cargo.toml flake.nix flake.lock
git commit -m "spike(iroh-live): two nodes exchange media at a pinned revision"
```

(If Step 1 to Step 3 did not change `Cargo.toml`, `flake.nix` or `flake.lock`, leave that file out.)

### Task 2: One binary with the Holochain fork, and the Holochain relay (S1, second half)

**Files:**
- Create: `spikes/iroh-live/with-holochain/` (a copy of `apps/standalone/src-tauri/` without `gen/` and `target/`, plus the iroh-live dependency at Task 1's revision)
- Modify: `spikes/iroh-live/node/src/main.rs` (the `--relay-only` option)
- Modify: `spikes/iroh-live/RESULTS.md`

**Interfaces:**
- Consumes: `ilspike publish` and `ilspike watch` from Task 1.
- Produces: `RESULTS.md` sections `## S1 One binary` and `## S1 Relay`.

- [ ] **Step 1: Copy the crate and add the dependency.** In the copy's `Cargo.toml`, add `iroh-live` with the same `rev` and no codec features. Change the package name to `ilspike-with-holochain`.

- [ ] **Step 2: Build the copy.**

Run: `nix develop .#tauri -c cargo build --manifest-path spikes/iroh-live/with-holochain/Cargo.toml`
Expected: exit 0. Record the list of iroh versions in the lock file (`grep -A1 'name = "iroh"' spikes/iroh-live/with-holochain/Cargo.lock`). One version means the two share iroh. Two versions means both link. A build failure is the result: record the first error in full and stop this task's Steps 3 and 4.

- [ ] **Step 3: Start both endpoints in one process.** Edit the copy's `src/lib.rs`. After the conductor setup completes, bind an iroh-live endpoint and node. Publish `MediaSpec::test()` and log the ticket. Run the copy the way `npm run start:standalone` runs the app. From a second terminal run `ilspike watch <ticket>`.
Expected: 100 frames, and the conductor log shows no bind or socket error. Record both.

- [ ] **Step 4: Add `--relay-only <url>`.** Find the option that uses one named relay and disables direct addresses. Look in the iroh-live API docs (`https://iroh.live/api/`) and the iroh `Endpoint` builder. If no such option exists, record that. Then use the nearest one (a named relay with direct paths allowed), and say so in the result.

- [ ] **Step 5: Run the pair through the Holochain relay.**

Run: `ilspike publish --relay-only https://bootstrap-relay.moss.social./` and `ilspike watch <ticket> --relay-only https://bootstrap-relay.moss.social./`
Expected: 100 frames. Record the frame count, the median and the largest frame delay, and whether the path was relayed (from the endpoint's connection type). If the relay refuses the connection, record the error text. That result means the carrier needs its own relay configuration (spec Section 7.3).

- [ ] **Step 6: Commit.**

```bash
git add spikes/iroh-live/with-holochain spikes/iroh-live/node spikes/iroh-live/RESULTS.md
git commit -m "spike(iroh-live): build with the Holochain fork and run through its relay"
```

### Task 3: Codecs, audio push, and audience changes (S3 and Section 12 items)

**Files:**
- Modify: `spikes/iroh-live/node/Cargo.toml` (features `vaapi`, and a `software` build without it)
- Modify: `spikes/iroh-live/node/src/main.rs` (subcommands `push` and `audience`)
- Modify: `spikes/iroh-live/RESULTS.md`

**Interfaces:**
- Consumes: `ilspike` from Task 1.
- Produces: subcommand `push --width 1280 --height 720 --fps 30 --seconds 30` (the program generates raw frames and 48 kHz mono PCM blocks of 20 ms itself and gives them to iroh-live). Task 4 reuses its push code.
- Produces: `RESULTS.md` sections `## S3 Codecs`, `## Audio push` and `## Audience change`.

- [ ] **Step 1: Find the push API.** Read the iroh-live API docs and source. Find how an application supplies its own video frames (`VideoSource::push` on Android) and its own PCM audio. Record the type and function names. If no audio push exists, record that under `## Audio push` with the nearest alternative, for example a custom source trait. Then implement video only.

- [ ] **Step 2: Write `ilspike push`.** Frames are a moving pattern in the raw format the API takes. Each frame carries its capture time. The program logs which encoder iroh-live selected.

- [ ] **Step 3: Measure the hardware encoder.** Build with `vaapi`. Run `push` for 30 s with one `watch` attached.
Record: encoder name, CPU percent of the `push` process (`pidstat -p <pid> 1 30`, mean), frames received, median frame delay.

- [ ] **Step 4: Measure the software encoder.** Build without `vaapi`. Run the same command.
Record the same four values. This is the cost on a machine with no hardware codec.

- [ ] **Step 5: Measure decode.** With `watch` reading the 720p stream, record the CPU percent of the `watch` process in both builds, and which decoder it selected.

- [ ] **Step 6: Change the audience while published.** Write `ilspike audience`. It publishes with an audience that holds one endpoint id. Attach two watchers, one in the audience and one outside. The program adds the second id after 10 s and removes the first after 20 s.
Expected: the outside watcher gets no frames before 10 s and gets frames after. The removed watcher's read ends after 20 s. Record what happened.

- [ ] **Step 7: Write the commands for macOS and Windows.** Under `## S3 Codecs`, write the exact build and run commands for those two systems. The owner runs them. Mark both rows `not run`.

- [ ] **Step 8: Commit.**

```bash
git add spikes/iroh-live/node spikes/iroh-live/RESULTS.md
git commit -m "spike(iroh-live): codec cost, application-pushed media, audience changes"
```

### Task 4: Raw frames across the host boundary (S2)

**Files:**
- Create: `spikes/iroh-live/shell-tauri/` (a Tauri 2 app with no Holochain: `package.json`, `index.html`, `src/main.ts`, `src-tauri/`)
- Create: `spikes/iroh-live/shell-electron/` (`package.json`, `main.js`, `preload.js`, `index.html`, `renderer.js`, `worker.js`)
- Modify: `spikes/iroh-live/RESULTS.md`

**Interfaces:**
- Produces: in both shells, a page with one button per test and a results line that the test prints: `out fps=<n> cpuPage=<%> cpuHost=<%> delayP50=<ms> delayP99=<ms>` and `in streams=<n> fps=<n> ... `.
- Produces: `RESULTS.md` section `## S2 Frame transport` with one table row per (shell, direction, format).

The boundary is measured alone. Neither shell links iroh-live. The host side echoes or generates frames.

- [ ] **Step 1: Tauri, page to host.** The page draws a 1280x720 moving pattern on a canvas at 30 fps and reads each frame as RGBA (`getImageData`). It sends the frame to a Rust command as a raw binary body (`tauri::ipc::Request` with `InvokeBody::Raw`). The command returns the frame's byte count. The page measures the time from send to return as the added delay.

- [ ] **Step 2: Tauri, host to page.** A Rust command starts N generator threads. Each sends 320x180 RGBA frames at 30 fps over a `tauri::ipc::Channel` with a raw payload and a send timestamp. The page paints each stream on its own canvas (`putImageData`) and measures arrival delay and painted fps.

- [ ] **Step 3: Run the Tauri out test.**

Run: `nix develop .#tauri -c npm run tauri dev --prefix spikes/iroh-live/shell-tauri`, press "out", wait 30 s.
Record the results line, plus `pidstat` CPU of the WebKit web process and of the host process. Bar: page plus host under 100% of one core, `delayP99` under 20 ms.

- [ ] **Step 4: Run the Tauri in test with 1, 4 and 8 streams.** Record one row per count. Same bar, at 8 streams.

- [ ] **Step 5: Repeat Steps 1 to 4 with I420.** The page converts RGBA to I420 for the out test (a plain loop). The host sends I420 in the in test, and the page converts to RGBA to paint. Record the rows. This shows which format costs less in total.

- [ ] **Step 6: Hidden page.** Run the out test, then minimize the window for 20 s. Record the fps the host received during those 20 s. Do the same for the in test. If the out fps drops, note the consequence: the product needs a capture path that does not depend on page timers. Examples are `MediaStreamTrackProcessor` and a worker.

- [ ] **Step 7: Electron shell.** The main process starts a `utilityProcess` (`worker.js`). It hands one end of a `MessageChannelMain` to the renderer and the other end to the worker. The renderer sends the same 1280x720 frames as transferred `ArrayBuffer`s. The worker echoes the byte count for the out test and generates N streams for the in test. Use the Electron version that Moss ships (read it from `../moss/package.json`).

- [ ] **Step 8: Run the Electron tests.** Same four runs as Steps 3 and 4, plus the hidden page run of Step 6. Record the rows.

- [ ] **Step 9: Commit.**

```bash
git add spikes/iroh-live/shell-tauri spikes/iroh-live/shell-electron spikes/iroh-live/RESULTS.md
git commit -m "spike(iroh-live): cost of raw frames across the Tauri and Electron boundaries"
```

(Do not add `node_modules`, `target` or `gen` directories. Add a `.gitignore` in each shell for them.)

### Task 5: Moss binding form (S5)

**Files:**
- Modify: `spikes/iroh-live/RESULTS.md`

**Interfaces:**
- Consumes: the Electron rows from Task 4.
- Produces: `RESULTS.md` section `## S5 Moss binding`, which ends with one recommendation: `addon` or `sidecar`.

This task reads the Moss checkout at `../moss`. It changes nothing there.

- [ ] **Step 1: Trace an existing native seam.** Follow `captureAudioSources` from the applet iframe (`iframes/applet-iframe/src/index.ts`) to the main process (`src/main/audioCapture.ts`) and to `@lightningrodlabs/flexaudio`. Record each hop and how the audio data returns to the Tool frame (a `MediaStream`, a port, or IPC messages).

- [ ] **Step 2: Answer three questions, each with the file and line that shows it.**
  - Can Moss hand a `MessagePort` to a Tool iframe, so that frames skip the renderer's parent frame?
  - How does Moss load a native addon in a packaged build on the three desktop systems (the flexaudio packaging)?
  - How does Moss start and stop its existing child processes (Holochain, lair), which a sidecar would copy?

- [ ] **Step 3: Recommend.** Compare the two forms on: hops a frame takes to reach the Tool frame, crash isolation, packaging work, and the Task 4 Electron numbers. Write the recommendation and the one fact that decided it.

- [ ] **Step 4: Commit.**

```bash
git add spikes/iroh-live/RESULTS.md
git commit -m "spike(iroh-live): Moss binding form"
```

### Task 6: Forwarding without decode (S4, for the SFU)

**Files:**
- Modify: `spikes/iroh-live/node/src/main.rs` (subcommand `forward`)
- Modify: `spikes/iroh-live/RESULTS.md`

**Interfaces:**
- Consumes: `ilspike publish`, `ilspike watch`.
- Produces: `RESULTS.md` section `## S4 Forwarding`. Not a gate.

- [ ] **Step 1: Read how a relay link works.** Read the iroh-live docs pages `concepts/relays` and "Nodes, sessions and routes", and the `iroh-live-relay` and `iroh-live-node` sources. Answer one question: can a node built without the `player` and `publisher` features serve another node's broadcast to a third node? Name the API (`Node::attach_relay`, the route table, or the relay crate as a library).

- [ ] **Step 2: Try it.** Write `ilspike forward <ticket>`, with no codec feature compiled in. Node C subscribes to A's broadcast and makes it available to B under A's path. B runs `watch` and has no direct route to A, because A's audience holds only C.
Expected: B receives frames. Record the result, C's CPU percent, and the delay B measures compared with a direct watch.

- [ ] **Step 3: If Step 2 cannot be built from the public API, record why.** Name what is missing. This is the input for the SFU round.

- [ ] **Step 4: Commit.**

```bash
git add spikes/iroh-live/node spikes/iroh-live/RESULTS.md
git commit -m "spike(iroh-live): forwarding a broadcast without decoding"
```

### Task 7: Summary and spec update

**Files:**
- Modify: `spikes/iroh-live/RESULTS.md` (a `## Summary` section at the top)
- Modify: `docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md` (Sections 7.2, 8, 11 and 12)

**Interfaces:**
- Consumes: every section of `RESULTS.md`.

- [ ] **Step 1: Write the summary.** One table: spike, bar, measured value, pass or fail. Then one line: `Gate (S1, S2, S3): pass` or `fail`, with the failing spike named.

- [ ] **Step 2: Update the spec's Section 12.** For each item, replace the text with `Verified <date>: <result>` or `Not true: <result>`, and cite the `RESULTS.md` section. Items that no spike reached stay, with `not checked`.

- [ ] **Step 3: Update the spec's decisions that the spikes settled.** Section 7.2: the raw frame format, and whether the declared WebCodecs optimization is needed now. Section 7.3: which relay configuration. Section 8: mark S1 to S5 with their results. Section 11: remove the items that are now decided.

- [ ] **Step 4: Check the documents.** Every number in the summary appears in a section below it with its command. Every spec change cites a section.

- [ ] **Step 5: Commit.**

```bash
git add spikes/iroh-live/RESULTS.md docs/superpowers/specs/2026-12-10-iroh-live-carrier-design.md
git commit -m "docs(iroh-live): Stage 0 results and the spec's verified items"
```

- [ ] **Step 6: Stop and report to the owner.** The owner makes the decision to continue to Stage 1 or to stop. Not run by this plan, and listed in the report: the macOS and Windows codec rows, and echo cancellation for audio played through the page's `AudioContext`.
