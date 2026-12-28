import { meaningful, words } from '../match.js';
import type { MissingSong, Release } from './types.js';

export type Quality = 'lossless' | 'small';

const MB = 1024 * 1024;
const MAX_BYTES = 3 * 1024 * MB;
/** Lossless audio is about 7 MB a minute. Anything far below 96 kbps is not the song. */
const LOSSLESS_PER_MS = (7 * MB) / 60_000;
const SMALLEST_PER_MS = 12;
/** Words that mean the release is something else, unless the song's own names hold them. */
const UNWANTED = [
  'live', 'karaoke', 'instrumental', 'instrumentals', 'tribute', 'remix', 'remixes', 'acapella', 'cover', 'covers',
  'discography', 'dvd', 'bluray', 'mdvdr', 'mbluray', 'x264', 'x265', 'h264', '1080p', '720p', '2160p', 'epub', 'flac24',
];
const LOSSLESS = ['flac', 'alac', 'lossless', 'wav'];

/** The artist without guests, since releases are posted under the main name. */
export function mainArtist(artist: string): string {
  return artist.split(/\s+(?:feat\.?|ft\.?|featuring|with|x)\s+|\s*[,;]\s+|\s+&\s+/i)[0]!.trim() || artist;
}

const holds = (title: Set<string>, text: string) => {
  const wanted = meaningful(text);
  return wanted.length > 0 && wanted.every((word) => title.has(word));
};

export function searchQueries(song: MissingSong): string[] {
  const artist = words(mainArtist(song.artist)).join(' ');
  const names = [song.title, ...song.releases].map((name) => `${artist} ${words(name).join(' ')}`);
  return [...new Set(names)].slice(0, 3);
}

/** Drops releases that cannot hold the song and puts the best first. */
export function rankReleases(song: MissingSong, releases: Release[], quality: Quality): Release[] {
  const own = new Set(words([song.title, song.artist, ...song.releases].join(' ')));
  const seen = new Set<string>();
  const kept = releases.flatMap((release) => {
    const title = new Set(words(release.title));
    const key = `${[...title].join(' ')}|${Math.round(release.size / MB)}`;
    if (seen.has(key)) return [];
    seen.add(key);

    if (!holds(title, mainArtist(song.artist))) return [];
    if (UNWANTED.some((word) => title.has(word) && !own.has(word))) return [];
    if (release.size > MAX_BYTES) return [];
    if (song.durationMs && release.size < song.durationMs * SMALLEST_PER_MS) return [];
    const bySong = holds(title, song.title);
    const byAlbum = song.releases.some((name) => holds(title, name));
    if (!bySong && !byAlbum) return [];

    // A post of the song alone is the size of one song, whatever its title says.
    const single = bySong && release.size < (song.durationMs ?? 300_000) * LOSSLESS_PER_MS * 4;
    const lossless = LOSSLESS.some((word) => title.has(word));
    const score = (single ? 4 : 0) + (lossless === (quality === 'lossless') ? 2 : 0) + (byAlbum ? 1 : 0);
    return [{ release, score }];
  });
  return kept.sort((a, b) => b.score - a.score || a.release.size - b.release.size).map((entry) => entry.release);
}
