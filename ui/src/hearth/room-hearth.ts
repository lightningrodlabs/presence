// The owner of one room's Hearth: it composes the stream, the unconfirmed
// messages, the reach policy and the history over one `HearthHost` record,
// and is the one place that handles a received Hearth chunk. Behavior follows
// Moss `src/renderer/src/groups/foyer.ts` (`FoyerStore`) at 3ae5522c; not a
// copy: one stream per room, the clock is injected, the ping replaces the
// Moss peer-status announcement, and no OS notification is sent.

import type { AgentPubKeyB64 } from '@holochain/client';
import { derived, get, writable, type Readable, type Writable } from '@holochain-open-dev/stores';
import type { Attachment } from './hearth-attachment.js';
import type { HearthDraft, HearthDraftHolder } from './elements/hearth-draft.js';
import { decideFileRequestShape } from './hearth-file-pacing.js';
import { FileDownloads, type DownloadState } from './hearth-file-downloads.js';
import { FileSender, FileShares } from './hearth-file-shares.js';
import { mentions, type MentionMember } from './hearth-mentions.js';
import { HearthHistory, MAX_STORED_MESSAGES } from './hearth-history.js';
import type { HearthHost } from './hearth-host.js';
import { MAX_MESSAGE_CHARACTERS, parseHearthChunk, type HearthChunk } from './hearth-payload.js';
import {
  decideHearthTargets,
  HEARTH_PING_INTERVAL_MS,
  HEARTH_REACHABLE_MS,
  reachableAgents,
} from './hearth-reach-policy.js';
import { HearthStream, type HearthMessage } from './hearth-stream.js';
import { UnconfirmedMessages } from './hearth-unconfirmed.js';

export type HearthUnread = { count: number; mentioned: boolean };

/**
 * The most messages the stream holds in memory; past it the oldest received
 * go. Twice what the history stores, so the stored ones are always held. A
 * memory bound against a flooding peer, NOT liveness.
 */
export const MAX_STREAM_MESSAGES = 2 * MAX_STORED_MESSAGES;
/**
 * How long a history save waits for more changes to write with it, so a burst
 * of received messages or acks costs one write. Write coalescing of the
 * stored history, NOT liveness. A pending save is written at `stop()`.
 */
export const HISTORY_SAVE_COALESCE_MS = 1000;

export class RoomHearth {
  readonly stream = new HearthStream();
  readonly history: HearthHistory;
  private _reachable: Writable<AgentPubKeyB64[]> = writable([]);
  /** The agents a message goes to now (hearth-reachable, not blocked). NOT presence. */
  readonly reachable: Readable<AgentPubKeyB64[]> = derived(this._reachable, r => r);
  private _unread: Writable<HearthUnread> = writable({ count: 0, mentioned: false });
  readonly unread: Readable<HearthUnread> = derived(this._unread, u => u);

  /** When each agent last sent us a Hearth chunk of any kind. */
  private lastHeard = new Map<AgentPubKeyB64, number>();
  private unconfirmed: UnconfirmedMessages;
  private visible = false;
  private started = false;
  private stopped = false;
  private pingTimer: number | undefined;
  private saveTimer: number | undefined;
  private unsubscribe: (() => void) | undefined;
  private shares = new FileShares();
  private sender: FileSender;
  private fileDownloads: FileDownloads;
  /** The state of each offer we started to download, keyed by the offer message's `created`. Absent means offered. */
  readonly downloads: Readable<Record<number, DownloadState>>;

  /** The retention setting, as the host keeps it; the panel's menu writes it. */
  readonly retention: HearthHost['retention'];
  /** Ours: the stream view tells our messages from the others' by it. */
  readonly myPubKey: AgentPubKeyB64;
  /** Dictation into the input; undefined where the host has no local models. */
  readonly dictation: HearthHost['dictation'];

  private _draft: HearthDraft = { text: '' };
  /**
   * The input's unsent text and pasted image, for the life of this
   * RoomHearth, so that unmounting the panel loses nothing. In memory only:
   * never sent, logged or stored.
   */
  readonly draft: HearthDraftHolder = {
    get: () => this._draft,
    set: draft => {
      this._draft = draft;
    },
  };

  constructor(private host: HearthHost) {
    this.retention = host.retention;
    this.myPubKey = host.myPubKey;
    this.dictation = host.dictation;
    this.history = new HearthHistory(this.stream, host.storage, host.clock.now());
    this.unconfirmed = new UnconfirmedMessages(host.clock, (peer, created) =>
      this.resend(peer, created),
    );
    this.sender = new FileSender({
      clock: host.clock,
      shares: this.shares,
      send: (to, chunk) => host.send([to], chunk),
      onSignalsMedia: agent => host.signalsMediaTargets().includes(agent),
      log: line => host.log(line),
    });
    this.fileDownloads = new FileDownloads({
      clock: host.clock,
      send: (to, chunk) => {
        host.send([to], chunk).catch(() => {});
      },
      shape: () =>
        decideFileRequestShape({ myMediaOnSignals: host.signalsMediaTargets().length > 0 }),
      log: line => host.log(line),
    });
    this.downloads = this.fileDownloads.states;
  }

  /** Subscribes to received chunks, arms the ping, and pings at once. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribe = this.host.onChunk((from, chunk) => this.receive(from, chunk));
    this.pingTimer = this.host.clock.setInterval(() => this.tick(), HEARTH_PING_INTERVAL_MS);
    this.ping();
  }

  /** Idempotent. After it nothing pings, confirms, resends or stores. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.host.clock.clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unconfirmed.stop();
    if (this.saveTimer !== undefined) this.saveNow();
    this.history.stop();
    this.sender.stop();
    this.fileDownloads.stop();
  }

  /** Offers a file to the room: the bytes go only to members who download it. Rejects for an empty or too large file. */
  async offerFile(file: File, text = ''): Promise<void> {
    if (this.stopped) return;
    const offer = await this.shares.offer(file);
    await this.sendText(text, offer);
  }

  /** Starts, or after an error restarts, the download of the file offered by the message `created`. */
  download(created: number): void {
    const message = this.stream.findMessage(created);
    const offer = message?.attachment;
    if (!message || offer?.kind !== 'file' || message.from === this.host.myPubKey) return;
    this.fileDownloads.start(created, message.from, offer);
  }

  /** Releases the bytes of a downloaded file once the host has saved it. */
  markFileSaved(created: number): void {
    this.fileDownloads.markSaved(created);
  }

  cancelDownload(created: number): void {
    this.fileDownloads.cancel(created);
  }

  /**
   * Puts the message into our stream and sends it to the agents reachable
   * now. The returned promise does not wait for the send; a rejected send is
   * logged, and the message stays unconfirmed for that peer.
   */
  async sendText(text: string, attachment?: Attachment, channel?: string): Promise<void> {
    if (this.stopped) return;
    const body = text.trim().slice(0, MAX_MESSAGE_CHARACTERS);
    if (body === '' && !attachment) return;
    const now = this.host.clock.now();
    // The stream keys messages by `created`, so two sends in one millisecond
    // (or a peer's message at the same time) must not share one.
    let created = now;
    while (this.stream.findMessage(created)) created++;
    const message: HearthMessage = {
      created,
      text: body,
      ...(attachment ? { attachment } : {}),
      ...(channel !== undefined ? { channel } : {}),
      from: this.host.myPubKey,
      received: now,
    };
    this.stream.addMessage(message);
    this.stream.keepLastReceived(MAX_STREAM_MESSAGES);
    // Our own message is written at once, so a reload right after keeps it.
    this.saveNow();

    const targets = this.currentTargets(now);
    if (targets.length === 0) return;
    for (const peer of targets) this.unconfirmed.sent(peer, created);
    this.logImageSend(message, targets.length);
    this.host.send(targets, toChunk(message)).catch(() => {
      this.host.log(`HearthSend failed targets=${targets.length}`);
    });
  }

  private currentTargets(now: number): AgentPubKeyB64[] {
    const heard = reachableAgents(this.lastHeard, now);
    return decideHearthTargets({
      scope: 'room',
      reachable: heard,
      blocked: heard.filter(a => this.host.isBlocked(a)),
      me: this.host.myPubKey,
    }).targets;
  }

  /** Whether a message sent now would reach an agent on the signals-media carrier. */
  anyTargetOnSignalsMedia(): boolean {
    const onSignals = new Set(this.host.signalsMediaTargets());
    return this.currentTargets(this.host.clock.now()).some(a => onSignals.has(a));
  }

  /** Ticks when a nickname arrives or changes. */
  get nicknameChanges(): HearthHost['nicknameChanges'] {
    return this.host.nicknameChanges;
  }

  myNickname(): string | undefined {
    return this.host.myNickname();
  }

  nicknameOf(agent: AgentPubKeyB64): string | undefined {
    return this.host.nicknameOf(agent);
  }

  /** The reachable agents with a nickname: who the `@` popup offers. */
  mentionMembers(): MentionMember[] {
    const members: MentionMember[] = [];
    for (const agent of get(this._reachable)) {
      const nickname = this.host.nicknameOf(agent);
      if (nickname) members.push({ agent, nickname });
    }
    return members;
  }

  markRead(): void {
    this._unread.set({ count: 0, mentioned: false });
  }

  /** While visible, `unread` stays 0. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.markRead();
  }

  private receive(from: AgentPubKeyB64, raw: unknown): void {
    if (this.stopped || from === this.host.myPubKey) return;
    if (this.host.isBlocked(from)) return;
    const now = this.host.clock.now();
    const chunk = parseHearthChunk(raw, now);
    if (!chunk) return;
    this.lastHeard.set(from, now);
    this.history.beat(now);
    switch (chunk.t) {
      case 'Msg': {
        const isNew = this.stream.addMessage({
          created: chunk.created,
          text: chunk.text,
          ...(chunk.attachment ? { attachment: chunk.attachment } : {}),
          ...(chunk.ch !== undefined ? { channel: chunk.ch } : {}),
          from,
          received: now,
        });
        if (isNew) {
          this.stream.keepLastReceived(MAX_STREAM_MESSAGES);
          this.requestSave();
          if (!this.visible) {
            const mentioned = mentions(chunk.text, this.host.myNickname() ?? '');
            this._unread.update(u => ({
              count: u.count + 1,
              mentioned: u.mentioned || mentioned,
            }));
          }
        }
        // A repeat is acked again: our earlier Ack can have been lost.
        this.sendQuietly([from], { t: 'Ack', created: chunk.created });
        break;
      }
      case 'Ack':
        // Only our own messages are confirmed to us; any other Ack would
        // grow the acks and cost a write for nothing.
        if (this.stream.findMessage(chunk.created)?.from !== this.host.myPubKey) break;
        this.unconfirmed.confirmed(from, chunk.created);
        if (this.stream.addAck(chunk.created, from)) this.requestSave();
        break;
      case 'Ping':
        break;
      // The blocked were dropped above, and this chunk made the sender reachable.
      case 'FileReq':
        this.sender.request(from, chunk);
        break;
      case 'FileChunk':
        this.fileDownloads.onChunk(from, chunk);
        break;
      case 'FileGone':
        this.fileDownloads.onGone(from, chunk.transferId);
        break;
      default: {
        const _exhaustive: never = chunk;
        return _exhaustive;
      }
    }
    this.updateReachable(now);
    // After `confirmed`, so an Ack does not resend the message it confirms.
    this.unconfirmed.heardFrom(from);
  }

  private tick(): void {
    const now = this.host.clock.now();
    this.history.beat(now);
    for (const [agent, at] of this.lastHeard) {
      if (now - at >= HEARTH_REACHABLE_MS) this.lastHeard.delete(agent);
    }
    this.updateReachable(now);
    this.ping();
  }

  /** One Ping to every room agent but us and the blocked. Not awaited. */
  private ping(): void {
    const targets = [...new Set(this.host.roomAgents())].filter(
      a => a !== this.host.myPubKey && !this.host.isBlocked(a),
    );
    if (targets.length > 0) {
      this.sendQuietly(targets, { t: 'Ping', created: this.host.clock.now() });
    }
  }

  private reachableNow(now: number): AgentPubKeyB64[] {
    return reachableAgents(this.lastHeard, now).filter(
      a => a !== this.host.myPubKey && !this.host.isBlocked(a),
    );
  }

  /** A newly reachable agent gets one Ping at once, so that it resends to us. */
  private updateReachable(now: number): void {
    const previous = get(this._reachable);
    const next = this.reachableNow(now);
    const fresh = next.filter(a => !previous.includes(a));
    if (fresh.length > 0 || next.length !== previous.length) this._reachable.set(next);
    if (fresh.length > 0) this.sendQuietly(fresh, { t: 'Ping', created: now });
  }

  private resend(peer: AgentPubKeyB64, created: number): Promise<void> | undefined {
    const message = this.stream.findMessage(created);
    if (!message || message.from !== this.host.myPubKey) return undefined;
    // Blocked after the send: never sent again (undefined drops the entry).
    if (this.host.isBlocked(peer)) return undefined;
    this.logImageSend(message, 1);
    return this.host.send([peer], toChunk(message));
  }

  /**
   * Hearth sends do not go through the call's metered bus, so a large one is
   * recorded here: one line per send of a message with an image, with its
   * size in characters. Counts only.
   */
  private logImageSend(message: HearthMessage, targets: number): void {
    if (message.attachment?.kind !== 'image') return;
    this.host.log(`HearthSend image targets=${targets} chars=${message.attachment.dataUrl.length}`);
  }

  /** Writes the history after HISTORY_SAVE_COALESCE_MS, once for all changes until then. */
  private requestSave(): void {
    if (this.saveTimer !== undefined || this.stopped) return;
    this.saveTimer = this.host.clock.setTimeout(() => this.saveNow(), HISTORY_SAVE_COALESCE_MS);
  }

  /** Writes the history now, with any pending save. */
  private saveNow(): void {
    this.host.clock.clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.history.save();
  }

  /** Pings and acks are not awaited, and their failure is not logged: they repeat. */
  private sendQuietly(to: AgentPubKeyB64[], chunk: HearthChunk): void {
    this.host.send(to, chunk).catch(() => {});
  }
}

function toChunk(m: HearthMessage): HearthChunk {
  return {
    t: 'Msg',
    created: m.created,
    text: m.text,
    ...(m.attachment ? { attachment: m.attachment } : {}),
    ...(m.channel !== undefined ? { ch: m.channel } : {}),
  };
}
