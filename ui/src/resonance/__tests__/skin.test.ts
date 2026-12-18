import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decideTheme, readAppearance, readSkin } from '../skin';
import type { KeyValueStore } from '../../store-deps';

function store(entries: Record<string, string> = {}): KeyValueStore {
  const m = new Map(Object.entries(entries));
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
  };
}

describe('readSkin', () => {
  it('is classic for an empty store, for "Resonance" and for "1"', () => {
    expect(readSkin(store())).toBe('classic');
    expect(readSkin(store({ 'presence:skin': 'Resonance' }))).toBe('classic');
    expect(readSkin(store({ 'presence:skin': '1' }))).toBe('classic');
  });
  it('is resonance for "resonance"', () => {
    expect(readSkin(store({ 'presence:skin': 'resonance' }))).toBe('resonance');
  });
});

describe('decideTheme', () => {
  it('follows the device for system and the setting otherwise', () => {
    expect(decideTheme('system', true)).toBe('dark');
    expect(decideTheme('system', false)).toBe('light');
    expect(decideTheme('dark', false)).toBe('dark');
    expect(decideTheme('light', true)).toBe('light');
  });
});

describe('readAppearance', () => {
  it('reads known values and falls back to system', () => {
    expect(readAppearance(store({ 'presence:appearance': 'bogus' }))).toBe('system');
    expect(readAppearance(store())).toBe('system');
    expect(readAppearance(store({ 'presence:appearance': 'dark' }))).toBe('dark');
    expect(readAppearance(store({ 'presence:appearance': 'light' }))).toBe('light');
  });
});

describe('tokens source pin', () => {
  const src = readFileSync(resolve(__dirname, '../tokens.ts'), 'utf8');
  it('carries the corrected amber and both accents', () => {
    expect(src).toContain('--av-amber: #94621a');
    expect(src).toContain('--accent: #a8c69a');
    expect(src).toContain('--accent: #4e6b3a');
  });
});
