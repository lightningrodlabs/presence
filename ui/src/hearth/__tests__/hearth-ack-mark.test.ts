import { describe, expect, it } from 'vitest';
import { decideAckMark } from '../hearth-ack-mark.js';

const ANA = 'uhCAkana';
const BEN = 'uhCAkben';
const CAT = 'uhCAkcat';

describe('decideAckMark', () => {
  it.each([
    ['nobody confirmed', [], [ANA, BEN], { marks: 0, reason: 'unconfirmed' }],
    ['nobody confirmed, nobody reachable', [], [], { marks: 0, reason: 'unconfirmed' }],
    ['some reachable peers confirmed', [ANA], [ANA, BEN], { marks: 1, reason: 'some-confirmed' }],
    ['every reachable peer confirmed', [ANA, BEN], [ANA, BEN], { marks: 2, reason: 'all-reachable-confirmed' }],
    ['every reachable peer confirmed, and one who left', [ANA, CAT], [ANA], { marks: 2, reason: 'all-reachable-confirmed' }],
    ['only a peer who left confirmed', [CAT], [ANA], { marks: 1, reason: 'some-confirmed' }],
    ['confirmed, nobody reachable now', [ANA], [], { marks: 1, reason: 'some-confirmed' }],
  ] as const)('%s', (_name, confirmed, reachable, expected) => {
    expect(decideAckMark({ confirmed: [...confirmed], reachable: [...reachable] })).toEqual(expected);
  });
});
