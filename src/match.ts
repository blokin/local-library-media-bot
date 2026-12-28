import type { Library, Track } from './libraries/types.js';

const SEARCH_LIMIT = 50;
const MAX_TERMS = 6;
const FILLER = new Set(['by', 'the', 'a', 'an', 'and', 'feat', 'ft']);

export function words(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[\p{M}'’`]/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export function meaningful(text: string): string[] {
  const all = words(text);
  const kept = all.filter((word) => !FILLER.has(word));
  return kept.length > 0 ? kept : all;
}

/**
 * Media servers match a song's title only, so "creep radiohead" finds nothing.
 * This lists the parts of the query that could be the title, likeliest first.
 */
export function searchTerms(query: string): string[] {
  const text = query.trim().replace(/\s+/g, ' ');
  const terms = [text];
  const by = /^(.+) by (.+)$/i.exec(text);
  if (by?.[1]) terms.push(by[1]);
  const dash = text.split(/ [-–—] /);
  if (dash.length > 1) terms.push(dash.at(-1)!, dash[0]!);
  const parts = text.split(' ').filter((part) => /[\p{L}\p{N}]/u.test(part));
  for (let size = parts.length - 1; size > 0; size--) {
    terms.push(parts.slice(0, size).join(' '), parts.slice(-size).join(' '));
  }
  const unique = [...new Set(terms.filter(Boolean))];
  // Single words at either end catch titles the longer guesses missed.
  return unique.length <= MAX_TERMS ? unique : [...unique.slice(0, MAX_TERMS - 2), ...unique.slice(-2)];
}

/** 0 when the track does not hold every word asked for; otherwise higher is closer. */
export function score(query: string, track: Track, partial = false): number {
  const wanted = meaningful(query);
  if (wanted.length === 0) return 0;
  const title = meaningful(track.title);
  const all = new Set([...title, ...words(track.title), ...words(track.artist), ...words(track.album)]);
  const found = wanted.every(
    (word, index) =>
      all.has(word) || (partial && index === wanted.length - 1 && [...all].some((other) => other.startsWith(word))),
  );
  if (!found) return 0;
  // Extra title words such as "live" or "remix" that were not asked for lower the score.
  const covered = title.filter((word) => wanted.includes(word)).length;
  if (covered === 0 && !partial) return 0;
  const artistHit = words(track.artist).some((word) => wanted.includes(word)) ? 0.1 : 0;
  return 0.1 + covered / Math.max(title.length, 1) + artistHit;
}

export interface FindResult {
  tracks: Track[];
  /** Libraries that could not be searched, so "not found" is not certain. */
  failed: string[];
}

export async function findTracks(
  libraries: Library[],
  query: string,
  options: { partial?: boolean; terms?: string[] } = {},
): Promise<FindResult> {
  const terms = options.terms ?? searchTerms(query);
  const failed: string[] = [];
  const perLibrary = await Promise.all(
    libraries.map(async (library) => {
      const pages = await Promise.allSettled(terms.map((term) => library.search(term, SEARCH_LIMIT)));
      if (pages.some((page) => page.status === 'rejected')) failed.push(library.name);
      return pages.flatMap((page) => (page.status === 'fulfilled' ? page.value : []));
    }),
  );
  const seen = new Set<string>();
  const ranked = perLibrary
    .flat()
    .filter((track) => {
      const id = `${track.library}:${track.id}`;
      return seen.has(id) ? false : seen.add(id);
    })
    .map((track) => ({ track, score: score(query, track, options.partial) }))
    .filter((entry) => entry.score > 0)
    // The sort is stable, so equal matches keep the library order.
    .sort((a, b) => b.score - a.score);
  return { tracks: ranked.map((entry) => entry.track), failed };
}
