// Adapted from Moss `src/renderer/src/groups/foyer-history.ts` at 3ae5522c.
// Changes: Foyer -> Hearth names; the stream holds `HearthMessage`s and acks
// directly (no Msg/Ack payload union), agents are base64 strings so there is
// no encode/decode; the cut threshold is `HEARTH_REACHABLE_MS` minus
// `HEARTH_PING_INTERVAL_MS`; `now` is a required argument (no ambient clock read);
// storage failures log a fixed state line, never message content.

import type { AgentPubKeyB64 } from '@holochain/client';
import { get, writable, type Readable, type Writable } from '@holochain-open-dev/stores';
import { parseAttachment, type FileOffer, type ImageAttachment } from './hearth-attachment.js';
import { isChannelId } from './hearth-payload.js';
import { HEARTH_PING_INTERVAL_MS, HEARTH_REACHABLE_MS } from './hearth-reach-policy.js';
import type { HearthMessage, HearthStream } from './hearth-stream.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** How many days a Hearth message stays on this computer after it was received. Storage retention, NOT liveness. */
export const DEFAULT_RETENTION_DAYS = 1;
/** The longest retention the menu offers. Storage retention, NOT liveness. */
export const MAX_RETENTION_DAYS = 30;
/** Limits that keep one busy room from filling the browser storage all settings share. Storage bounds, NOT liveness. */
export const MAX_STORED_MESSAGES = 500;
export const MAX_STORED_CHARACTERS = 200_000;
export const MAX_STORED_IMAGES = 100;

/**
 * Peers stop sending to us HEARTH_REACHABLE_MS after they last heard from us,
 * which can be one ping before our last sign of life. A storage-cut threshold,
 * NOT a liveness predicate.
 */
const MAX_HARMLESS_SILENCE_MS = HEARTH_REACHABLE_MS - HEARTH_PING_INTERVAL_MS;

/** A time span in which this app could not receive Hearth messages. */
export type HearthCut = { from: number; to: number };

export type StoredHearth = {
  messages: {
    created: number;
    text: string;
    from: AgentPubKeyB64;
    received: number;
    /** The image itself is in `HearthHistoryStorage.images`. */
    hasImage?: true;
    file?: FileOffer;
    channel?: string;
  }[];
  acks: [created: number, agents: AgentPubKeyB64[]][];
  cuts: HearthCut[];
};

export interface HearthHistoryStorage {
  load(): StoredHearth | undefined;
  save(value: StoredHearth): void;
  loadLastAlive(): number | undefined;
  saveLastAlive(value: number): void;
  /** The user can change this while the room is in use. */
  retentionDays(): number;
  /** Images by the time their message was created. */
  images: {
    put(created: number, image: ImageAttachment): Promise<void>;
    get(created: number): Promise<ImageAttachment | undefined>;
    keepOnly(created: number[]): Promise<void>;
  };
}

/**
 * Keeps one room's stream on this computer for a limited time, and records the
 * cuts: the spans in which the app was not running or the computer was asleep.
 * Messages sent during a cut are not recoverable, so the cut is the only trace
 * that something can be missing.
 */
export class HearthHistory {
  private _cuts: Writable<HearthCut[]> = writable([]);
  cuts: Readable<HearthCut[]> = this._cuts;
  private lastAlive: number | undefined;
  private stopped = false;
  private retentionDays = DEFAULT_RETENTION_DAYS;
  /** Messages whose image is in the image store, including those not loaded yet. */
  private withImage = new Set<number>();

  constructor(
    private stream: HearthStream,
    private storage: HearthHistoryStorage,
    now: number,
  ) {
    this.guarded(() => {
      this.restore(storage.load());
      storage.images.keepOnly([...this.withImage]).catch(storageFailed);
    });
    this.guarded(() => {
      this.lastAlive = storage.loadLastAlive();
    });
    this.beat(now);
  }

  /**
   * Call this regularly, and before each received message. A long silence
   * between two calls means that the app could not receive anything in
   * between. After a shorter silence, peers send again what we did not confirm.
   */
  beat(now: number) {
    if (this.stopped) return;
    const last = this.lastAlive;
    this.lastAlive = now;
    this.guarded(() => this.storage.saveLastAlive(now));
    const isCut = last !== undefined && now - last > MAX_HARMLESS_SILENCE_MS;
    if (isCut) this._cuts.update((cuts) => [...cuts, { from: last, to: now }]);
    this.guarded(() => {
      this.retentionDays = this.storage.retentionDays();
    });
    const expired = this.stream.removeReceivedBefore(now - this.retentionDays * DAY_MS);
    if (isCut || expired) this.save();
  }

  save() {
    if (this.stopped) return;
    const messages = get(this.stream.messages);
    // A cut separates messages, so it means nothing without an earlier one.
    const cuts = get(this._cuts);
    const kept = cuts.filter((cut) => messages.some((m) => m.received <= cut.from));
    if (kept.length !== cuts.length) this._cuts.set(kept);
    this.guarded(() => this.saveImages());
    this.guarded(() => this.storage.save(toStored(this.stream, kept, this.withImage)));
  }

  /**
   * Keeps the images of the MAX_STORED_IMAGES messages received last. Writes
   * only a kept image that is not stored yet, so an image past the bound is
   * never written, and a save with nothing new writes no image.
   */
  private saveImages() {
    const { images } = this.storage;
    const created = byReceived(get(this.stream.messages))
      .filter(({ created: at, attachment }) => attachment?.kind === 'image' || this.withImage.has(at))
      .map(({ created: at }) => at);
    const kept = new Set(created.slice(-MAX_STORED_IMAGES));
    for (const at of kept) {
      if (this.withImage.has(at)) continue;
      const attachment = this.stream.findMessage(at)?.attachment;
      if (attachment?.kind !== 'image') continue;
      images.put(at, attachment).catch(storageFailed);
    }
    const dropped = [...this.withImage].some(at => !kept.has(at));
    this.withImage = kept;
    if (dropped) images.keepOnly([...kept]).catch(storageFailed);
  }

  stop() {
    this.stopped = true;
  }

  /** Stored values are untrusted: each element is checked, a bad one is skipped. */
  private restore(stored: StoredHearth | undefined) {
    if (!stored) return;
    for (const entry of stored.messages) {
      const m = parseStoredMessage(entry);
      if (!m) continue;
      this.stream.addMessage(m.message);
      if (m.hasImage) this.restoreImage(m.message.created);
    }
    for (const entry of stored.acks) {
      if (!Array.isArray(entry) || !Number.isSafeInteger(entry[0]) || !Array.isArray(entry[1])) {
        continue;
      }
      for (const agent of entry[1]) {
        if (typeof agent === 'string') this.stream.addAck(entry[0], agent);
      }
    }
    this._cuts.set(stored.cuts.filter(isCut));
  }

  private restoreImage(created: number) {
    this.withImage.add(created);
    this.storage.images
      .get(created)
      .then((image) => {
        const parsed = parseAttachment(image);
        if (parsed?.kind === 'image') this.stream.setAttachment(created, parsed);
      })
      .catch(storageFailed);
  }

  /** The room must work without its history, for example when the storage is full. */
  private guarded(action: () => void) {
    try {
      action();
    } catch (e) {
      storageFailed(e);
    }
  }
}

function isCut(c: unknown): c is HearthCut {
  if (typeof c !== 'object' || c === null) return false;
  const { from, to } = c as Record<string, unknown>;
  return (
    typeof from === 'number' && typeof to === 'number' && Number.isFinite(from) &&
    Number.isFinite(to) && from <= to
  );
}

function parseStoredMessage(
  entry: unknown,
): { message: HearthMessage; hasImage: boolean } | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const { created, text, from, received, hasImage, file, channel } = entry as Record<string, unknown>;
  if (!Number.isSafeInteger(created) || !Number.isSafeInteger(received)) return undefined;
  if (typeof text !== 'string' || typeof from !== 'string') return undefined;
  if (channel !== undefined && !isChannelId(channel)) return undefined;
  const offer = file === undefined ? undefined : parseAttachment(file);
  return {
    message: {
      created: created as number,
      text,
      from,
      received: received as number,
      ...(offer?.kind === 'file' ? { attachment: offer } : {}),
      ...(channel !== undefined ? { channel } : {}),
    },
    hasImage: hasImage === true,
  };
}

function storageFailed(_e: unknown) {
  // The error can carry stored content in its text: log the state only.
  console.warn('Hearth history storage failed');
}

function toStored(
  stream: HearthStream,
  cuts: HearthCut[],
  withImage: Set<number>,
): StoredHearth {
  const messages: StoredHearth['messages'] = [];
  const acks: StoredHearth['acks'] = [];
  const allAcks = get(stream.acks);
  let characters = 0;
  // By the time we received them, not the sender's `created`: a peer's
  // message dated ahead of our clock must not push the others out.
  for (const m of byReceived(get(stream.messages)).reverse()) {
    if (m.text.length > MAX_STORED_CHARACTERS) continue;
    characters += m.text.length;
    if (messages.length >= MAX_STORED_MESSAGES || characters > MAX_STORED_CHARACTERS) break;
    const { created, text, from, received } = m;
    messages.unshift({
      created,
      text,
      from,
      received,
      ...(withImage.has(created) ? { hasImage: true as const } : {}),
      ...(m.attachment?.kind === 'file' ? { file: m.attachment } : {}),
      ...(m.channel !== undefined ? { channel: m.channel } : {}),
    });
    const ack = allAcks[created];
    if (ack) acks.unshift([created, [...ack]]);
  }
  return { messages, acks, cuts };
}

/** Oldest received first; ties by `created`. */
function byReceived(messages: HearthMessage[]): HearthMessage[] {
  return [...messages].sort((a, b) => a.received - b.received || a.created - b.created);
}

export type HearthTimelineItem =
  | { type: 'message'; message: HearthMessage; beforeCut: boolean }
  | { type: 'cut'; cuts: HearthCut[] };

const MINUTE_MS = 60_000;

/** Cuts show clock times in minutes, so a shorter one would start and end at the same time. */
const isWithinOneMinute = ({ from, to }: HearthCut) =>
  Math.floor(from / MINUTE_MS) === Math.floor(to / MINUTE_MS);

/**
 * Places the cuts between the messages. A message that was sent during a cut
 * but arrived later goes after it, because it was received after it. Cuts with
 * no message between them share one item. Cuts within one minute are left out.
 */
export function hearthTimeline(messages: HearthMessage[], allCuts: HearthCut[]): HearthTimelineItem[] {
  const cuts = allCuts.filter((cut) => !isWithinOneMinute(cut));
  const items: HearthTimelineItem[] = [];
  let next = 0;
  let lastCutIndex = -1;
  const placeCuts = (until: number) => {
    const due: HearthCut[] = [];
    while (next < cuts.length && cuts[next].to <= until) due.push(cuts[next++]);
    if (due.length === 0 || items.length === 0) return;
    lastCutIndex = items.length;
    items.push({ type: 'cut', cuts: due });
  };
  for (const message of messages) {
    placeCuts(message.received);
    items.push({ type: 'message', message, beforeCut: false });
  }
  placeCuts(Infinity);
  return items.map((item, i) =>
    item.type === 'message' && i < lastCutIndex ? { ...item, beforeCut: true } : item,
  );
}
