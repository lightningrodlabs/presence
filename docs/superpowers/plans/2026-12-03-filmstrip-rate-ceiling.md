# Filmstrip Rate Ceiling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The filmstrip sender finds each receiver's rate in seconds and remembers the rate at which that receiver congested. It paces each receiver on its own. The tile keeps the last frame through a video gap.

**Architecture:** Three pure policies replace the receiver-feedback half of `decideFilmstripRate`. The first is a per-target link policy with a ceiling memory. The second is a per-target pacer and window. The third picks the one encode level. A pure composition file runs the three for a set of targets. `FilmstripCarrier` and the link simulations both execute that composition, so the simulations test the code that ships.

**Tech Stack:** TypeScript, vitest, `packages/signals-media` (0.2.2 to 0.3.0), Lit in `ui/`.

**Status (2026-12-07):** built. The link policy of Tasks for D2 and D3 (the ceiling memory and the episode) was replaced after review by the policy in the spec's section 8.3. The task text below records the first cut.

**Spec:** `docs/superpowers/specs/2026-12-03-filmstrip-rate-ceiling-design.md`. Read it first. Section numbers below (D1 to D8, 7.x) refer to it.

## Global Constraints

- Branch `feat/filmstrip-rate-ceiling`. One commit per task. No Claude footer in commit messages.
- Run every command through `nix develop -c`. The gate is `nix develop -c npm run verify` from the repo root. Each task ends with the gate green.
- `ui/` resolves the built package. Before a `ui` test or typecheck, run `nix develop -c npm run build:packages`.
- No wire change. `RxReport`, `FilmstripClipPayload` and `packages/signals-media/src/__tests__/fixtures/wire.json` stay as they are.
- Decisions are pure functions: plain object in, tagged result with a `reason` out, table tests, no mocks. No `Date.now()` or timers in a policy file. Each new policy file joins `packages/signals-media/src/__tests__/no-ambient-clock.test.ts`.
- Each new constant has a doc comment that names what it serves and says "NOT liveness". Values come from spec section 8.
- A deleted mechanism is deleted in the same task that replaces it, with its tests and its `src/index.ts` export.
- Write each test first and see it fail before you write the code.
- If a simulation forces a constant to change, change the constant, and record the new value in spec section 8 in the same commit.

## Amendments to the spec made by this plan

The spec carries these in section 7.7 and section 8 since this plan's commit.

- Frame rate rounds up. The encode level uses the lowest frame-rate step whose rate covers the input, and the pacer trims each target to its allowance. With a round down, the strongest target sends under 80% of its allowance between two steps, and D1 then never sees a clean report.
- The sender-upload half keeps a small release rule. After a `congested-drops`, `congested-busy` or `congested-voice` step down it holds an upload cap. The cap rises one step after `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE` clean windows, doubled per repeat up to `FILMSTRIP_PROBE_BACKOFF_MAX`. The deleted probe ladder did this before, and the spec named no successor.
- Two ratios get names: `FILMSTRIP_RX_CLEAN_RATIO` (0.9) and `FILMSTRIP_SENDER_LIMITED_FRACTION` (0.8).

## Review Focus

Each line names an input the spec implies and the task whose tests pin it.

1. A target that never sends a report (a build before the receiver feedback) beside a target that does. Expected: the silent one gets the start rate and no more, and the other one climbs. Task 4.
2. A report whose `seq` is above the highest `seq` sent to that target, or a report that arrives out of order. Expected: no lag sample, no negative lag, no change of the window. Task 2.
3. A target that leaves the target set and comes back during one capture. Expected: its state is dropped, and it starts again in `search` at the start rate. Task 4.
4. A report with `rxBps` 0, or a first report before any clip was sent to that target. Expected: the allowed rate stays finite and at or above `FILMSTRIP_MIN_TARGET_BPS`. Task 1.
5. A cadence pause (`voice-only`) of 20 s, then `full` again. Expected: no silence cut for the time we sent nothing, and the paused time does not count toward the wait before a try. Task 4 and Task 6.

## File Structure

All package paths are under `packages/signals-media/src/`.

| File | Change | Responsibility |
|---|---|---|
| `filmstrip-target-link.ts` | create | D1 to D3. One target's phase, allowed rate and ceiling. |
| `filmstrip-ack-window.ts` | modify | D4 and D5. Ledger, ack lag, queue test, window, pacer, per-target admission. |
| `filmstrip-rate-policy.ts` | modify | D6. The encode level from the demand, plus the sender-upload half. |
| `filmstrip-targets.ts` | create | Composition of the three for a set of targets. |
| `filmstrip-carrier.ts` | modify | Executes the composition. Holds the display (D7). |
| `filmstrip-feedback-policy.ts` | modify | `combineFeedback` and the `Feedback` import leave. |
| `types.ts` | modify | `FilmstripHost.videoExpected?`. |
| `__tests__/link-sim.ts` | create | The simulated link model for S1 to S5. |
| `ui/src/peer-tile-policy.ts`, `ui/src/streams-store.ts`, `ui/src/room/modules/video-filmstrip.ts`, `ui/src/room/elements/peer-filmstrip.ts`, `ui/src/room/room-view.ts`, `ui/src/carrier-stats-log.ts`, `ui/src/room/elements/peer-stats-panel.ts` | modify | D7 host answer, D8 tile, forensics. |

---

### Task 1: Target link policy

**Files:**
- Create: `packages/signals-media/src/filmstrip-target-link.ts`
- Test: `packages/signals-media/src/__tests__/filmstrip-target-link.test.ts`
- Modify: `packages/signals-media/src/__tests__/no-ambient-clock.test.ts` (add the new file to its list), `packages/signals-media/src/index.ts` (export everything below)

**Interfaces:**
- Consumes: `FILMSTRIP_START`, `clipBytesModel`, `FILMSTRIP_DELAY_RISE_CLEAN_MS`, `FILMSTRIP_DELAY_RISE_CONGESTED_MS` from `filmstrip-rate-policy.ts`.
- Produces:

```ts
export const FILMSTRIP_CUT_FRACTION = 0.85;
export const FILMSTRIP_RX_CAP_FACTOR = 2;
export const FILMSTRIP_RX_CLEAN_RATIO = 0.9;
export const FILMSTRIP_SENDER_LIMITED_FRACTION = 0.8;
export const FILMSTRIP_CEILING_SAMPLE_WEIGHT = 0.3;
export const FILMSTRIP_CEILING_HOLD_FRACTION = 0.9;
export const FILMSTRIP_CEILING_PROBE_STEP = 1.15;
export const FILMSTRIP_CEILING_PROBE_WAIT_MS = 30_000;
export const FILMSTRIP_CEILING_PROBE_WAIT_MAX_MS = 480_000;
export const FILMSTRIP_CEILING_PROBE_WATCH_WINDOWS = 8;
export const FILMSTRIP_MIN_TARGET_BPS = 30_000; // one 128 px clip per second
export const FILMSTRIP_START_BPS: number; // FILMSTRIP_START.fps * clipBytesModel(FILMSTRIP_START.side, null) * 8

export type TargetLinkParams = {
  startBps: number; minBps: number;
  cutFraction: number; rxCapFactor: number; rxCleanRatio: number; senderLimitedFraction: number;
  delayCleanMs: number; delayCongestedMs: number;
  ceilingMemory: boolean; // false only in negative controls
  ceilingSampleWeight: number; ceilingHoldFraction: number; ceilingProbeStep: number;
  ceilingProbeWaitMs: number; ceilingProbeWaitMaxMs: number; ceilingProbeWatchWindows: number;
};
export const DEFAULT_TARGET_LINK_PARAMS: TargetLinkParams; // the constants above, ceilingMemory true

export type TargetLinkPhase = 'search' | 'hold' | 'episode';
export type TargetLinkState = {
  phase: TargetLinkPhase;
  allowedBps: number;
  ceilingBps: number | null;
  episode: { preAllowedBps: number; sampleBps: number | null } | null;
  attempt: { triedBps: number; preCeilingBps: number; cleanReports: number } | null;
  survived: { atMs: number; preCeilingBps: number } | null;
  survivedInRow: number;
  probeWaitMs: number;
  cleanSinceMs: number | null;
};
export type TargetLinkEvent =
  | { type: 'report'; nowMs: number; rxBps: number; delayRiseMs: number; sentBps: number; queued: boolean }
  | { type: 'silence'; nowMs: number };
export type TargetLinkReason =
  | 'search-up' | 'sender-limited' | 'neutral'
  | 'episode-start' | 'try-failed' | 'episode-cut' | 'episode-hold' | 'episode-end' | 'silence-cut'
  | 'hold' | 'try-start' | 'try-watch' | 'try-survived' | 'link-improved';
export type TargetLinkDecision = { state: TargetLinkState; reason: TargetLinkReason };

export function initialTargetLink(params?: TargetLinkParams): TargetLinkState; // search, allowedBps = startBps
export function decideTargetLink(input: {
  state: TargetLinkState; event: TargetLinkEvent; maxBps: number; params?: TargetLinkParams;
}): TargetLinkDecision;
```

The rules. Classify a report first, then switch on the phase with an exhaustive `switch`.

- Sender-limited: `sentBps < senderLimitedFraction * state.allowedBps`, and the report is not congested. Result: state unchanged, reason `sender-limited`.
- Clean: `delayRiseMs < delayCleanMs` and `rxBps >= rxCleanRatio * sentBps`.
- Congested: `delayRiseMs >= delayCongestedMs`, or `delayRiseMs >= delayCleanMs` and `rxBps < rxCleanRatio * sentBps`.
- Neutral: any other report. It sets `cleanSinceMs` to `nowMs` and `attempt.cleanReports` to 0. Nothing else changes.
- Every raise obeys `min(maxBps, max(state.allowedBps, rxCapFactor * rxBps))`. Every result obeys `allowedBps >= minBps`.
- `search`, clean: `allowedBps` doubles. Reason `search-up`.
- `search` or `hold`, congested: an episode starts. `episode = { preAllowedBps: allowedBps, sampleBps: queued ? rxBps : null }`. `allowedBps = cutFraction * rxBps`. `survivedInRow = 0`. A non-null `attempt` fails the try. So does a non-null `survived` with `nowMs - survived.atMs < ceilingProbeWaitMs`. A failed try sets `ceilingBps` to the `preCeilingBps` of that attempt or survival. It doubles `probeWaitMs` up to the maximum, clears `attempt` and `survived`, and gives reason `try-failed`. Otherwise the reason is `episode-start`.
- A `silence` event: outside an episode it starts one with `sampleBps: null` and the same try rule. In every case `allowedBps` halves. Reason `silence-cut`.
- `episode`, report: if `queued`, `sampleBps = max(sampleBps, rxBps)`. If `delayRiseMs < delayCleanMs` and not `queued`, the episode ends (below). Otherwise, a report with `rxBps < allowedBps / 2` sets `allowedBps = cutFraction * rxBps`, reason `episode-cut`. Any other report gives reason `episode-hold`.
- Episode end, reason `episode-end`. Take the case of a sample with `ceilingMemory` on. With no ceiling, `ceilingBps` becomes the sample. With a ceiling, `ceilingBps` moves toward the sample by `ceilingSampleWeight`. Then with a ceiling: phase `hold`, `allowedBps = min(preAllowedBps, ceilingHoldFraction * ceilingBps)`, `cleanSinceMs = nowMs`. With no ceiling: phase `search`, `allowedBps = cutFraction * preAllowedBps`.
- `hold`, clean, no attempt: if `cleanSinceMs` is null, set it. If `nowMs - cleanSinceMs >= probeWaitMs` and `allowedBps < maxBps`, start a try: `attempt = { triedBps: ceilingBps * ceilingProbeStep, preCeilingBps: ceilingBps, cleanReports: 0 }`, `allowedBps = triedBps` under the raise rule, reason `try-start`. Otherwise reason `hold`.
- `hold`, clean, with an attempt: `cleanReports + 1`. Under the watch count, reason `try-watch`. At the watch count the try survived: `ceilingBps = triedBps`, `survived = { atMs: nowMs, preCeilingBps }`, `survivedInRow + 1`, `probeWaitMs = ceilingProbeWaitMs`, `attempt = null`, `cleanSinceMs = nowMs`, reason `try-survived`. If `survivedInRow` is now 2: `ceilingBps = null`, `survived = null`, `survivedInRow = 0`, phase `search`, `allowedBps` unchanged, reason `link-improved`.

- [ ] **Step 1: Write the failing table test**

One `test.each` table of `{ name, state, event, maxBps, params?, expect }` rows, where `expect` is a partial state plus the reason, checked with `toMatchObject`. Use `MAX = 1_920_000` and `S = initialTargetLink()`. Required rows:

```ts
// D1
['search doubles on a clean report', S, rep({ rx: 300_000, sent: 300_000, rise: 20 }), { allowedBps: 2 * FILMSTRIP_START_BPS, reason: 'search-up' }],
['search stops at maxBps', { ...S, allowedBps: 1_500_000 }, rep({ rx: 1_500_000, sent: 1_500_000 }), { allowedBps: MAX }],
['the raise is capped at 2 x rx', { ...S, allowedBps: 800_000 }, rep({ rx: 700_000, sent: 700_000 }), { allowedBps: 1_400_000 }],
['a sender-limited window changes nothing', { ...S, allowedBps: 800_000 }, rep({ rx: 300_000, sent: 300_000 }), { allowedBps: 800_000, reason: 'sender-limited' }],
// D3
['rise 400 starts an episode at 0.85 x rx', hold(1_000_000), rep({ rx: 800_000, sent: 900_000, rise: 400, queued: true }), { phase: 'episode', allowedBps: 680_000, episode: { preAllowedBps: 900_000, sampleBps: 800_000 }, reason: 'episode-start' }],
['rise 150 with rx under 90% is congested', ...],
['rise 150 with rx at 95% is neutral', ...],
['a further report under half the allowed rate cuts again', ...],
['the sample is the highest queued rxBps', ...],
['the episode ends on a clean, queue-free report at 0.9 x the updated ceiling', ...], // 1_000_000 ceiling, 800_000 sample -> 940_000 ceiling, allowed 846_000
['the rate after an episode is not above the rate before it', ...],
['no sample and no ceiling resumes search at 0.85 x the rate before', ...],
['silence halves once per event and floors at minBps', ...],
['rxBps 0 gives minBps, never 0 or NaN', ...], // Review Focus 4
// D2
['a try starts after 30 s clean', ...], // allowed = 1.15 x ceiling
['a neutral report restarts the wait', ...],
['a try survives at 8 clean reports and raises the ceiling', ...],
['an episode during a try fails it: ceiling back, wait doubled', ...],
['an episode within 30 s after a survival fails that try', ...],
['an episode 31 s after a survival is a plain episode', ...],
['the wait stops doubling at 8 min', ...],
['two survivals in a row drop the ceiling and search', ...],
['with ceilingMemory false an episode never stores a ceiling', ...],
```

Write every row in full, with numbers computed from the rules above. `rep()` and `hold(ceilingBps)` are local helpers. `hold` builds a `hold`-phase state at `0.9 * ceilingBps`.

- [ ] **Step 2: Run it and see it fail**

Run: `nix develop -c npm run test -w packages/signals-media -- filmstrip-target-link`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `filmstrip-target-link.ts`**

The file header states what the file replaces (the receiver-feedback half of `decideFilmstripRate`) and cites spec D1 to D3.

- [ ] **Step 4: Add the file to `no-ambient-clock.test.ts` and export from `index.ts`**

- [ ] **Step 5: Run the package tests and typecheck**

Run: `nix develop -c npm run test -w packages/signals-media && nix develop -c npm run typecheck -w packages/signals-media`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/signals-media/src
git commit -m "feat(signals-media): target link policy with a ceiling memory"
```

---

### Task 2: Ack lag, queue test, window from rate, pacer

**Files:**
- Modify: `packages/signals-media/src/filmstrip-ack-window.ts`, `packages/signals-media/src/filmstrip-carrier.ts` (the one `recordReport` call gains `this._clock.now()`), `packages/signals-media/src/index.ts`
- Test: `packages/signals-media/src/__tests__/filmstrip-ack-window.test.ts` (add rows, update `recordReport` calls)

**Interfaces:**
- Produces (added beside the existing exports, which stay until Task 6):

```ts
export const FILMSTRIP_QUEUE_BUDGET_MS = 300;
export const FILMSTRIP_ACK_LAG_SAMPLES = 10;
export const FILMSTRIP_ACK_LAG_MAX_MS = 1000;
export const FILMSTRIP_MIN_CLIP_INTERVAL_MS = 1000;

// AckLedger gains: ackLags: number[]; lastSentAtMs: number | null
export function recordReport(l: AckLedger, report: RxReport, nowMs: number): AckLedger; // third parameter is new
export function ackLagMs(l: AckLedger): number; // min of ackLags, clamped 0..FILMSTRIP_ACK_LAG_MAX_MS; 0 with no sample
export function queueExists(l: AckLedger, nowMs: number): boolean;
export function targetWindowBytes(allowedBps: number, lagMs: number): number;

export type TargetPacer = { tokens: number | null; atMs: number | null }; // tokens null = full
export function initialPacer(): TargetPacer;
export function refillPacer(p: TargetPacer, allowedBps: number, clipBytes: number, nowMs: number): TargetPacer;
export function chargePacer(p: TargetPacer, clipBytes: number): TargetPacer; // never below 0

export type TargetAdmission = { admit: boolean; reason: 'admitted' | 'min-rate' | 'window-full' | 'allowance' };
export function decideTargetAdmission(input: {
  ledger: AckLedger; pacer: TargetPacer; allowedBps: number; clipBytes: number; nowMs: number;
}): TargetAdmission;
```

Rules:

- A lag sample is taken in `recordReport` only for an in-range report that is not an older report. The sample is `nowMs - atMs` of the acknowledged clip with the highest `seq` in `l.sent`. With no such clip, no sample. Keep the last `FILMSTRIP_ACK_LAG_SAMPLES`.
- `queueExists`: the oldest entry of `l.sent` is older than `ackLagMs(l) + FILMSTRIP_QUEUE_BUDGET_MS`. An empty `sent` gives false.
- `targetWindowBytes = clamp((allowedBps / 8) * (FILMSTRIP_FEEDBACK_WINDOW_MS + lagMs + FILMSTRIP_QUEUE_BUDGET_MS) / 1000, FILMSTRIP_INITIAL_WINDOW_BYTES, FILMSTRIP_MAX_WINDOW_BYTES)`.
- Pacer capacity is `(allowedBps / 8) * FILMSTRIP_QUEUE_BUDGET_MS / 1000 + clipBytes`. `refillPacer` adds `(allowedBps / 8) * dt` and clamps to the capacity. A pacer with null tokens refills to the capacity.
- `decideTargetAdmission`, in this order, on the ledger after `expireUnacked` and the pacer as given (the caller refills):
  1. If `ledger.acking`, and outstanding bytes are over 0, and outstanding plus `clipBytes` is over `targetWindowBytes(allowedBps, ackLagMs(ledger))`: `window-full`.
  2. If the pacer's tokens cover `clipBytes`: `admitted`.
  3. If `lastSentAtMs` is null or at least `FILMSTRIP_MIN_CLIP_INTERVAL_MS` old: `min-rate`.
  4. Else `allowance`.
- A ledger that is not `acking` skips rule 1. A target that sends no reports is bound by its allowance only.

- [ ] **Step 1: Write the failing tests**

```ts
test('a report gives a lag sample from the newest acknowledged clip', () => {
  let l = recordSent(initialAckLedger(), 0, 5000, 1000);
  l = recordSent(l, 1, 5000, 1100);
  l = recordReport(l, { v: 1, rxBps: 0, delayRiseMs: 0, windowMs: 1000, seq: 1 }, 1350);
  expect(ackLagMs(l)).toBe(250);
});
test('ackLagMs is the smallest recent sample, clamped to 1000', ...);
test('a report above the highest seq sent, or an older report, gives no sample', ...); // Review Focus 2
test('queueExists: oldest unacknowledged clip older than lag + 300 ms', ...);          // lag 250: 549 ms false, 551 ms true
test('targetWindowBytes: 800 kbps and 250 ms lag is 155000 bytes', ...);               // 100000 * 1.55
test('targetWindowBytes clamps to the floor and the ceiling', ...);
test('the pacer holds at most 300 ms of rate plus one clip', ...);
test.each([... 'admitted', 'window-full', 'allowance', 'min-rate', 'not acking skips the window', 'nothing outstanding always passes the window' ...])
```

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c npm run test -w packages/signals-media -- filmstrip-ack-window`
Expected: FAIL on the new names.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the package tests and typecheck**

Expected: PASS. The old `decideClipAdmission` rows still pass.

- [ ] **Step 5: Commit**

```bash
git commit -am "feat(signals-media): ack lag, queue test, rate-based window and per-target pacer"
```

---

### Task 3: Encode level from the demand

**Files:**
- Modify: `packages/signals-media/src/filmstrip-rate-policy.ts`, `packages/signals-media/src/index.ts`
- Test: `packages/signals-media/src/__tests__/filmstrip-encode-level.test.ts` (new)

**Interfaces:**
- Produces (additive, `decideFilmstripRate` is untouched in this task):

```ts
export const FILMSTRIP_SIZE_DOWN_FPS = 4;
export const FILMSTRIP_SIZE_UP_FPS = 8;
export const FILMSTRIP_SIZE_CHANGE_MIN_MS = 10_000;
export const FILMSTRIP_CLIP_BLOCK_MAX_MS = 250;

export type TargetDemand = { bps: number; searching: boolean; ceilingsBps: number[] };
export type EncodeLevelReason = 'demand-fps' | 'demand-size-down' | 'demand-size-up' | 'clip-block' | 'size-hold' | 'at-max' | 'steady';
export function chooseEncodeLevel(input: {
  demand: TargetDemand;
  current: { fps: number; side: number };
  lastSizeChangeAtMs: number | null;
  nowMs: number;
  maxFps: number; maxSide: number;
  clipBytes: { side: number; bytes: number } | null; // measured reference for clipBytesModel
}): { fps: number; side: number; reason: EncodeLevelReason };
export function levelBps(fps: number, side: number, ref: { side: number; bytes: number } | null): number;
export function maxLevelBps(maxFps: number, maxSide: number, ref: { side: number; bytes: number } | null): number;
```

Rules, with `need(side) = demand.bps / (clipBytesModel(side, clipBytes) * 8)` as the exact frame rate the demand buys at a size:

1. Clip block: the largest allowed side is the largest step where `clipBytesModel(side) * 8 / ceiling * 1000 < FILMSTRIP_CLIP_BLOCK_MAX_MS` for every entry of `ceilingsBps`. The floor is the smallest size. If the current side is above it, the side steps to it at once, reason `clip-block`.
2. Not searching: if `need(current.side) < FILMSTRIP_SIZE_DOWN_FPS`, the side steps down one step, reason `demand-size-down`. If `need(next side) >= FILMSTRIP_SIZE_UP_FPS` and the next side passes rule 1, the side steps up one step only if `lastSizeChangeAtMs` is null or at least `FILMSTRIP_SIZE_CHANGE_MIN_MS` old. A blocked step gives reason `size-hold` and the frame rate rule still applies.
3. Searching: apply the two size rules of step 2 repeatedly with no hold, until neither applies.
4. Frame rate: the lowest step of `FILMSTRIP_FPS_STEPS` that is at least `need(side)`, at most `maxFps`.

- [ ] **Step 1: Write the failing table test**

Rows, each with exact numbers from `clipBytesModel` (192 px is 6400 bytes, 384 px is about 15980, 128 px about 3747):

```ts
['start demand gives 6 fps at 192', demand(FILMSTRIP_START_BPS), at(6, 192), { fps: 6, side: 192 }],
['frame rate rounds up to the next step', demand(6.5 * 6400 * 8), at(6, 192), { fps: 8, side: 192 }],
['under 4 fps the size steps down', ...],
['8 fps at the next size steps the size up when the last change is 10 s old', ...],
['the size does not step up 9 s after a size change', ... reason 'size-hold'],
['searching moves several sizes in one decision', demand(1_920_000, { searching: true }), at(6, 192), { fps: 15, side: 384 }],
['a 400 kbps ceiling holds the size at 256 for everyone', ...],   // 384 needs about 0.51 Mbps
['a 150 kbps ceiling steps the size to 128 at once', ...],
['demand above the maximum level is at-max', ...],
['maxFps and maxSide bound the result', ...],
```

- [ ] **Step 2: Run and see it fail**

Run: `nix develop -c npm run test -w packages/signals-media -- filmstrip-encode-level`

- [ ] **Step 3: Implement the three functions**

- [ ] **Step 4: Run the package tests and typecheck. Expected: PASS**

- [ ] **Step 5: Commit**

```bash
git commit -am "feat(signals-media): encode level from the strongest target's allowed rate"
```

---

### Task 4: Target set composition

**Files:**
- Create: `packages/signals-media/src/filmstrip-targets.ts`
- Test: `packages/signals-media/src/__tests__/filmstrip-targets.test.ts`
- Modify: `no-ambient-clock.test.ts`, `index.ts`

**Interfaces:**
- Consumes: Task 1 (`decideTargetLink`, `initialTargetLink`, `TargetLinkParams`), Task 2 (ledger, pacer, `decideTargetAdmission`, `queueExists`), Task 3 (`TargetDemand`).
- Produces:

```ts
export type TargetState = {
  link: TargetLinkState; ledger: AckLedger; pacer: TargetPacer;
  sentSinceReport: { bytes: number; sinceMs: number | null };
  lastReportAtMs: number | null; lastSilenceAtMs: number | null;
};
export type TargetsState = ReadonlyMap<string, TargetState>;
export type TargetChange = {
  peer: string; fromBps: number; toBps: number;
  phase: TargetLinkPhase; fromPhase: TargetLinkPhase; reason: TargetLinkReason; ceilingBps: number | null;
};

export function emptyTargets(): TargetsState;
/** Drops peers not in `peers`, adds new ones in search at the start rate. */
export function syncTargets(s: TargetsState, peers: Iterable<string>, params?: TargetLinkParams): TargetsState;
/** Refills each pacer, decides per target. Changes no ledger. */
export function admitClip(s: TargetsState, clipBytes: number, nowMs: number): { state: TargetsState; admitted: string[] };
/** Charges the pacer and records the clip for each admitted peer. */
export function recordClipSent(s: TargetsState, admitted: string[], seq: number, bytes: number, nowMs: number): TargetsState;
export function applyReport(s: TargetsState, peer: string, report: RxReport, nowMs: number, maxBps: number, params?: TargetLinkParams):
  { state: TargetsState; change: TargetChange | null };
/** Silence events for targets that reported before and now hold unacknowledged clips past `staleMs`. */
export function tickTargets(s: TargetsState, nowMs: number, staleMs: number, maxBps: number, params?: TargetLinkParams):
  { state: TargetsState; changes: TargetChange[] };
export function targetDemand(s: TargetsState): TargetDemand | null; // null with no targets
export function shouldLogTargetChange(lastLoggedBps: number | null, c: TargetChange): boolean; // phase change, or 15% or more from lastLoggedBps
```

Rules:

- `applyReport` ignores an unknown peer and an older report (`isOlderReport`). `sentBps` is `sentSinceReport.bytes * 8 * 1000 / (nowMs - sentSinceReport.sinceMs)`, and 0 with a null `sinceMs`. `queued` is `queueExists` on the ledger after `recordReport`. After the decision, `sentSinceReport` resets to `{ bytes: 0, sinceMs: nowMs }`.
- `tickTargets` sends a `silence` event to a target only under all of these: `lastReportAtMs` is not null, the ledger holds an unacknowledged clip, and `nowMs - max(lastReportAtMs, lastSilenceAtMs ?? 0) > staleMs`. A target we sent nothing to gets no event.
- In `hold`, a time with nothing sent does not count as clean time. `applyReport` runs the link policy only for a report that arrives while `sentSinceReport.bytes > 0`. A report with nothing sent since the last one updates the ledger only.
- `targetDemand`: `bps` is the highest `link.allowedBps`. `searching` tells that the target with that rate is in `search`. `ceilingsBps` lists every non-null ceiling.

- [ ] **Step 1: Write the failing tests**

```ts
test('a clip goes to the targets whose allowance and window admit it', ...);
test('recordClipSent charges only the admitted targets', ...);
test('a target that never reports stays at the start rate while another climbs', ...); // Review Focus 1
test('a target that leaves and returns starts again in search at the start rate', ...); // Review Focus 3
test('no silence event for a target we sent nothing to for 20 s', ...);                 // Review Focus 5
test('a silent target that reported before halves once per stale window', ...);
test('a report with nothing sent since the last one leaves the link state unchanged', ...); // Review Focus 5
test('an older report changes nothing', ...);
test('demand is the highest allowed rate, with every ceiling', ...);
test('shouldLogTargetChange: phase change, or 15% from the last logged rate', ...);
```

Each test drives the functions with explicit times and asserts on `admitted`, `link.phase` and `link.allowedBps`.

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c npm run test -w packages/signals-media -- filmstrip-targets`

- [ ] **Step 3: Implement**

- [ ] **Step 4: Add to `no-ambient-clock.test.ts` and `index.ts`. Run the package tests and typecheck. Expected: PASS**

- [ ] **Step 5: Commit**

```bash
git add packages/signals-media/src
git commit -m "feat(signals-media): target set composition for per-target filmstrip pacing"
```

---

### Task 5: Link simulations S1 to S5

**Files:**
- Create: `packages/signals-media/src/__tests__/link-sim.ts`, `packages/signals-media/src/__tests__/filmstrip-target-link-sim.test.ts`
- Modify: spec section 8, for a changed value only

**Interfaces:**
- Consumes: Task 4's functions, `chooseEncodeLevel`, `maxLevelBps`, `clipBytesModel`, `recordClipArrival`, `closeIdleWindow`, `feedbackStaleMs`.
- Produces, for this task's tests only:

```ts
export type SimTarget = {
  capacityBps: (tMs: number) => number;      // the receiver's downlink
  crossLoadBps?: (tMs: number) => number;    // another sender into the same downlink
  stalled?: (tMs: number) => boolean;        // the receiver processes nothing while true, then catches up
  reverseDelayMs?: number;                   // default 100
};
export type SimSample = {
  tMs: number; fps: number; side: number;
  perTarget: Record<string, { allowedBps: number; phase: TargetLinkPhase; ceilingBps: number | null; queueMs: number; sentBps: number }>;
};
export function simulateFilmstrip(input: {
  targets: Record<string, SimTarget>; durationMs: number; params?: TargetLinkParams; maxFps?: number; maxSide?: number;
}): SimSample[]; // one sample per second
```

The model follows `filmstrip-feedback-link-sim.test.ts`: one FIFO link per target, clips of `clipBytesModel(side)` wire bytes, delivery in order. The cross load takes its share of the capacity first. The simulated time advances in steps of 10 ms. At each encode instant the loop calls `admitClip` and `recordClipSent`. Each arrival calls `recordClipArrival`, and `closeIdleWindow` runs 1050 ms after a window opened. A report reaches the sender after `reverseDelayMs` and goes to `applyReport`. Once per second the loop calls `tickTargets` and `chooseEncodeLevel`. After each change from `applyReport` the loop calls `chooseEncodeLevel` at once. `queueMs` is the delivery delay of the newest clip.

- [ ] **Step 1: Write the model and the five cases, each with its negative control**

```ts
describe('S1 field replay: 3 targets, one with 1.5 Mbps and 0.5 Mbps of cross load', () => {
  const run = simulateFilmstrip({ targets: { slow: { capacityBps: () => 1_500_000, crossLoadBps: () => 500_000 }, a: fast, b: fast }, durationMs: 630_000 });
  const after = run.filter(s => s.tMs >= 30_000);
  test('no video queue over 400 ms at the slow target', () => expect(Math.max(...after.map(s => s.perTarget.slow.queueMs))).toBeLessThanOrEqual(400));
  test('the slow target runs at 70% to 95% of its free 1 Mbps', () => { /* mean sentBps over `after` */ });
  test('the other targets are at 15 fps and 384 px', () => { /* every sample after 30 s: fps 15, side 384, a and b sentBps >= 0.9 * maxLevelBps */ });
  test('negative control: with ceilingMemory false the queue passes 400 ms again and again', () => {
    const bad = simulateFilmstrip({ ...same, params: { ...DEFAULT_TARGET_LINK_PARAMS, ceilingMemory: false } });
    expect(bad.filter(s => s.tMs >= 30_000 && s.perTarget.slow.queueMs > 400).length).toBeGreaterThan(5);
  });
});
describe('S2 start', ...);            // one 2 Mbps target: allowedBps >= 1_600_000 at some sample with tMs <= 5000; record the peak queueMs with a snapshot-free expect(peak).toBeLessThan(1500)
                                      // control: params.rxCapFactor 1.1 misses the 5 s bound
describe('S3 sudden halving', ...);   // 2 Mbps, then 1 Mbps from 60 s: peak queueMs <= 1500, queueMs <= 400 again within 4 s
                                      // control: params.cutFraction 1.0 fails the 4 s drain
describe('S4 processing backlog', ...);// 1 Mbps link with a ceiling learned, stalled from 60 s to 62 s: allowedBps >= 0.8 x its value at 59 s by 72 s
                                      // control: a sample rule that takes the lowest queued rxBps (inject through params? no: assert on the sample directly) -- see Step 3
describe('S5 link improves', ...);    // 0.8 Mbps, then 1.6 Mbps from 120 s: sentBps >= 1_280_000 by 300 s
                                      // control: params.ceilingProbeWaitMs = Infinity never gets there
describe('slow links stay bounded', ...); // 20 kbps, 264 kbps, 600 kbps for 240 s: settled queueMs under 2000, video still flows (carried over from the two old simulations)
```

`fast` is `{ capacityBps: () => 5_000_000 }`.

- [ ] **Step 2: Run the simulations**

Run: `nix develop -c npm run test -w packages/signals-media -- filmstrip-target-link-sim`
Expected: the positive assertions pass and each control fails its bound as written. A failing positive assertion is a finding about the design.

- [ ] **Step 3: Tune, and record**

If a positive assertion fails, change the constant that the failure points at, and no assertion. Record each changed value in spec section 8 with one line on why. If the S4 control needs a switch, add `ceilingSampleFromQueuedMax: boolean` to `TargetLinkParams`, with a row in the Task 1 table. If an assertion cannot be met by any constant, stop and report it: that is a design question for the room owner, most likely the 1 s report interval (spec section 12).

- [ ] **Step 4: Run the package tests and typecheck. Expected: PASS**

- [ ] **Step 5: Commit**

```bash
git add packages/signals-media/src docs/superpowers/specs
git commit -m "test(signals-media): closed-loop link simulations for the filmstrip rate ceiling"
```

---

### Task 6: Carrier send side, and the deletions

**Files:**
- Modify: `packages/signals-media/src/filmstrip-carrier.ts`, `filmstrip-rate-policy.ts`, `filmstrip-ack-window.ts`, `filmstrip-feedback-policy.ts`, `index.ts`
- Modify tests: `filmstrip-rate-policy.test.ts`, `filmstrip-rate-mode.test.ts`, `filmstrip-ack-window.test.ts`, `filmstrip-ack-carrier.test.ts`, `filmstrip-feedback-carrier.test.ts`, `filmstrip-feedback-policy.test.ts`, `filmstrip-send-cap.test.ts`
- Delete: `__tests__/filmstrip-feedback-link-sim.test.ts`, `__tests__/filmstrip-ack-link-sim.test.ts` (Task 5 replaced both)
- Modify: `packages/signals-media/testbed/ui/testbed.js`, `testbed-globals.d.ts` where they read a deleted name

**Interfaces:**
- Consumes: Tasks 1 to 4.
- Produces:

```ts
// filmstrip-rate-policy.ts
export type RateWindow = { clips: SendSample[]; voice: SendSample[]; dropped: number; windowMs: number };
export type RateState = {
  fps: number; side: number; estimate: LinkEstimate; capacityAgeWindows: number;
  uploadCap: { fps: number; side: number } | null; cleanWindows: number; uploadBackoff: number;
  lastSizeChangeAtMs: number | null;
};
export type RateDecision = {
  action: 'down' | 'up' | 'hold';
  reason: 'congested-drops' | 'congested-busy' | 'congested-voice' | 'max-lowered' | 'over-budget'
        | 'upload-release' | 'no-sends' | EncodeLevelReason;
  state: RateState;
};
export function decideFilmstripRate(input: {
  window: RateWindow; state: RateState; demand: TargetDemand | null; nowMs: number; maxFps: number; maxSide: number;
}): RateDecision;
/** The level for a new demand between two stats windows. Same clamps, no window. */
export function followDemand(input: {
  state: RateState; demand: TargetDemand | null; nowMs: number; maxFps: number; maxSide: number;
}): RateDecision;

// filmstrip-carrier.ts
getAckState(peer): { unackedBytes: number; windowBytes: number; acking: boolean; allowedBps: number; ceilingBps: number | null; phase: TargetLinkPhase } | null;
getSendLogState(): { ...as today, heldBack: number } | null; // heldBack now counts clips that no target admitted
```

`decideFilmstripRate`, in order:

1. `max-lowered`, as today.
2. `no-sends`, as today, without the `heldBack` term.
3. Update the send-await estimate (`updateEstimate`, capacity aging). The receiver-report inputs to the capacity leave.
4. `congested-drops`, `congested-voice`, `congested-busy`: step down as today. Use the `chooseByEstimate` level where it is lower, and one step of each otherwise. Set `uploadCap` to the new level, `cleanWindows` to 0, `uploadBackoff + 1` up to `FILMSTRIP_PROBE_BACKOFF_MAX`.
5. `over-budget` from `chooseByEstimate`, as today. It lowers `uploadCap` too.
6. A window that is not busy (`busy < FILMSTRIP_BUSY_CLEAN`) adds one to `cleanWindows`. At `FILMSTRIP_CLEAN_WINDOWS_TO_PROBE * 2 ** uploadBackoff`, the cap rises one step (side first, then fps), reason `upload-release`. A cap at the maximums becomes null and `uploadBackoff` returns to 0.
7. The level is `chooseEncodeLevel` on the demand, clamped to `uploadCap` and to the maximums. A null demand keeps the current level. A changed side sets `lastSizeChangeAtMs`.

`followDemand` is step 7 alone.

Deletions:

```text
filmstrip-rate-policy.ts:     Feedback, RateWindow.feedback, RateWindow.heldBack, probeBackoff,
                              windowsSinceProbe, probeFrom, draining, lastDelayRiseMs,
                              FILMSTRIP_PROBE_WATCH_WINDOWS, FILMSTRIP_SATURATED_RX_RATIO,
                              FILMSTRIP_FEEDBACK_RX_RATIO_MIN, the reasons listed in spec 7.7
filmstrip-ack-window.ts:      windowBytes on the ledger, FILMSTRIP_MAX_QUEUE_MS, FILMSTRIP_ACK_GRACE_MS,
                              decideClipAdmission, ClipAdmission
filmstrip-feedback-policy.ts: combineFeedback
```

Keep a list of every deleted export for Task 9's CHANGELOG.

Carrier changes:

- One field `_targets: TargetsState` replaces `_ackLedgers` and `_feedbackByPeer`. A field `_lastLoggedBps: Map<PeerId, number>` serves the log rule.
- `_handleClipFromWorker`: after the cadence gate and the in-flight cap, `syncTargets` with `host.targets()`, then `admitClip`. With no admitted target: count `heldBack`, consume no `seq`, return. Otherwise build the payload, `recordClipSent`, and call `host.send('filmstrip', body, new Set(admitted))` once. `peerLastSentMs` is stamped for admitted peers only.
- `receiveFeedback`: `applyReport`. On a change, apply the log rule `shouldLogTargetChange`, then run `followDemand` and `_applyRate`.
- `_onStatsWindow`: `syncTargets`, then `tickTargets` with `feedbackStaleMs(this._sendingFps)`, log its changes, then `decideFilmstripRate` with `targetDemand`. In fixed mode skip `decideFilmstripRate` and keep the first two.
- `maxBps` for the link policy is `maxLevelBps` of the mode's maximums (fixed mode: of the fixed level).
- `_resetRateForNewCapture` and `unbind` set `_targets` to `emptyTargets()`.
- Log line, exact form: `` `FilmstripTarget [${peer.slice(0, 12)}] from=${fromBps} to=${toBps} phase=${phase} reason=${reason} ceil=${ceilingBps ?? '-'}` `` with rounded integers. `FilmstripRateChange` keeps its form and drops `held=`.

- [ ] **Step 1: Write the failing carrier tests** in `filmstrip-ack-carrier.test.ts`, with the existing fake host (`__tests__/fake-host.ts`):

```ts
test('a clip goes to the admitting subset in one host.send', ...);   // two targets, one with a full window: targets of the send call is the other one only
test('no seq is consumed when no target admits', ...);               // next sent clip carries the following seq
test('a slow target gets fewer clips than a fast one over 10 s', ...); // reports drive one target to an episode
test('a 20 s cadence pause causes no FilmstripTarget silence line', ...); // Review Focus 5
test('a target change of 15% or a phase change logs one FilmstripTarget line', ...);
test('fixed mode still paces each target', ...);
test('a new capture starts every target in search at the start rate', ...);
```

- [ ] **Step 2: Rewrite `filmstrip-rate-policy.test.ts` for the reduced policy**

Keep the rows for `max-lowered`, `no-sends`, the three congested reasons, `over-budget`, the estimate. Delete the rows of the deleted reasons. Add:

```ts
['after congested-busy the cap holds the level under the demand', ...],
['the cap rises one step after 3 clean windows', ... reason 'upload-release'],
['a second step down doubles the wait to 6 windows', ...],
['a cap at the maximums clears', ...],
['followDemand clamps to the upload cap', ...],
```

- [ ] **Step 3: Run and see the new tests fail**

Run: `nix develop -c npm run test -w packages/signals-media`

- [ ] **Step 4: Implement the policy reduction, the carrier changes and the deletions. Update the other listed test files and the testbed files for the changed signatures**

- [ ] **Step 5: Run the package tests, the typecheck and the simulations. Expected: PASS**

Run: `nix develop -c npm run test -w packages/signals-media && nix develop -c npm run typecheck -w packages/signals-media`
Then: `grep -rn "combineFeedback\|decideClipAdmission\|FILMSTRIP_MAX_QUEUE_MS\|probeBackoff" packages/signals-media/src packages/signals-media/testbed/ui`
Expected: no match.

- [ ] **Step 6: Commit**

```bash
git add -u packages/signals-media
git commit -m "feat(signals-media): pace each filmstrip target on its own; delete the probe ladder and the doubling window"
```

Diff the staged set before the commit. Do not use `git add -A`: the repo root holds untracked files that are not part of this work.

---

### Task 7: Receiver keeps the last frame

**Files:**
- Modify: `packages/signals-media/src/types.ts`, `filmstrip-carrier.ts`, `index.ts`, `packages/signals-media/testbed/ui/testbed.js` (if it reads `lossPercent`)
- Test: `packages/signals-media/src/__tests__/filmstrip-carrier-lifecycle.test.ts`

**Interfaces:**
- Produces:

```ts
// types.ts, on FilmstripHost
/** Is video still expected from this peer? True keeps the last frame on screen when clips stop. Paint, NOT liveness. */
videoExpected?(peer: PeerId): boolean;

// FilmstripCarrier
shownFrameAgeMs(peer: PeerId): number | null; // host clock; null with no frame held
```

`VideoSignalsStats.lossPercent` and `PeerFilmstripState.clipsLost` are deleted. `clipsLate` and `getLateClips` stay.

Rules:

- `PeerFilmstripState` gains `shownAtMs: number | null`, set from `this._clock.now()` where `state.latest` is set, and cleared in `_clearPeerDisplay`.
- Both places that arm the inactivity timer call one new private method `_onReceiveInactivity(peer)`. If `this.host?.videoExpected?.(peer) === true`, it resets the receive state and re-arms the timer. Otherwise it calls `_clearPeerDisplay(peer)`. A host callback that throws counts as false.
- "Resets the receive state" is everything `_clearPeerDisplay` resets except `latest`, `shownAtMs` and the subscriber notification: `_rxWindows`, the idle timer, `lastSeq`, `stop`, the jitter and transit averages, the window counters, and `signalsVideoStats`. Extract that part as `_resetPeerReceiveState(peer)` and call it from both.
- A stop payload still clears at once.

- [ ] **Step 1: Write the failing tests**

```ts
test('videoExpected true keeps the frame past the inactivity TTL', ...);       // getLatest(peer) not null after 6 s, no null delivered to the subscriber
test('videoExpected false clears the frame at the TTL', ...);
test('a host without videoExpected clears the frame at the TTL', ...);
test('a videoExpected that throws clears the frame', ...);
test('under a held frame, a sender that restarted its seq at 0 is shown', ...); // send seq 50, wait 6 s, send seq 0: the subscriber gets the new frame
test('a stop payload clears a held frame at once', ...);
test('shownFrameAgeMs is the age of the frame on the host clock, null after a clear', ...);
test('the timer re-arms: videoExpected turning false clears within one TTL', ...);
```

- [ ] **Step 2: Run and see them fail**

Run: `nix develop -c npm run test -w packages/signals-media -- filmstrip-carrier-lifecycle`

- [ ] **Step 3: Implement. Delete `clipsLost` and `lossPercent` and fix their readers in the package and the testbed**

- [ ] **Step 4: Run the package tests and typecheck. Expected: PASS**

- [ ] **Step 5: Commit**

```bash
git add -u packages/signals-media
git commit -m "feat(signals-media): hold the last filmstrip frame while the host expects video; delete the lost-clip count"
```

---

### Task 8: Presence tile, host answer and stats

**Files:**
- Modify: `ui/src/peer-tile-policy.ts`, `ui/src/streams-store.ts`, `ui/src/room/modules/video-filmstrip.ts`, `ui/src/room/elements/peer-filmstrip.ts`, `ui/src/room/room-view.ts`, `ui/src/carrier-stats-log.ts`, `ui/src/room/elements/peer-stats-panel.ts`, `ui/src/logging.ts` (the `CarrierStats` format doc)
- Test: `ui/src/__tests__/peer-tile-policy.test.ts`, `peer-tile-render-pins.test.ts`, `streams-store-wiring.test.ts`, `carrier-stats-log.test.ts`, and the stats-panel tests that set `lossPercent` on video stats

**Interfaces:**
- Consumes: `FilmstripHost.videoExpected`, `FilmstripCarrier.shownFrameAgeMs`, the widened `getAckState` (Tasks 6 and 7).
- Produces:

```ts
// peer-tile-policy.ts
export const FILMSTRIP_HELD_NOTICE_MS = 10_000; // paint timer for the held-frame copy and dim, NOT liveness
// PeerTileInputs: `filmstripLive` is removed. New:
/** Age of the filmstrip frame the carrier holds for this peer; null = none. A paint input, NOT liveness. */
filmstripShownAgeMs: number | null;
// PeerTileState gains:
videoHeld: boolean;

// streams-store.ts
filmstripVideoExpected(peer: AgentPubKeyB64): boolean;
```

Rules:

- `describePeerTile`: with no live WebRTC video, `filmstripShownAgeMs !== null && peerCameraOn !== false` gives the background `filmstrip`. The spec's `filmstripShown` is `filmstripShownAgeMs !== null`.
- New arm, after the audio arms and the `video-track-muted` arm: background `filmstrip` and `filmstripShownAgeMs >= FILMSTRIP_HELD_NOTICE_MS` gives `out(VIDEO_PACED_COPY, 'none', 'video-held')` with `videoHeld: true`. In every other result `videoHeld` is false.
- `filmstripVideoExpected`: the peer is in `_presentPeers`, its conversation payload has `cameraOn === true`, and `_openConnections` has no connected slot for it. `filmstripHostFor` passes it as `videoExpected`.
- `peerTileFor` passes `filmstripController.shownFrameAgeMs(peer)`. `_filmstripLiveFor` stays for the silence stamps and `peer-link-policy.ts`.
- `peer-filmstrip` gains a boolean property `held`. It sets the class `held` on the canvas. Style: `.strip.held { filter: brightness(0.45); }`. `room-view.ts` passes `.held=${tile.videoHeld}`.
- `carrier-stats-log.ts`: the `vtx` part becomes `vtx unacked= window= allow=<bps> ceil=<bps|-> phase=<phase>`, with ` noack` as today. The `vrx` part loses `loss=`. `videoRx.lossPercent` leaves the record type and `streams-store.ts`. `peer-stats-panel.ts` drops its video loss cell.

- [ ] **Step 1: Build the package**

Run: `nix develop -c npm run build:packages`

- [ ] **Step 2: Write the failing tests**

`peer-tile-policy.test.ts` rows:

```ts
['a held frame keeps the filmstrip background with no line', { filmstripShownAgeMs: 4000, peerCameraOn: true, audioLink: 'signals' }, { background: 'filmstrip', statusLine: undefined, videoHeld: false }],
['after 10 s the held frame dims and says video paused', { filmstripShownAgeMs: 10_000, ... }, { background: 'filmstrip', statusLine: VIDEO_PACED_COPY, attention: 'none', reason: 'video-held', videoHeld: true }],
['a held frame with a muted peer still gets the notice', ...],
['audio silence over a held frame keeps the no-audio line', { filmstripShownAgeMs: 12_000, audioLink: 'down', audioSilentSince: now - 3000 }, { statusLine: NO_AUDIO_COPY, videoHeld: false }],
['cameraOn false beats a held frame', ..., { background: 'avatar' }],
['a tile that never had a frame keeps the avatar rule', ...],
```

`peer-tile-render-pins.test.ts`: the template passes `tile.videoHeld` to `<peer-filmstrip>` as `.held`, and the element's canvas carries class `held`.

`streams-store-wiring.test.ts`, in the block "the signals-media host seam": `videoExpected` is true for a present peer with `cameraOn: true` and no connected slot. It is false in three cases: `cameraOn: false`, a connected WebRTC slot, a peer outside the present set.

`carrier-stats-log.test.ts`: the `vtx` text with `allow=`, `ceil=`, `phase=`, and no `loss=` in `vrx`. Update the room-size budget assertion input.

- [ ] **Step 3: Run and see them fail**

Run: `nix develop -c npm run test -w ui -- peer-tile-policy peer-tile-render-pins streams-store-wiring carrier-stats-log`

- [ ] **Step 4: Implement**

Check that `room-view.ts` renders again on each presence tick, so that the 10 s notice appears without another event. `INTENT_DIFF_GRACE_MS` copy relies on the same re-render. If the tile does not re-render, stop and report it.

- [ ] **Step 5: Run the gate**

Run: `nix develop -c npm run verify`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add -u ui
git commit -m "feat(ui): keep the last filmstrip frame through a video gap; dim it after 10 s"
```

---

### Task 9: Version, documents, gates

**Files:**
- Modify: `packages/signals-media/package.json` (0.3.0), `packages/signals-media/CHANGELOG.md`, `API.md`, `GUIDE.md`, `ui/package.json` (a dependency range that excludes 0.3.0), `package-lock.json`, `CLAUDE.md`, the spec

- [ ] **Step 1: CHANGELOG section 0.3.0**

List these items:

- the per-target pacing and the ceiling memory
- the new optional host member `videoExpected`, and `shownFrameAgeMs`
- every deleted export from Tasks 6 and 7, with `VideoSignalsStats.lossPercent`
- the declared interop of spec section 10

- [ ] **Step 2: `API.md` and `GUIDE.md`**

Replace each mention of a deleted name. Add `videoExpected` to the host table with one sentence on what a host answers.

- [ ] **Step 3: Spec landing markers**

Mark each of D1 to D8 as landed, landed with amendment, or not landed. Record the final constants in section 8.

- [ ] **Step 4: `CLAUDE.md` fact bullet**

Add one bullet, "Filmstrip rate ceiling", in the form of the neighboring bullets. It carries:

- the date and the branch
- the authorities with their files and tests: `decideTargetLink`, `decideTargetAdmission`, `chooseEncodeLevel`, the composition, and the `video-held` arm of `describePeerTile`
- what each replaces, and the declared behavior changes
- the declared limits of spec 7.4 and 7.5
- "not field-verified at landing"

Cite files and tests, not commit hashes. One older bullet names `decideFilmstripRate` as the one rate authority. Another names `decideClipAdmission` as the admission authority. Add a "since the 2026-12 rate ceiling round" clause to both.

- [ ] **Step 5: Run every gate**

Run: `nix develop -c npm run verify`
Run: `nix develop -c npm run test:browser -w packages/signals-media`
Run: `nix develop -c npm run test:harness -w ui`
Expected: PASS for the first two. For the third command, compare against the known `voice-playout.spec.ts` failure recorded in `CLAUDE.md` and report any other failure.

- [ ] **Step 6: Commit**

```bash
git add -u
git commit -m "docs: signals-media 0.3.0, filmstrip rate ceiling round"
```

- [ ] **Step 7: Hand over for review**

Working agreement 9: a session that did not write the code reviews the branch diff against the spec. The field check of spec section 9 (a call with the Uruguay seat, the `FilmstripTarget` lines and the `arx late=` percentiles) is the room owner's. Do not publish 0.3.0 and do not merge before both.
