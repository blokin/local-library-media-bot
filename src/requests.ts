import { setTimeout as sleep } from 'node:timers/promises';
import type { SongFetcher } from './fetch/fetcher.js';
import type { MissingSong } from './fetch/types.js';
import type { Library, Track } from './libraries/types.js';
import { findTracks, searchTerms, words } from './match.js';

const DAY_MS = 24 * 60 * 60_000;

/** Counts each person's requests over the last 24 hours. */
export class RequestLimit {
  private readonly used = new Map<string, number[]>();

  constructor(private readonly perDay: number) {}

  take(userId: string, now = Date.now()): boolean {
    const recent = (this.used.get(userId) ?? []).filter((time) => now - time < DAY_MS);
    this.used.set(userId, recent);
    if (recent.length >= this.perDay) return false;
    recent.push(now);
    return true;
  }

  giveBack(userId: string): void {
    this.used.get(userId)?.pop();
  }
}

export async function findSong(libraries: Library[], song: MissingSong): Promise<Track | undefined> {
  const terms = [...new Set([song.title, ...searchTerms(song.title).slice(1, 3)])];
  const { tracks } = await findTracks(libraries, song.title, { terms });
  // Credits differ between databases ("A & B" or just "A"), so one shared name is enough.
  const artist = new Set(words(song.artist));
  return tracks.find((track) => words(track.artist).some((word) => artist.has(word)));
}

/** Fetches a song, then waits until a media server can play it. */
export async function fetchMissing(
  fetcher: SongFetcher,
  libraries: Library[],
  song: MissingSong,
  signal: AbortSignal,
  waits = { pollMs: 3_000, scanMs: 5 * 60_000 },
): Promise<{ track: Track } | { problem: string }> {
  const outcome = await fetcher.fetch(song, signal);
  if ('problem' in outcome) return outcome;

  for (const library of libraries) {
    const track = await library.added?.(outcome.path);
    if (track) {
      // Other servers still learn about the song, but nobody waits for them.
      for (const other of libraries) if (other !== library) void other.rescan().catch(() => undefined);
      return { track };
    }
  }

  await Promise.allSettled(libraries.map((library) => library.rescan()));
  const deadline = Date.now() + waits.scanMs;
  for (;;) {
    const track = await findSong(libraries, song);
    if (track) return { track };
    if (Date.now() > deadline) return { problem: 'it downloaded, but your media server has not picked it up yet' };
    await sleep(waits.pollMs, undefined, { signal });
  }
}
