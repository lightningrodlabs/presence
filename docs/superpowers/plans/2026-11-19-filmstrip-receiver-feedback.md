# Filmstrip Receiver Feedback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each receiver of our filmstrip clips reports what arrived. With rising delay, the sender's Auto policy steps down. It steps up only on reports that show headroom.

**Architecture:** A pure receiver-side helper (`filmstrip-feedback-policy.ts`) turns clip arrivals into one report per second. The controller sends it on a separate module id (`video-filmstrip-rx`) to the clip's sender. The sender combines its targets' reports into a `fresh`/`stale`/`none` feedback input to `decideFilmstripRate`.

**Tech Stack:** TypeScript, vitest.

**Spec:** `docs/superpowers/specs/2026-11-19-filmstrip-send-backpressure-design.md`, decision D6.

## Global Constraints

- Gate: `nix develop -c npm run verify` exits 0 after each task. If nix fails in the sandbox, run it unsandboxed.
- The report rides module id `video-filmstrip-rx`, never `video-filmstrip`. Its payload is `{ v: 1, rxBps: number, delayRiseMs: number, windowMs: number }` as JSON.
- Constants: `FILMSTRIP_FEEDBACK_WINDOW_MS = 1000`, `FILMSTRIP_DELAY_BASELINE_MS = 60_000`, `FILMSTRIP_FEEDBACK_STALE_MS = 3000`, `FILMSTRIP_DELAY_RISE_CONGESTED_MS = 400`, `FILMSTRIP_DELAY_RISE_CLEAN_MS = 150`, `FILMSTRIP_FEEDBACK_RX_RATIO_MIN = 0.85`. All declared NOT liveness.
- With feedback `none`, no step up goes above `FILMSTRIP_START` (6 fps, 192 px).
- `filmstrip-feedback-policy.ts` reads no ambient time and goes into `no-ambient-clock.test.ts`.
- No Claude attribution in commits.

## Review Focus

1. A receiver that gets no clips sends no reports. The sender must read that as `stale`, not as clean, once it had reports.
2. A target set that changes (a peer joins) gives `none` until the new peer reports. The policy must not step up past the start meanwhile, and must not step down for it either.
3. A report from a peer we are not sending to is ignored.
4. An older peer sending us `video-filmstrip` clips is unaffected: we still send it reports, and it ignores them.
5. The window boundary: a burst of clips after a gap closes the window once and reports the gap's rate, not one report per clip.

---

### Task 1: Receiver-side report helper

**Files:** Create `ui/src/room/modules/filmstrip-feedback-policy.ts`. Test `ui/src/room/modules/__tests__/filmstrip-feedback-policy.test.ts`. Pin in `ui/src/__tests__/no-ambient-clock.test.ts`.

**Interfaces (produces):**
```ts
export type RxReport = { v: 1; rxBps: number; delayRiseMs: number; windowMs: number };
export type RxWindowState = {
  windowStartMs: number | null; bytes: number; transits: number[];
  medians: Array<{ atMs: number; medianMs: number }>;
};
export function initialRxWindow(): RxWindowState;
export function recordClipArrival(s: RxWindowState, input: { nowMs: number; bytes: number; transitMs: number }):
  { state: RxWindowState; report: RxReport | null };
export function parseRxReport(chunk: unknown): RxReport | null;
```

- [ ] Tests: first arrival opens the window and reports nothing. An arrival 1000 ms or more later closes it with `rxBps = bytes × 8 / windowMs` (bytes of the arrivals before the closing one) and `delayRiseMs = median − min median over 60 s`. A steady transit gives rise 0. Transits rising by 500 ms give rise 500. Medians older than 60 s fall out of the baseline. A burst after a 4 s gap gives one report with `windowMs` about 4000 (Review Focus 5). `parseRxReport` rejects missing fields, non-finite numbers and `v !== 1`.
- [ ] Watch them fail, implement, watch them pass, run the gate, commit `feat(filmstrip): receiver-side feedback reports`.

### Task 2: Feedback in the rate policy

**Files:** Modify `ui/src/room/modules/filmstrip-rate-policy.ts`. Tests in `filmstrip-rate-policy.test.ts`.

**Interfaces:** `RateWindow` gains `feedback: Feedback`, where
```ts
export type Feedback =
  | { status: 'fresh'; rxBps: number; delayRiseMs: number }
  | { status: 'stale' }
  | { status: 'none' };
```
New reasons: `'congested-delay'`, `'congested-silence'`, `'unconfirmed'`. Existing callers pass `{ status: 'none' }` unless stated.

- [ ] Tests: rise 400 → `congested-delay`, capacity set from `rxBps / 8`, and the result's nominal rate at most 80 percent of `rxBps`. `stale` → one step down each, `congested-silence`. A clean window ready to probe with `none` at the start level holds `unconfirmed`. Below the start, it can step up to the start. With `fresh` and rise 200 (over 150) → holds `unconfirmed`. With `fresh`, rise 0 and `rxBps` under 85 percent of the sent rate → `unconfirmed`. With `fresh`, rise 0 and full rate → probes as before. A size probe the estimate rules out becomes an fps probe or a hold. Replay of the 2026-11-19 hotspot climb (fast awaits, rises 0, 300, 900, 2500 ms) steps down at the 900 ms window, not later.
- [ ] Update the existing replay and probe rows to pass `fresh` feedback with full rate where they expect probes.
- [ ] Watch them fail, implement, watch them pass, gate, commit `feat(filmstrip): rate policy reads receiver feedback`.

### Task 3: Wiring in the controller

**Files:** Modify `ui/src/room/modules/video-filmstrip.ts`. Test `ui/src/room/modules/__tests__/filmstrip-feedback-wiring.test.ts`.

**Interfaces:** a second registered module `{ id: 'video-filmstrip-rx', type: 'agent', label: 'Filmstrip feedback', activationControl: 'sender', onData: (peer, chunk) => controller.receiveFeedback(peer, chunk) }`. `receiveFeedback(peer: string, chunk: string): void`.

- [ ] Tests: two clips from a peer one second apart make the controller send one `video-filmstrip-rx` report to that peer only. `receiveFeedback` from a current signals target makes the next stats window's decision see `fresh`. From a non-target is ignored (Review Focus 3). A target that reported and then went silent for 3 s gives `stale` (Review Focus 1). A new target with no report gives `none` (Review Focus 2). `getModule('video-filmstrip-rx')` is registered and has no UI fields.
- [ ] Watch them fail, implement, watch them pass, gate, commit `feat(filmstrip): send and use receiver feedback`.

### Task 4: Doc sync and field build

- [ ] Mark D6 landed in the spec. Extend the CLAUDE.md filmstrip bullet (the feedback module id, the three states, not field-verified).
- [ ] Build a field webhapp with this branch plus `fix/filmstrip-canvas-display` merged in a scratch branch. Check the DNA hash is unchanged. Copy to `~/Downloads`.
