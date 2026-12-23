// Copied from Moss `src/renderer/src/groups/foyer-history.test.ts` at 3ae5522c.
// Changes: Hearth names; messages are `HearthMessage` (no payload union, no
// Ack messages: acks go through `stream.addAck`), agents are base64 strings,
// the ping constants are Hearth's. Added: a storage whose `save` throws and an
// image store whose calls reject do not stop `addMessage` or `beat`.
import { describe, expect, it } from 'vitest';
import { get } from '@holochain-open-dev/stores';
import {
  DAY_MS,
  DEFAULT_RETENTION_DAYS,
  HearthHistory,
  hearthTimeline,
  MAX_STORED_CHARACTERS,
  MAX_STORED_IMAGES,
  MAX_STORED_MESSAGES,
  type HearthHistoryStorage,
  type StoredHearth,
} from '../hearth-history.js';
import type { Attachment, ImageAttachment } from '../hearth-attachment.js';
import { HEARTH_PING_INTERVAL_MS, HEARTH_REACHABLE_MS } from '../hearth-reach-policy.js';
import { channelOf, HearthStream, type HearthMessage } from '../hearth-stream.js';
import { webp } from './webp-helper.js';

const GOOD_URL = webp('VP8X', 4, 3);

const ANA = 'uhCAkana';
const BEN = 'uhCAkben';
const T0 = 1_700_000_000_000;
const MINUTE = 60_000;
const HARMLESS = HEARTH_REACHABLE_MS - HEARTH_PING_INTERVAL_MS;

const message = (created: number, text = 'hi', received = created, from = ANA): HearthMessage => ({
  created,
  text,
  from,
  received,
});

type MemoryStorage = HearthHistoryStorage & {
  stored?: StoredHearth;
  alive?: number;
  days: number;
  imageMap: Map<number, ImageAttachment>;
};

function memoryStorage(): MemoryStorage {
  const imageMap = new Map<number, ImageAttachment>();
  return {
    imageMap,
    days: DEFAULT_RETENTION_DAYS,
    retentionDays() {
      return this.days;
    },
    images: {
      put: async (created, image) => void imageMap.set(created, image),
      get: async (created) => imageMap.get(created),
      keepOnly: async (created) => {
        for (const key of imageMap.keys()) if (!created.includes(key)) imageMap.delete(key);
      },
    },
    load() {
      return this.stored;
    },
    save(value) {
      this.stored = structuredClone(value);
    },
    loadLastAlive() {
      return this.alive;
    },
    saveLastAlive(value) {
      this.alive = value;
    },
  };
}

/** A room as one launch of the app sees it. */
function launch(storage: HearthHistoryStorage, now: number) {
  const stream = new HearthStream();
  const history = new HearthHistory(stream, storage, now);
  const receive = (m: HearthMessage) => {
    history.beat(m.received);
    stream.addMessage(m);
    history.save();
  };
  return { stream, history, receive };
}

const texts = (stream: HearthStream) => get(stream.messages).map((m) => m.text);

describe('HearthHistory', () => {
  it('restores messages and acks after a reload, without a cut', () => {
    const storage = memoryStorage();
    const first = launch(storage, T0);
    first.receive(message(T0 + 1, 'one'));
    first.stream.addAck(T0 + 1, BEN);
    first.history.save();

    const second = launch(storage, T0 + 5_000);
    expect(texts(second.stream)).toEqual(['one']);
    expect(get(second.stream.messages)[0].from).toEqual(ANA);
    expect(get(second.stream.acks)[T0 + 1]).toEqual([BEN]);
    expect(get(second.history.cuts)).toEqual([]);
  });

  it('records a cut from the last sign of life to the relaunch', () => {
    const storage = memoryStorage();
    const first = launch(storage, T0);
    first.receive(message(T0 + 1));
    first.history.beat(T0 + 10_000);

    const second = launch(storage, T0 + 60 * MINUTE);
    expect(get(second.history.cuts)).toEqual([{ from: T0 + 10_000, to: T0 + 60 * MINUTE }]);
    const third = launch(storage, T0 + 60 * MINUTE + 1_000);
    expect(get(third.history.cuts)).toHaveLength(1);
  });

  it('records a cut when the computer slept while the app was running', () => {
    const { history, receive } = launch(memoryStorage(), T0);
    receive(message(T0 + 1));
    history.beat(T0 + HARMLESS);
    expect(get(history.cuts)).toEqual([]);
    history.beat(T0 + 30 * MINUTE);
    expect(get(history.cuts)).toEqual([{ from: T0 + HARMLESS, to: T0 + 30 * MINUTE }]);
  });

  it('records no cut when there is no earlier message to cut from', () => {
    const storage = memoryStorage();
    launch(storage, T0);
    expect(get(launch(storage, T0 + 60 * MINUTE).history.cuts)).toEqual([]);
  });

  it('drops messages, their acks and orphaned cuts after the retention time', () => {
    const storage = memoryStorage();
    const { stream, history, receive } = launch(storage, T0);
    receive(message(T0 + 1, 'old'));
    stream.addAck(T0 + 1, BEN);
    history.save();
    history.beat(T0 + 60 * MINUTE);
    receive(message(T0 + 61 * MINUTE, 'new'));

    const later = T0 + DAY_MS + MINUTE;
    const second = launch(storage, later);
    expect(texts(second.stream)).toEqual(['new']);
    expect(get(second.stream.acks)).toEqual({});
    expect(get(second.history.cuts).map((c) => c.to)).toEqual([later]);
    expect(storage.stored!.messages.map((m) => m.text)).toEqual(['new']);

    history.beat(later);
    expect(texts(stream)).toEqual(['new']);
  });

  it('keeps messages for the number of days the user picked', () => {
    const storage = memoryStorage();
    storage.days = 3;
    launch(storage, T0).receive(message(T0 + 1, 'old'));
    expect(texts(launch(storage, T0 + 3 * DAY_MS).stream)).toEqual(['old']);
    expect(texts(launch(storage, T0 + 3 * DAY_MS + 2).stream)).toEqual([]);
  });

  it('applies a new number of days while the app runs', () => {
    const storage = memoryStorage();
    storage.days = 3;
    const { stream, history, receive } = launch(storage, T0);
    receive(message(T0 + 1, 'old'));
    history.beat(T0 + 2 * DAY_MS);
    expect(texts(stream)).toEqual(['old']);
    storage.days = 1;
    history.beat(T0 + 2 * DAY_MS + 1);
    expect(texts(stream)).toEqual([]);
  });

  it('stores only the newest messages', () => {
    const storage = memoryStorage();
    const { stream, history } = launch(storage, T0);
    for (let i = 1; i <= MAX_STORED_MESSAGES + 5; i++) stream.addMessage(message(T0 + i, `${i}`));
    history.save();
    expect(storage.stored!.messages).toHaveLength(MAX_STORED_MESSAGES);
    expect(storage.stored!.messages[0].text).toBe('6');
  });

  it('keeps the other messages when one is too long to store', () => {
    const storage = memoryStorage();
    const { receive } = launch(storage, T0);
    receive(message(T0 + 1, 'before'));
    receive(message(T0 + 2, 'x'.repeat(MAX_STORED_CHARACTERS + 1)));
    receive(message(T0 + 3, 'after'));
    expect(storage.stored?.messages.map((m) => m.text)).toEqual(['before', 'after']);
  });

  it('records a cut as soon as peers can have stopped sending', () => {
    const storage = memoryStorage();
    const { receive } = launch(storage, T0);
    receive(message(T0));
    expect(get(launch(storage, T0 + HARMLESS).history.cuts)).toEqual([]);
    storage.alive = T0;
    expect(get(launch(storage, T0 + HARMLESS + 1).history.cuts)).toHaveLength(1);
  });

  it('removes an image at launch that no stored message refers to', async () => {
    const storage = memoryStorage();
    const image: ImageAttachment = {
      kind: 'image',
      dataUrl: GOOD_URL,
      width: 4,
      height: 3,
    };
    const { receive } = launch(storage, T0);
    receive({ ...message(T0 + 1), attachment: image });
    storage.imageMap.set(5, image);
    launch(storage, T0 + 2);
    await Promise.resolve();
    expect([...storage.imageMap.keys()]).toEqual([T0 + 1]);
  });

  it('keeps working when the storage is full or unreadable', () => {
    const fail = () => {
      throw new Error('QuotaExceededError');
    };
    const { stream, receive } = launch(
      { ...memoryStorage(), load: fail, save: fail, loadLastAlive: fail, saveLastAlive: fail },
      T0,
    );
    receive(message(T0 + 1, 'still here'));
    expect(texts(stream)).toEqual(['still here']);
  });

  it('keeps working when only save throws, and beat still runs', () => {
    const storage = memoryStorage();
    storage.save = () => {
      throw new Error('QuotaExceededError');
    };
    const { stream, history } = launch(storage, T0);
    expect(stream.addMessage(message(T0 + 1, 'kept'))).toBe(true);
    expect(() => history.save()).not.toThrow();
    expect(() => history.beat(T0 + 100)).not.toThrow();
    expect(storage.alive).toBe(T0 + 100);
    expect(texts(stream)).toEqual(['kept']);
  });

  it('keeps working when every image store call rejects', async () => {
    const storage = memoryStorage();
    const reject = () => Promise.reject(new Error('indexedDB unavailable'));
    storage.images = { put: reject, get: reject, keepOnly: reject };
    const image: ImageAttachment = {
      kind: 'image',
      dataUrl: GOOD_URL,
      width: 4,
      height: 3,
    };
    const { stream, history, receive } = launch(storage, T0);
    receive({ ...message(T0 + 1, 'pic'), attachment: image });
    expect(() => history.beat(T0 + 10)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(texts(stream)).toEqual(['pic']);
    // A reload with hasImage and a rejecting `get` still restores the text.
    const second = launch(storage, T0 + 1000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(texts(second.stream)).toEqual(['pic']);
  });

  it('writes nothing after it is stopped', () => {
    const storage = memoryStorage();
    const { history, receive } = launch(storage, T0);
    history.stop();
    receive(message(T0 + 1));
    expect(storage.stored).toBeUndefined();
    expect(storage.alive).toBe(T0);
  });
});

describe('HearthHistory with images', () => {
  const image: ImageAttachment = {
    kind: 'image',
    dataUrl: GOOD_URL,
    width: 4,
    height: 3,
  };
  const imageMessage = (created: number): HearthMessage => ({
    created,
    text: '[image]',
    attachment: image,
    from: ANA,
    received: created,
  });
  const attachments = (stream: HearthStream) => get(stream.messages).map((m) => m.attachment);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('restores a message with its image after a reload', async () => {
    const storage = memoryStorage();
    launch(storage, T0).receive(imageMessage(T0 + 1));
    const second = launch(storage, T0 + 1000);
    // A save before the image is loaded must not forget that there is one.
    second.history.save();
    await settle();
    expect(attachments(second.stream)).toEqual([image]);
    expect(attachments(launch(storage, T0 + 2000).stream)).toEqual([undefined]);
    const fourth = launch(storage, T0 + 3000);
    await settle();
    expect(attachments(fourth.stream)).toEqual([image]);
  });

  it('restores a file offer', () => {
    const storage = memoryStorage();
    const offer: Attachment = {
      kind: 'file',
      fileId: 'f',
      name: 'a.pdf',
      size: 5,
      sha256: 'a'.repeat(64),
    };
    launch(storage, T0).receive({
      created: T0 + 1,
      text: '[file: a.pdf]',
      attachment: offer,
      from: ANA,
      received: T0 + 1,
    });
    expect(attachments(launch(storage, T0 + 1000).stream)).toEqual([offer]);
  });

  it('keeps image data out of the JSON storage', () => {
    const storage = memoryStorage();
    launch(storage, T0).receive(imageMessage(T0 + 1));
    expect(storage.stored!.messages).toHaveLength(1);
    expect(JSON.stringify(storage.stored)).not.toContain('data:');
  });

  it('shows the fallback text when the image is missing from the store', async () => {
    const storage = memoryStorage();
    launch(storage, T0).receive(imageMessage(T0 + 1));
    storage.imageMap.clear();
    const second = launch(storage, T0 + 1000);
    await settle();
    expect(attachments(second.stream)).toEqual([undefined]);
    expect(texts(second.stream)).toEqual(['[image]']);
  });

  it('removes the image when its message expires', async () => {
    const storage = memoryStorage();
    const { history, receive } = launch(storage, T0);
    receive(imageMessage(T0 + 1));
    expect(storage.imageMap.size).toBe(1);
    history.beat(T0 + 2 + DAY_MS);
    await settle();
    expect(storage.imageMap.size).toBe(0);
  });
});

describe('HearthHistory with a damaged store', () => {
  const good = { created: T0 + 1, text: 'good', from: ANA, received: T0 + 1 };
  const file = { kind: 'file', fileId: 'f', name: 'a.pdf', size: 5, sha256: 'a'.repeat(64) };
  const restoreFrom = (stored: unknown) => {
    const storage = memoryStorage();
    storage.stored = stored as StoredHearth;
    return launch(storage, T0 + 5_000);
  };

  it('skips a null message and restores the others', () => {
    const { stream } = restoreFrom({ messages: [null, good], acks: [], cuts: [] });
    expect(texts(stream)).toEqual(['good']);
  });

  it('skips a message with a non-string text, so save keeps working', () => {
    const storage = memoryStorage();
    storage.stored = {
      messages: [{ ...good, created: T0 + 2, text: 5 }, good],
      acks: [],
      cuts: [],
    } as unknown as StoredHearth;
    const { stream, history } = launch(storage, T0 + 5_000);
    expect(texts(stream)).toEqual(['good']);
    history.save();
    expect(storage.stored!.messages.map((m) => m.text)).toEqual(['good']);
  });

  it('skips messages with a bad created, received or from', () => {
    const { stream } = restoreFrom({
      messages: [
        { ...good, created: 1.5 },
        { ...good, created: T0 + 3, received: 'x' },
        { ...good, created: T0 + 4, from: 7 },
        good,
      ],
      acks: [],
      cuts: [],
    });
    expect(texts(stream)).toEqual(['good']);
  });

  it('drops a bad file offer but keeps the message', () => {
    const { stream } = restoreFrom({
      messages: [{ ...good, file: { ...file, sha256: 'nope' } }],
      acks: [],
      cuts: [],
    });
    expect(texts(stream)).toEqual(['good']);
    expect(get(stream.messages)[0].attachment).toBeUndefined();
  });

  it('cleans the name of a stored file offer and refuses an image in the file slot', () => {
    const { stream } = restoreFrom({
      messages: [
        { ...good, file: { ...file, name: '../evil.exe' } },
        { ...good, created: T0 + 2, file: { kind: 'image', dataUrl: GOOD_URL } },
      ],
      acks: [],
      cuts: [],
    });
    const [a, b] = get(stream.messages);
    expect(a.attachment).toEqual({ ...file, name: 'evil.exe' });
    expect(b.attachment).toBeUndefined();
  });

  it('skips a bad cut and keeps the good one', () => {
    const goodCut = { from: T0 - 40 * MINUTE, to: T0 - 20 * MINUTE };
    const { history } = restoreFrom({
      messages: [{ ...good, received: T0 - 60 * MINUTE, created: T0 - 60 * MINUTE }],
      acks: [],
      cuts: [null, { from: 'a', to: 2 }, { from: 5, to: 1 }, { from: NaN, to: 3 }, goodCut],
    });
    expect(get(history.cuts)).toEqual([goodCut]);
  });

  it('skips a bad ack entry and keeps the good one', () => {
    const { stream } = restoreFrom({
      messages: [good],
      acks: [null, [T0 + 1, 'not-a-list'], ['x', [BEN]], [T0 + 1, [BEN, 5]]],
      cuts: [],
    });
    expect(get(stream.acks)[T0 + 1]).toEqual([BEN]);
  });
});

describe('HearthHistory with an image store that returns a malformed image', () => {
  it('leaves the message without an attachment', async () => {
    const storage = memoryStorage();
    const image: ImageAttachment = { kind: 'image', dataUrl: GOOD_URL, width: 4, height: 3 };
    launch(storage, T0).receive({ ...message(T0 + 1, '[image]'), attachment: image });
    storage.images.get = async () =>
      ({ kind: 'image', dataUrl: 'data:image/webp;base64,AAAA', width: 4, height: 3 }) as ImageAttachment;
    const second = launch(storage, T0 + 1000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(get(second.stream.messages)[0].attachment).toBeUndefined();
    expect(texts(second.stream)).toEqual(['[image]']);
  });

  it('does not take a file offer from the image store', async () => {
    const storage = memoryStorage();
    const image: ImageAttachment = { kind: 'image', dataUrl: GOOD_URL, width: 4, height: 3 };
    launch(storage, T0).receive({ ...message(T0 + 1, '[image]'), attachment: image });
    storage.images.get = async () =>
      ({ kind: 'file', fileId: 'f', name: 'a', size: 1, sha256: 'a'.repeat(64) }) as never;
    const second = launch(storage, T0 + 1000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(get(second.stream.messages)[0].attachment).toBeUndefined();
  });
});

describe('HearthStream.addMessage', () => {
  it('tells a new message from one that was sent again', () => {
    const stream = new HearthStream();
    expect(stream.addMessage(message(T0))).toBe(true);
    expect(stream.addMessage(message(T0))).toBe(false);
  });
});

describe('hearthTimeline', () => {
  const shape = (messages: HearthMessage[], cuts: { from: number; to: number }[]) =>
    hearthTimeline(messages, cuts).map((item) =>
      item.type === 'cut'
        ? `cut x${item.cuts.length}`
        : `${item.message.text}${item.beforeCut ? ' (before)' : ''}`,
    );

  it('marks no message when there was no cut', () => {
    expect(shape([message(T0, 'a')], [])).toEqual(['a']);
  });

  it('puts the cut between the messages around it', () => {
    expect(
      shape(
        [message(T0, 'a'), message(T0 + 100 * MINUTE, 'b')],
        [{ from: T0 + 10 * MINUTE, to: T0 + 90 * MINUTE }],
      ),
    ).toEqual(['a (before)', 'cut x1', 'b']);
  });

  it('shows a cut that nothing followed yet', () => {
    expect(shape([message(T0, 'a')], [{ from: T0 + 10 * MINUTE, to: T0 + 90 * MINUTE }])).toEqual([
      'a (before)',
      'cut x1',
    ]);
  });

  it('groups cuts with no message between them', () => {
    const cuts = [
      { from: T0 + 10 * MINUTE, to: T0 + 20 * MINUTE },
      { from: T0 + 30 * MINUTE, to: T0 + 40 * MINUTE },
    ];
    expect(shape([message(T0, 'a'), message(T0 + 100 * MINUTE, 'b')], cuts)).toEqual([
      'a (before)',
      'cut x2',
      'b',
    ]);
  });

  it('puts a message that was sent during the cut but arrived later after it', () => {
    expect(
      shape(
        [message(T0, 'a'), message(T0 + 50 * MINUTE, 'late', T0 + 95 * MINUTE)],
        [{ from: T0 + 10 * MINUTE, to: T0 + 90 * MINUTE }],
      ),
    ).toEqual(['a (before)', 'cut x1', 'late']);
  });

  it('shows no cut that starts and ends in the same minute', () => {
    const minute = new Date(2026, 11, 14, 14, 1).getTime();
    const messages = [message(minute, 'a'), message(minute + 5 * MINUTE, 'b')];
    expect(shape(messages, [{ from: minute + 1_000, to: minute + 59_000 }])).toEqual(['a', 'b']);
    expect(shape(messages, [{ from: minute + 50_000, to: minute + 70_000 }])).toEqual([
      'a (before)',
      'cut x1',
      'b',
    ]);
  });
});

describe('HearthHistory past MAX_STORED_IMAGES (final review A3)', () => {
  const image: ImageAttachment = { kind: 'image', dataUrl: GOOD_URL, width: 4, height: 3 };

  it('writes only the kept images, and an unrelated save writes none', () => {
    const storage = memoryStorage();
    const counts = { put: 0, keepOnly: 0 };
    const { put, keepOnly } = storage.images;
    storage.images.put = (created, img) => {
      counts.put++;
      return put(created, img);
    };
    storage.images.keepOnly = (created) => {
      counts.keepOnly++;
      return keepOnly(created);
    };
    const stream = new HearthStream();
    const history = new HearthHistory(stream, storage, T0);
    counts.put = 0;
    counts.keepOnly = 0;
    for (let i = 0; i < MAX_STORED_IMAGES + 20; i++) {
      stream.addMessage({ created: T0 + i, text: '', attachment: image, from: ANA, received: T0 + i });
    }
    history.save();
    expect(counts.put).toBe(MAX_STORED_IMAGES);
    counts.put = 0;
    counts.keepOnly = 0;
    stream.addAck(T0 + 1, BEN);
    history.save();
    expect(counts).toEqual({ put: 0, keepOnly: 0 });
  });
});

describe('HearthHistory channel', () => {
  it('keeps a channel through save and restore', () => {
    const storage = memoryStorage();
    const first = launch(storage, T0);
    first.receive({ ...message(T0 + 1, 'one'), channel: 'events' });
    const second = launch(storage, T0 + 5_000);
    expect(get(second.stream.messages)[0].channel).toBe('events');
  });

  it('restores a message stored before channels with no channel, in general', () => {
    const storage = memoryStorage();
    storage.stored = {
      messages: [{ created: T0 + 1, text: 'old', from: ANA, received: T0 + 1 }],
      acks: [],
      cuts: [],
    };
    const second = launch(storage, T0 + 5_000);
    const m = get(second.stream.messages)[0];
    expect(m.text).toBe('old');
    expect(m.channel).toBeUndefined();
    expect(channelOf(m)).toBe('general');
  });

  it('drops a stored entry with an invalid channel', () => {
    const storage = memoryStorage();
    storage.stored = {
      messages: [
        { created: T0 + 1, text: 'bad', from: ANA, received: T0 + 1, channel: 'Bad Id' },
        { created: T0 + 2, text: 'good', from: ANA, received: T0 + 2, channel: 'ok' },
      ],
      acks: [],
      cuts: [],
    };
    const second = launch(storage, T0 + 5_000);
    expect(texts(second.stream)).toEqual(['good']);
  });
});

