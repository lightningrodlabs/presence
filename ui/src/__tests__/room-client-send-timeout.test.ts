/**
 * `RoomClient.sendMessage` is the ONE caller of `sendDirectSignal`. It
 * passes `DIRECT_SIGNAL_SEND_TIMEOUT_MS`, so a busy conductor holds an
 * awaited send for that long and not for the client's 60 s default
 * (2026-12-09 field log).
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentPubKey, AppClient, CellId } from '@holochain/client';
import { RoomClient } from '../room/room-client';
import { DIRECT_SIGNAL_SEND_TIMEOUT_MS, decodeDirectSignal } from '../direct-signal';

const dnaHash = new Uint8Array(39).fill(7);
const me = new Uint8Array(39).fill(1) as AgentPubKey;
const peer = new Uint8Array(39).fill(2) as AgentPubKey;
const cellId: CellId = [dnaHash, me];

function makeClient() {
  const sendDirectSignal = vi.fn(async () => undefined);
  const client = {
    installedAppId: 'presence-test',
    myPubKey: me,
    appInfo: async () => ({
      cell_info: { presence: [{ type: 'provisioned', value: { cell_id: cellId } }] },
    }),
    on: () => () => {},
    sendDirectSignal,
  } as unknown as AppClient;
  return { client, sendDirectSignal };
}

describe('RoomClient.sendMessage', () => {
  it('passes the named send timeout to sendDirectSignal', async () => {
    const { client, sendDirectSignal } = makeClient();
    await new RoomClient(client, 'presence').sendMessage([peer], 'PingUi', '{"t0":1}');

    expect(sendDirectSignal).toHaveBeenCalledTimes(1);
    const [args, timeout] = sendDirectSignal.mock.calls[0] as unknown as [
      { dna_hash: Uint8Array; agents: AgentPubKey[]; signal: Uint8Array },
      number,
    ];
    expect(timeout).toBe(DIRECT_SIGNAL_SEND_TIMEOUT_MS);
    expect(args.agents).toEqual([peer]);
    expect(decodeDirectSignal(args.signal)).toMatchObject({ ok: true });
  });

  it('the timeout is well under the client default and above a slow accept', () => {
    // Field: a healthy conductor accepts in a few ms; the stalls held 60 s.
    expect(DIRECT_SIGNAL_SEND_TIMEOUT_MS).toBeGreaterThanOrEqual(2_000);
    expect(DIRECT_SIGNAL_SEND_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it('sends nothing to an empty recipient list', async () => {
    const { client, sendDirectSignal } = makeClient();
    await new RoomClient(client, 'presence').sendMessage([], 'PingUi');
    expect(sendDirectSignal).not.toHaveBeenCalled();
  });
});
