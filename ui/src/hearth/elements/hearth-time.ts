// Adapted from Moss `src/renderer/src/groups/elements/foyer-time.ts` at
// 3ae5522c. Changes: foyerTime -> hearthTime; `now` is required (Moss
// defaulted it to the wall clock), so this file reads no clock. `new Date(time)`
// formats a given time; it is not a clock read.

/**
 * A clock time, with the weekday when it is not on the same day as `now`, and
 * with the date when it is a week or more ago.
 */
export function hearthTime(time: number, now: number, locale?: string): string {
  const date = new Date(time);
  const today = new Date(now);
  const sameDay = date.toDateString() === today.toDateString();
  const clock: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
  if (sameDay) return date.toLocaleTimeString(locale, clock);
  const weekStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
  const day: Intl.DateTimeFormatOptions =
    date < weekStart ? { month: 'short', day: 'numeric' } : { weekday: 'short' };
  return date.toLocaleString(locale, { ...day, ...clock });
}
