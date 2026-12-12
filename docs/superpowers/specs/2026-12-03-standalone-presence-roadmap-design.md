# Stand-alone Presence: roadmap design

Date: 2026-12-03. This is a roadmap. Each stage gets its own design and plan before any code.

## Intent

Presence runs today only as a Moss Tool. The owner wants one code base that also runs as a stand-alone app, with mobile as the critical target. Two products come from it: a simple peer-to-peer call app, and mobile access to a Moss group's calls.

The deep goal is partial membrane crossing for Moss groups. A person who is not a group member joins one call, one time, and never joins the group's DHT.

## Goals

1. The stand-alone app joins the rooms of a Moss group, the way stand-alone Vines joins a group's Vines instance.
2. The stand-alone app creates a room, or joins one by invitation, with no group.
3. A device with no Holochain joins a call. This includes a call in a Moss group's room (the guest case).
4. Android and iOS are first-class. Desktop comes from the same build.
5. The stand-alone app has every capability of the Tool where the platform allows it.

Secondary: transcription in the stand-alone app. Volunteer transcription for another agent is a separate feature with its own design.

## Non-goals

- A guest does not get stored data: attachments, descendant rooms, or the roster from the DHT.
- Media over iroh QUIC is not built now. After iroh publishes a usable media API, it becomes a third media carrier.
- `peerkit` is not used. It is TypeScript on libp2p with no webview build and a desktop-only scope (`../peerkit/SPECIFICATIONS.md`).

## Anti-goals

- A guest path that installs the happ under a temporary key. The guest then joins the whole DHT, which defeats the deep goal. The owner rejected it.
- A second copy of the room UI for the stand-alone app.

## Facts the design rests on

Checked 2026-12-03 unless marked.

- `runtime-tauri` `main` pins Holochain 0.7.2 on the iroh transport (commit `e241736`, seen on `origin/main` 2026-12-07). The owner states that 0.7.2 has the iOS keystore fix. Not checked here.
- The runtime gives the web page a standard `AppWebsocket` over Tauri IPC and forwards every signal variant. No test in that repo covers direct signals.
- The runtime's network configuration is conductor-wide: one bootstrap server and one relay for every installed app.
- Neither mobile manifest in the runtime's example app declares camera or microphone use.
- On iOS, zomes run on the wasmi interpreter. Resume after background suspension is untested (`../runtime-tauri/docs/ios-test-build-plan.md`).
- Linux WebKitGTK has no WebRTC (`packages/signals-media/docs/webkitgtk-probe/FINDINGS.md`). On Linux the stand-alone app carries media over signals only.
- Vines shows a share code for the running instance, in Moss too. The code holds the happ hash, the network seed and the bootstrap addresses (`../vines/webapp/src/vines-page.ts`, `happShareCode`). The stand-alone app installs the same happ with that seed.
- Presence inside Moss is a web page in an iframe. It has no Rust side and cannot open an iroh connection itself.
- `SignalBus` (`ui/src/store-deps.ts`) is the only wire path of `StreamsStore`. `ui/src/room/room-client.ts` is its one implementation.
- Presence's DNA has no profiles zome. Names and avatars come from the Moss group.
- Transcription enters through the Moss host seam `localModels` (`StreamsStoreDeps.localModels`).

## Approaches for the guest path

1. Gateway member. A stand-alone member forwards a guest's messages to Moss-hosted members. It needs no Moss change. It works only while such a member is in the room.
2. Moss iroh service. Moss opens an iroh endpoint and offers it to Tools as a host service. Every member speaks iroh, and a guest connects to each member directly.
3. Throwaway install. Listed under anti-goals.

The owner chose approach 2 and chose to go to it directly.

## Architecture

### Two carrier layers

Presence already picks a media carrier per peer. This design adds a second layer below it, the message carrier.

| Layer | Carriers | Authority |
|---|---|---|
| Media | If WebRTC is connected, WebRTC. Otherwise voice and filmstrip over messages. | `ui/src/transport/carrier-coverage.ts`, unchanged |
| Message | If both peers have iroh, iroh. Otherwise Holochain direct signals. | new pure function, one per-peer decision |

Owner decisions:

- Direct signals stay as a fallback message carrier.
- A guest uses iroh for signaling. If WebRTC is available, the guest uses it for media.
- Beating WebRTC quality over QUIC is a later goal.

`SignalBus` gets a composite implementation that routes each send by the per-peer decision. `StreamsStore` does not change above the bus. The zome's ping and pong stay on remote signals, because the lobby needs them with no room open.

The stage 1 design must name the predicate that says the iroh path to a peer is down. It must reuse an existing clock (working agreement 2).

On iroh, each message kind can have its own stream. Video then no longer queues ahead of voice, which is the cause recorded in the filmstrip send backpressure work.

### The iroh messaging crate

One Rust crate holds the iroh endpoint and a small API: own address, send bytes to a peer on a named channel, receive, and connection state. Two thin wrappers use it:

- a Moss service offered to Tools through `WeaveClient`, optional and feature-detected like `captureAudioSources`
- a Tauri plugin in the stand-alone app

The endpoint is closed by default. It accepts a peer only after the room vouches for that peer's address.

### Identity

- A member's iroh address arrives in pong data. The conductor stamps the sender of each pong, so the claim needs no extra signature. iroh then authenticates the address on connect.
- A guest's identity is its iroh key. Both key types are Ed25519, so the guest key is wrapped in the agent-key format and the store's per-peer keying stays as it is. Stage 3 must check this.

### Host abstraction

All `weaveClient` use moves behind one host interface with two implementations, Moss and stand-alone. The current uses are: render info, clone cells, assets and pocket, close request, screen selection, audio source capture, local models, accountabilities and the profiles client.

The new host seams enter through `StreamsStoreDeps`. This fires the trigger recorded in `CLAUDE.md` to move `screenSourceSelection` and `captureAudioSources` into that record.

Part A of the Stage 2 plan (this section) landed 2026-12-07 on branch `refactor/host-interface` off `main-0.7`. Whether it has reached a line is checked with `git merge-base --is-ancestor <branch tip> <line>`, not trusted from this line.

### Joining by share code

Presence in Moss shows a share code and QR: the provisioned cell's DNA hash, network seed, bootstrap address, relay address where known, group name. The stand-alone app bundles the released happ and installs it with that seed. If the installed cell's DNA hash differs from the code's, the app removes the install. (Amended 2026-12-07: the DNA hash replaces the happ hash, and the relay address is optional.) Rooms are clone cells, which the app creates through the App API from the room list.

A stand-alone room is the same flow with a fresh random seed.

Declared effects:

- The stand-alone user is a new agent key, not the user's Moss key.
- Pong data carries a 32-bit hash of the sender's name and avatar, as an additive wire field. A peer that does not hold that hash asks the sender, and the sender answers with the profile in one direct signal. No DNA change. (Amended 2026-12-07. The first text put the name and avatar in every pong, which costs up to 4 KB per pong on the stream that voice shares.)
- A group on another bootstrap or relay than the app's configured one cannot be joined in the same session.

## Stages

Stages 1 and 2 do not depend on each other. Stage 3 needs both.

### Stage 1: iroh message carrier

The crate, the Moss service, the composite bus, the per-peer decision and the capability that advertises it. It is testable in Moss on desktop alone.

Open for its design: how Moss's main process hosts the Rust crate, and how the service keeps one Tool's traffic apart from another's.

### Stage 2: stand-alone app on Holochain

The host abstraction first, as a refactor with no behavior change. Then the app on `runtime-tauri`: share codes, room list, profile exchange, phone layout.

Status of these items on 2026-12-08. Part B of the Stage 2 plan landed on branch `feat/standalone-app` off `main-0.7`. It was not merged at this writing. To learn whether it is on a line, run `git merge-base --is-ancestor <branch tip> <line>`. Do not trust this text for it.

- Host abstraction: landed 2026-12-07 (Part A, see "Host abstraction").
- The app on `runtime-tauri`: landed with amendment. A fifth command, `network_in_use`, reports the network the conductor runs on, and a space switch from the page runs Leave before the window rebinds.
- Share codes: landed as "Joining by share code" describes, on the desktop app and in Moss, with amendment: a release build of the app runs on Moss's production bootstrap server and relay, so a code from a production Moss group joins, and a code for another bootstrap server is refused.
- Room list: landed. The stand-alone app shows the same lobby as Moss and creates rooms through the App API, and its home screen lists the spaces.
- Profile exchange: landed with amendment. Asks, answers and accepted profiles are each limited to one per peer per ping interval.
- Phone layout: not landed. It waits on the Part C device probe.
- The two-seat desktop run, the Moss-plus-stand-alone run and the Linux signals call were not run at this writing.

Mobile work (not landed on 2026-12-08, Part C of the plan):

- camera and microphone declarations on Android and iOS
- WebRTC, `AudioWorklet` and the 48 kHz audio context in both mobile webviews, checked on devices
- a call that survives the background: Android foreground service, iOS audio background mode, conductor resume
- audio routing, wake lock, and no screen share where the platform has no capture
- startup time on iOS under the interpreter

Open for its design: whether a phone holds DHT data or runs with a zero arc.

### Stage 3: guests and rooms with no Holochain

A guest is a peer with iroh and no Holochain. A room with no Holochain is a room where every peer is a guest. One design covers both.

- A ticket holds the inviter's iroh address, the room identifier, a secret and an expiry.
- The inviter checks the secret, then introduces the guest: the guest learns the members' addresses, and the members accept the guest until the expiry.
- Members repeat the guest list in pong data, so a member who joins later learns it. The inviter can leave.
- A shim stands in for `RoomClient` and `RoomStore`: the roster comes from introductions, room info from the ticket, and join order from the introduction time.

Open for its design: who can issue a ticket, how a ticket is revoked, and whether a guest can be a plain browser page. iroh compiles to WebAssembly for browsers, and every browser connection goes through a relay server (iroh documentation, "WebAssembly and Browsers", read 2026-12-07). iroh ships no npm package, so the stage 1 crate must build for `wasm32-unknown-unknown` with `wasm-bindgen`. Not tested here.

### Web access with no install (added 2026-12-07)

The owner wants access from a browser tab, the way Zoom and Jitsi give it. A browser cannot run a Holochain conductor. Two routes exist, and each gets its own design.

- The browser guest of stage 3: a page with iroh and no Holochain. It needs stages 1 and 3.
- The Holo Web Conductor (`../holo-web-conductor`) run in the page, with no extension. The page is then a zero-arc Holochain agent that reaches the network through a linker server, and it enters as a third host behind the host interface. Owner's assumptions: the web conductor and the linker get an update to Holochain 0.7.2 with direct signals, and the extension is dropped because web access to a room is one visit. It needs the host abstraction of stage 2 and that update.

Open for the second route's design:

- Clone cells. `createCloneCell` throws in the web conductor (read 2026-12-07), so only the provisioned room can open.
- Synchronous zome host functions in a plain page. The web conductor's Firefox path, a worker with synchronous requests, is the model. Not tested in a page.
- The key is in reach of the page's own code. Accepted for a key that lasts one visit.
- Which rooms it serves. A fresh key per visit joins the network as a new agent each time. For a Moss group that is the throwaway install under anti-goals.
- A linker server per network, and whether the linker reaches a network on the iroh transport.

### Later, each with its own design

- Transcription in the stand-alone app: an implementation of `localModels` per platform.
- Volunteer transcription for another agent.
- Media over iroh QUIC as a third media carrier.

## Calls made by the author, for the owner to check

- The member address binding uses the conductor-stamped pong, with no signature.
- Profiles travel between peers by message, with a hash in pong data. A profiles zome is not added.
- The share code carries the provisioned cell's DNA hash in place of the happ hash, because a Tool in Moss cannot read its own happ bundle. The app compares the hash after install and uninstalls on a mismatch. Accepted by the owner 2026-12-07.
- The relay address in the share code is optional, because no Moss API gives it to a Tool. Accepted by the owner 2026-12-07.
- The guest client is the installed app first. A browser guest comes later.
- The stand-alone app lives in this repository as a new workspace.
- Stages 1 and 2 can run in parallel.
