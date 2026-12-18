/** The design's avatar set (Style-sheet-2, section 1), as token names. */
export const AVATAR_TOKENS = [
  '--av-sage',
  '--av-blue',
  '--av-amber',
  '--av-plum',
  '--av-rust',
  '--av-teal',
  '--av-slate',
] as const;

export type AvatarToken = (typeof AVATAR_TOKENS)[number];

/** One avatar colour per key, the same on every screen (FNV-1a over the key). */
export function avatarColor(key: string): AvatarToken {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return AVATAR_TOKENS[(h >>> 0) % AVATAR_TOKENS.length];
}

/** The first letters of the first and last words, upper case. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  const first = [...words[0]][0] ?? '';
  const last = words.length > 1 ? ([...words[words.length - 1]][0] ?? '') : '';
  return (first + last).toUpperCase();
}
