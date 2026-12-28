import { setTimeout as sleep } from 'node:timers/promises';
import { ServiceError, endpoint, requestJson } from '../http.js';
import { meaningful, words } from '../match.js';
import type { MissingSong } from './types.js';

/** MusicBrainz allows one request a second. */
const GAP_MS = 1_100;
const TRIES = 3;
const VERSIONS = ['live', 'remix', 'instrumental', 'acapella', 'karaoke', 'demo', 'acoustic', 'cover', 'rehearsals'];

interface Recording {
  id: string;
  title: string;
  length?: number | null;
  video?: boolean | null;
  disambiguation?: string;
  'artist-credit'?: { name: string; joinphrase?: string }[];
  releases?: {
    title: string;
    status?: string;
    date?: string | null;
    'release-group'?: { title?: string; 'primary-type'?: string; 'secondary-types'?: string[] | null };
  }[];
}

/** Every word must appear in the title or the artist, in any order. */
export function luceneQuery(text: string): string {
  const asked = meaningful(text);
  if (asked.length === 0) return '';
  const terms = asked.map((word) => `(recording:"${word}" OR artist:"${word}")`);
  terms.push('status:official', 'video:false');
  // Famous songs have hundreds of concert recordings, which would crowd out the studio one.
  if (!asked.includes('live')) terms.push('NOT comment:live');
  return terms.join(' AND ');
}

function toSong(recording: Recording): { song: MissingSong; score: number } | undefined {
  const credit = recording['artist-credit'] ?? [];
  const artist = credit.map((part) => part.name + (part.joinphrase ?? '')).join('');
  const releases = (recording.releases ?? []).filter((release) => release.status === 'Official');
  if (!artist || recording.video || releases.length === 0) return undefined;

  const groups = new Map<string, { title: string; year: string; single: boolean; plain: boolean; count: number }>();
  for (const release of releases) {
    const group = release['release-group'];
    const title = group?.title || release.title;
    const year = /^\d{4}/.exec(release.date ?? '')?.[0] ?? '';
    const entry = groups.get(title);
    if (entry) {
      entry.count++;
      if (year && (!entry.year || year < entry.year)) entry.year = year;
      continue;
    }
    groups.set(title, {
      title,
      year,
      single: group?.['primary-type'] === 'Single',
      plain: !group?.['secondary-types']?.length,
      count: 1,
    });
  }
  // Studio releases first, then the ones with the most editions.
  const ranked = [...groups.values()].sort((a, b) => Number(b.plain) - Number(a.plain) || b.count - a.count);
  const home = ranked.find((group) => group.plain && !group.single) ?? ranked[0]!;
  return {
    song: {
      recordingId: recording.id,
      title: recording.title,
      artist,
      album: home.title,
      year: home.year,
      durationMs: recording.length ?? undefined,
      releases: ranked.slice(0, 4).map((group) => group.title),
    },
    // The well-known recording is the one on the most releases.
    score: ranked.reduce((sum, group) => sum + (group.plain ? group.count : group.count / 10), 0),
  };
}

export function rankRecordings(query: string, recordings: Recording[]): MissingSong[] {
  const asked = new Set(words(query));
  const wanted = (word: string) => asked.has(word);
  const found = recordings.flatMap((recording) => {
    const notes = words(`${recording.title} ${recording.disambiguation ?? ''}`);
    if (VERSIONS.some((version) => notes.includes(version) && !wanted(version))) return [];
    // In a note, "mix" only names the stereo or mono master. In a title it is another version.
    if (words(recording.title).includes('mix') && !wanted('mix')) return [];
    const entry = toSong(recording);
    if (!entry) return [];
    const title = meaningful(entry.song.title);
    // A title made only of the words asked for beats one with extras, such as a cover naming the original artist.
    const exact = title.every(wanted) && words(entry.song.artist).some(wanted);
    return [{ ...entry, score: entry.score + (exact ? 1_000 : 0) }];
  });
  const seen = new Set<string>();
  return found
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.song)
    .filter((song) => {
      const key = `${words(song.title).join(' ')}|${words(song.artist).join(' ')}`;
      return seen.has(key) ? false : seen.add(key);
    });
}

export class MusicBrainz {
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly baseUrl = 'https://musicbrainz.org/ws/2',
    private readonly gapMs = GAP_MS,
  ) {}

  /** Runs calls one at a time with a gap between them. */
  private queued<T>(work: () => Promise<T>): Promise<T> {
    const result = this.last.then(work);
    this.last = result.catch(() => undefined).then(() => sleep(this.gapMs));
    return result;
  }

  async search(query: string): Promise<MissingSong[]> {
    const lucene = luceneQuery(query);
    if (!lucene) return [];
    for (let attempt = 1; ; attempt++) {
      try {
        const body = await this.queued(() =>
          requestJson<{ recordings?: Recording[] }>(
            endpoint(this.baseUrl, '/recording', { query: lucene, fmt: 'json', limit: '100' }),
            { service: 'MusicBrainz', headers: { 'User-Agent': 'local-library-media-bot/0.3.0' }, timeoutMs: 15_000 },
          ),
        );
        return rankRecordings(query, body.recordings ?? []);
      } catch (error) {
        const busy = error instanceof ServiceError && (error.status === 503 || error.status === undefined);
        if (!busy) throw error;
        if (attempt === TRIES) throw new ServiceError('The song database is busy right now. Try again in a minute');
      }
    }
  }
}
