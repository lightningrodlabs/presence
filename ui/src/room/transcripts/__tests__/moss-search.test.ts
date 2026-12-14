import { describe, expect, it } from 'vitest';
import { decodeHashFromBase64, encodeHashToBase64 } from '@holochain/client';
import { NULL_HASH, type WAL } from '@theweave/api';
import { MemoryTranscriptStore, roomTranscriptKey, type StoredTranscript } from '../store';
import { revealOf } from '../reveal';
import {
  TRANSCRIPT_ICON,
  roomDnaOfKey,
  searchTranscriptAssets,
  transcriptAppletServices,
  transcriptAssetName,
} from '../moss-search';

const DNA = encodeHashToBase64(new Uint8Array([132, 45, 36, ...new Array(36).fill(7)]));

function frame(speaker: string, committedAtMs: number, text: string) {
  return { speaker, transcriber: speaker, seq: 0, tStart: 0, tEnd: 1, committedAtMs, text };
}

function transcript(startedAt: number, text: string, endedAt?: number): StoredTranscript {
  const roomKey = roomTranscriptKey(DNA, 'clone-1');
  return {
    id: `${roomKey}:${startedAt}`,
    roomKey,
    roomName: 'Design',
    startedAt,
    endedAt,
    frames: [frame('alice', startedAt + 10, text), frame('bob', startedAt + 20_000, `more ${text}`)],
    labels: { alice: 'Alice', bob: 'Bob' },
  };
}

describe('revealOf', () => {
  it('reads a transcript reveal from a WAL context', () => {
    expect(revealOf({ transcript: 't' })).toEqual({ transcript: 't' });
    expect(revealOf({ transcript: 't', line: 2 })).toEqual({ transcript: 't', line: 2 });
    expect(revealOf({ transcript: 't', line: 0, query: 'q' })).toEqual({ transcript: 't', line: 0, query: 'q' });
  });

  it('is no reveal for any other shape', () => {
    for (const c of [undefined, null, 'x', { view: 'rendered' }, { transcript: 3 }, { transcript: '' }]) {
      expect(revealOf(c)).toBeUndefined();
    }
  });

  it('drops a bad line or query and keeps the transcript', () => {
    expect(revealOf({ transcript: 't', line: -1, query: 5 })).toEqual({ transcript: 't' });
    expect(revealOf({ transcript: 't', line: 1.5 })).toEqual({ transcript: 't' });
  });
});

describe('roomDnaOfKey', () => {
  it('is the DNA hash part of a room key', () => {
    expect(roomDnaOfKey(roomTranscriptKey(DNA, 'presence'))).toBe(DNA);
  });
});

describe('searchTranscriptAssets', () => {
  const older = transcript(1_000, 'budget review', 50_000);
  const newer = transcript(100_000, 'the budget');
  const none = transcript(200_000, 'unrelated');

  it('gives one dated hit per transcript, most recent first, with the room WAL and the transcript as context', () => {
    const hits = searchTranscriptAssets([older, none, newer], 'budget', { limit: 10, maxMatchesPerHit: 5 });
    expect(hits.map((h) => h.lastModified)).toEqual([120_000, 50_000]);
    const [hit] = hits;
    expect(encodeHashToBase64(hit.wal.hrl[0])).toBe(DNA);
    expect(hit.wal.hrl[1]).toEqual(NULL_HASH);
    expect(hit.wal.context).toEqual({ transcript: newer.id });
    expect(hit.assetInfo.name).toBe(transcriptAssetName(newer));
    expect(hit.matches?.map((m) => m.timestamp)).toEqual([100_010, 120_000]);
    expect(hit.matches?.[1]).toMatchObject({
      snippet: { before: 'more the ', match: 'budget', after: '' },
      label: 'Bob',
      openContext: { transcript: newer.id, line: 1, query: 'budget' },
    });
  });

  it('keeps at most limit hits and maxMatchesPerHit matches, and counts the rest', () => {
    const hits = searchTranscriptAssets([older, newer], 'budget', { limit: 1, maxMatchesPerHit: 1 });
    expect(hits).toHaveLength(1);
    expect(hits[0].matches).toHaveLength(1);
    expect(hits[0].matchCount).toBe(2);
  });

  it('keeps the most recent hits under limit, whatever the list order, and sets matchCount only past matches', () => {
    const hits = searchTranscriptAssets([older, newer], 'budget', { limit: 1, maxMatchesPerHit: 5 });
    expect(hits.map((h) => h.lastModified)).toEqual([120_000]);
    expect(hits[0].matchCount).toBeUndefined();
  });

  it('skips a transcript whose room key is no DNA hash and keeps the other hits', () => {
    const bad = { ...transcript(300_000, 'budget'), roomKey: '%%%#clone', id: 'bad' };
    const hits = searchTranscriptAssets([bad, newer], 'budget', { limit: 10, maxMatchesPerHit: 5 });
    expect(hits.map((h) => h.wal.context)).toEqual([{ transcript: newer.id }]);
  });

  it('leaves matches out when Moss asks for none', () => {
    const [hit] = searchTranscriptAssets([newer], 'budget', { limit: 5, maxMatchesPerHit: 0 });
    expect(hit.matches).toBeUndefined();
    expect(hit.matchCount).toBe(2);
  });

  it('opens a hit WAL as a transcript reveal', () => {
    const [hit] = searchTranscriptAssets([newer], 'budget', { limit: 5, maxMatchesPerHit: 5 });
    expect(revealOf(hit.wal.context)).toEqual({ transcript: newer.id });
    expect(revealOf(hit.matches![1].openContext)).toEqual({ transcript: newer.id, line: 1, query: 'budget' });
  });

  it('names the room and the date', () => {
    expect(transcriptAssetName(newer)).toContain('Design');
    expect(decodeHashFromBase64(DNA)).toHaveLength(39);
  });
});

describe('transcriptAppletServices', () => {
  const store = new MemoryTranscriptStore();
  const t = transcript(100_000, 'the budget');
  const services = transcriptAppletServices(() => store);

  it('searches every stored transcript, for searchAssets and for the legacy search', async () => {
    await store.put(t);
    const hits = await services.searchAssets('budget', { limit: 5, maxMatchesPerHit: 5 });
    expect(hits.map((h) => h.wal.context)).toEqual([{ transcript: t.id }]);
    expect((await services.search('budget')).map((w) => w.context)).toEqual([{ transcript: t.id }]);
  });

  it('names a transcript WAL, and leaves a room WAL or a deleted transcript to the caller', async () => {
    await store.put(t);
    const hrl = [decodeHashFromBase64(DNA), NULL_HASH] as WAL['hrl'];
    expect(await services.assetInfo({ hrl, context: { transcript: t.id, line: 1 } })).toEqual({
      name: transcriptAssetName(t),
      icon_src: TRANSCRIPT_ICON,
    });
    expect(await services.assetInfo({ hrl })).toBeUndefined();
    expect(await services.assetInfo({ hrl, context: { transcript: 'gone' } })).toBeUndefined();
  });
});
