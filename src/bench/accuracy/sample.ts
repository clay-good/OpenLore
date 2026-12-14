/**
 * Seeded sampling for the accuracy checks (change: gate-releases-on-agent-outcomes, task 1.2).
 *
 * Items are ordered by a seeded hash of their id, so two indexes of the same source pick the same
 * functions wherever their ids match, even when one index holds functions the other does not.
 */

/** A seeded 32-bit hash of `id` (FNV-1a, then a final mix). */
export function seededRank(seed: number, id: string): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d) >>> 0; h ^= h >>> 12;
  return h >>> 0;
}

/** `items` in seeded order (ties broken by id), so a prefix of any length is a fixed sample. */
export function seededOrder<T>(items: readonly T[], idOf: (item: T) => string, seed: number): T[] {
  return items
    .map(item => ({ item, id: idOf(item), r: seededRank(seed, idOf(item)) }))
    .sort((a, b) => a.r - b.r || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(x => x.item);
}
