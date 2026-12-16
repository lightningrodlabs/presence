// Copied from Moss `src/renderer/src/groups/elements/foyer-draft.test.ts` at
// 3ae5522c. Changes: import path; the attachment is an image, because
// `HearthDraft` has no `file` member (same assertions otherwise).
import { describe, expect, it } from 'vitest';
import { giveBack } from '../elements/hearth-draft.js';

const image = { kind: 'image' as const, dataUrl: 'data:a', width: 1, height: 1 };
const other = { kind: 'image' as const, dataUrl: 'data:b', width: 1, height: 1 };

describe('giveBack', () => {
  it('returns an unsent draft to an empty input', () => {
    expect(giveBack({ text: 'hello', image }, { text: '' })).toEqual({ text: 'hello', image });
  });

  it('puts it before what was typed since, and keeps a newer attachment', () => {
    expect(giveBack({ text: 'hello', image }, { text: 'more', image: other })).toEqual({
      text: 'hello\nmore',
      image: other,
    });
    expect(giveBack({ text: '', image }, { text: 'more' })).toEqual({ text: 'more', image });
  });
});
