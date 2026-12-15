import { describe, expect, it } from 'vitest';
import { FakeKeyValueStore } from '../../store-deps.testing.js';
import {
  HEARTH_ENABLED_IN_MOSS_KEY,
  hearthEnabled,
  setHearthEnabledInMoss,
} from '../hearth-enabled.js';

function storeWith(value?: string) {
  const store = new FakeKeyValueStore();
  if (value !== undefined) store.setItem(HEARTH_ENABLED_IN_MOSS_KEY, value);
  return store;
}

describe('hearthEnabled', () => {
  it.each([
    ['standalone', undefined, { enabled: true, reason: 'standalone' }],
    ['standalone', 'false', { enabled: true, reason: 'standalone' }],
    ['moss', undefined, { enabled: false, reason: 'moss-default-off' }],
    ['moss', 'true', { enabled: true, reason: 'moss-switch-on' }],
    ['moss', 'false', { enabled: false, reason: 'moss-default-off' }],
    ['moss', 'yes', { enabled: false, reason: 'moss-default-off' }],
  ] as const)('%s with stored %s', (kind, stored, expected) => {
    expect(hearthEnabled(kind, storeWith(stored))).toEqual(expected);
  });

  it('a store that throws on read is the Moss default', () => {
    const store = storeWith('true');
    store.getItem = () => {
      throw new Error('denied');
    };
    expect(hearthEnabled('moss', store)).toEqual({ enabled: false, reason: 'moss-default-off' });
  });

  it('setHearthEnabledInMoss writes what hearthEnabled reads', () => {
    const store = storeWith();
    setHearthEnabledInMoss(store, true);
    expect(hearthEnabled('moss', store).enabled).toBe(true);
    setHearthEnabledInMoss(store, false);
    expect(hearthEnabled('moss', store).enabled).toBe(false);
  });
});
