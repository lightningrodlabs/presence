/**
 * The TURN relay state is a property of a pair, so it renders in the
 * connection-details overlay (`agent-connection-status-icon`, fed by
 * `decidePairRelay`), never in a tile's module icon list. Source pins:
 * the 2026-12-03 field report found it as a tile icon on one side only.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) => readFileSync(resolve(__dirname, '..', rel), 'utf8');

describe('relay indicator placement', () => {
  it('the conversation module adds no relay icon to the tile', () => {
    const src = read('room/modules/conversation.ts');
    expect(src).not.toContain('mdiTransitConnectionVariant');
    expect(src).not.toMatch(/conn\.relayed/);
  });

  it('room-view reads no slot relay flag directly; the overlay passes the pair answer', () => {
    const src = read('room/room-view.ts');
    expect(src).not.toMatch(/conn\??\.relayed/);
    expect(src).toContain('.relay=${relay}');
    expect(src.match(/decidePairRelay\(relayReports\(/g)?.length).toBe(2);
    // Orientation is relayReportsFor's (table-pinned in peer-link-policy.test.ts),
    // not hand-built at a render site.
    expect(src).not.toMatch(/peerLinks\?\.\[myPubKeyB64\]/);
  });

  it('the overlay element renders the relay marker', () => {
    const src = read('room/elements/agent-connection-status-icon.ts');
    expect(src).toContain('mdiTransitConnectionVariant');
    expect(src).toMatch(/this\.relay\?\.relayed\s*\?/);
    // Not gated on the track icons: the marker shows whenever the pair is relayed.
    expect(src).toContain('showTrackIcons || this.relay?.relayed');
  });
});

describe('agent-connection-status-icon has one tooltip', () => {
  it('no marker nests a tooltip inside the element tooltip (a nested one opened a second tooltip on hover)', () => {
    const src = read('room/elements/agent-connection-status-icon.ts');
    expect(src.match(/<sl-tooltip/g)?.length).toBe(1);
    // Each marker's meaning is in the one tooltip text instead.
    expect(src).toContain('lastSeenBucketToText(this._effectiveLastSeenBucket())');
    expect(src).toContain('describePairRelay(this.relay');
  });
});
