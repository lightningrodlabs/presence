// Copied from Moss `src/renderer/src/groups/elements/foyer-text.test.ts` at
// 3ae5522c. Changes: foyerMessageHtml -> hearthMessageParts, which returns
// parts (text, link, line break) for Lit to render as text nodes and
// elements, never an HTML string. Each Moss case keeps its input, and its
// expected HTML string is written as the parts that render to the same
// document: an escaped character is a character of a text part, and a link
// is a link part whose href and text are what the HTML attribute and text
// decode to.
import { describe, expect, it } from 'vitest';

import { hearthMessageParts, isOpenableLink } from '../elements/hearth-text.js';

const link = (href: string) => ({ kind: 'link', href, text: href });

describe('isOpenableLink (final review C2)', () => {
  it.each([
    ['https://example.org/x', true],
    ['http://example.org', true],
    ['HTTPS://EXAMPLE.ORG', true],
    ['ftp://example.org', false],
    ['weave-0.15://hrl/abc', false],
    ['file:///etc/passwd', false],
    ['javascript:alert(1)', false],
    ['data:text/html,x', false],
  ])('%s -> %s', (href, expected) => {
    expect(isOpenableLink(href)).toBe(expected);
  });
});

describe('hearthMessageParts', () => {
  it('escapes HTML', () => {
    expect(hearthMessageParts('<b>&</b>')).toEqual([{ kind: 'text', text: '<b>&</b>' }]);
  });

  it('links URLs', () => {
    expect(hearthMessageParts('see https://example.org/x now')).toEqual([
      { kind: 'text', text: 'see ' },
      link('https://example.org/x'),
      { kind: 'text', text: ' now' },
    ]);
  });

  it('shortens weave WAL links to the weave scheme', () => {
    expect(hearthMessageParts('https://theweave.social/wal?weave-0.15://hrl/abc')).toEqual([
      link('weave-0.15://hrl/abc'),
    ]);
  });

  it('keeps line breaks, including after a link', () => {
    expect(hearthMessageParts('one\ntwo')).toEqual([
      { kind: 'text', text: 'one' },
      { kind: 'break' },
      { kind: 'text', text: 'two' },
    ]);
    expect(hearthMessageParts('https://a.b/c\nnext')).toEqual([
      link('https://a.b/c'),
      { kind: 'break' },
      { kind: 'text', text: 'next' },
    ]);
  });

  it('keeps a link from adding attributes to its element', () => {
    // The whole run is one href value: Lit sets it as one attribute value.
    expect(hearthMessageParts('http://x"onmouseover="alert(1)')).toEqual([
      link('http://x"onmouseover="alert(1)'),
    ]);
  });

  it('does not link a script', () => {
    expect(hearthMessageParts('javascript://%0aalert(1)')).toEqual([
      { kind: 'text', text: 'javascript://%0aalert(1)' },
    ]);
  });

  it('keeps a CRLF line break and drops nothing at the edges', () => {
    expect(hearthMessageParts('a\r\n\nb')).toEqual([
      { kind: 'text', text: 'a' },
      { kind: 'break' },
      { kind: 'break' },
      { kind: 'text', text: 'b' },
    ]);
    expect(hearthMessageParts('')).toEqual([]);
  });
});

describe('hearthMessageParts with names', () => {
  it('splits a whole @nickname out of text and keeps the rest', () => {
    expect(
      hearthMessageParts('hi @Ann, see https://x.org @Anna', [{ nickname: 'Ann', me: true }]),
    ).toEqual([
      { kind: 'text', text: 'hi ' },
      { kind: 'mention', text: '@Ann', me: true },
      { kind: 'text', text: ', see ' },
      { kind: 'link', href: 'https://x.org', text: 'https://x.org' },
      { kind: 'text', text: ' @Anna' },
    ]);
  });

  it('without names the parts are as before', () => {
    expect(hearthMessageParts('hi @Ann')).toEqual([{ kind: 'text', text: 'hi @Ann' }]);
  });
});

