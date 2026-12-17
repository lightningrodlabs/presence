/**
 * `teeSendTimings` (spec 2026-12-14, D7): one send-timing writer, the
 * voice carrier, feeds the rate policies of two filmstrip carriers. Each
 * filmstrip carrier drains its own record; a tee only writes.
 */
import { describe, expect, it } from 'vitest';
import { SendTimings, teeSendTimings } from '../send-timing.js';

describe('teeSendTimings', () => {
  it('a send is recorded in every record', async () => {
    const a = new SendTimings(), b = new SendTimings();
    await teeSendTimings(a, b).timeSend('voice', 10, () => 0, Promise.resolve());
    expect(a.drain().voice).toHaveLength(1);
    expect(b.drain().voice).toHaveLength(1);
  });

  it('a rejected send is recorded in every record too', async () => {
    const a = new SendTimings(), b = new SendTimings();
    await teeSendTimings(a, b).timeSend('filmstrip', 10, () => 0, Promise.reject(new Error('x')));
    expect(a.drain().filmstrip).toHaveLength(1);
    expect(b.drain().filmstrip).toHaveLength(1);
  });

  it('a part of a chunked clip keeps its part info in every record', async () => {
    const a = new SendTimings(), b = new SendTimings();
    const part = { clipBytes: 30, last: true };
    await teeSendTimings(a, b).timeSend('filmstrip', 10, () => 0, Promise.resolve(), part);
    expect(a.drain().filmstrip[0].part).toEqual(part);
    expect(b.drain().filmstrip[0].part).toEqual(part);
  });

  it('drain throws', () => {
    expect(() => teeSendTimings(new SendTimings()).drain()).toThrow(/write-only/);
  });

  it('negative control: a plain record drained by one reader is empty for the next', async () => {
    const shared = new SendTimings();
    await shared.timeSend('voice', 10, () => 0, Promise.resolve());
    expect(shared.drain().voice).toHaveLength(1); // the camera carrier's window
    expect(shared.drain().voice).toHaveLength(0); // the screen carrier's window sees nothing
  });
});
