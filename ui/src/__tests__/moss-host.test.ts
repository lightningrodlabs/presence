import { describe, expect, it } from 'vitest';
import type { RenderInfo, WAL } from '@theweave/api';
import { mossHostView } from '../host/moss-host';

const wal: WAL = { hrl: [new Uint8Array(39), new Uint8Array(39)] };
const NOT_IMPLEMENTED = {
  error: 'This Applet only implements the applet main and asset views.',
};

const appletView = (view: unknown, renderLocation?: string): RenderInfo =>
  ({
    type: 'applet-view',
    view,
    appletClient: {},
    profilesClient: {},
    peerStatusStore: {},
    appletHash: new Uint8Array(39),
    groupProfiles: [],
    groupHash: null,
    renderLocation,
  }) as unknown as RenderInfo;

const ROWS: Array<[name: string, renderInfo: RenderInfo, expected: unknown]> = [
  ['applet-view main', appletView({ type: 'main' }), { type: 'main' }],
  [
    "applet-view asset in 'window'",
    appletView({ type: 'asset', wal }, 'window'),
    { type: 'room', wal, autoEnter: true },
  ],
  [
    'applet-view asset, renderLocation undefined',
    appletView({ type: 'asset', wal }),
    { type: 'room', wal, autoEnter: false },
  ],
  [
    "applet-view asset in 'embedded'",
    appletView({ type: 'asset', wal }, 'embedded'),
    { type: 'room', wal, autoEnter: false },
  ],
  [
    "applet-view asset in 'side'",
    appletView({ type: 'asset', wal }, 'side'),
    { type: 'room', wal, autoEnter: false },
  ],
  [
    "applet-view asset in 'main'",
    appletView({ type: 'asset', wal }, 'main'),
    { type: 'room', wal, autoEnter: false },
  ],
  [
    "applet-view asset with a transcript reveal in 'window' does not auto-enter",
    appletView({ type: 'asset', wal: { ...wal, context: { transcript: 't1', line: 3, query: 'budget' } } }, 'window'),
    {
      type: 'room',
      wal: { ...wal, context: { transcript: 't1', line: 3, query: 'budget' } },
      autoEnter: false,
      transcript: { transcript: 't1', line: 3, query: 'budget' },
    },
  ],
  [
    "applet-view asset with another context in 'window' auto-enters",
    appletView({ type: 'asset', wal: { ...wal, context: { view: 'rendered' } } }, 'window'),
    { type: 'room', wal: { ...wal, context: { view: 'rendered' } }, autoEnter: true },
  ],
  [
    'applet-view creatable',
    appletView({ type: 'creatable', name: 'x' }),
    NOT_IMPLEMENTED,
  ],
  [
    'cross-group-view',
    {
      type: 'cross-group-view',
      view: { type: 'main' },
      applets: new Map(),
    } as unknown as RenderInfo,
    NOT_IMPLEMENTED,
  ],
  [
    'applet-view of a type outside the union',
    appletView({ type: 'future-view' }),
    NOT_IMPLEMENTED,
  ],
];

describe('mossHostView', () => {
  it.each(ROWS)('%s', (_name, renderInfo, expected) => {
    expect(mossHostView(renderInfo)).toEqual(expected);
  });
});
