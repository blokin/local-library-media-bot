import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { ServiceError } from '../http.js';
import { meaningful, words } from '../match.js';
import { probe } from '../probe.js';
import type { AudioSource, Library, Track } from './types.js';

const AUDIO = new Set([
  '.flac', '.mp3', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.wma', '.aif', '.aiff', '.wv', '.ape',
]);
const RESCAN_MS = 6 * 60 * 60_000;
const SAVE_EVERY = 2_000;
const PROBES_AT_ONCE = 4;
const INDEX_VERSION = 1;

interface Entry {
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  size: number;
  modified: number;
}

interface Indexed {
  path: string;
  entry: Entry;
  /** Words of the title, artist and album, each with a space in front. */
  text: string;
}

export interface FolderStatus {
  songs: number;
  scanning: boolean;
  problem?: string;
}

/** Fills missing tags from names such as `Artist/Album/03 - Title.flac`. */
export function nameFromPath(path: string): { title: string; artist: string; album: string } {
  const folders = dirname(path).split(sep).filter((part) => part && part !== '.');
  const name = basename(path, extname(path)).replaceAll('_', ' ');
  const plain = name.replace(/^\d{1,3}(?:[-.]\d{1,3})?(?:\s*[-.]\s*|\s+)(?=\S)/, '');
  const parts = plain.split(' - ');
  return {
    title: parts.at(-1)!.trim() || name,
    artist: (parts.length > 1 ? parts[0]! : folders[0] ?? '').trim() || 'Unknown artist',
    album: folders.length > 1 ? folders.at(-1)! : '',
  };
}

/** Plays from a folder of music, found by an index of its tags. */
export class FolderLibrary implements Library {
  readonly key = 'folder';
  readonly name = 'Music folder';
  private readonly songs = new Map<string, Indexed>();
  private timer?: NodeJS.Timeout;
  private scan?: Promise<void>;
  private stopped = false;
  private problem?: string;

  constructor(
    readonly root: string,
    private readonly indexFile: string,
  ) {}

  /** Loads the saved index, then brings it up to date in the background. */
  async start(): Promise<void> {
    await this.load();
    void this.rescan();
    this.timer = setInterval(() => void this.rescan(), RESCAN_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.scan;
  }

  get status(): FolderStatus {
    return { songs: this.songs.size, scanning: this.scan !== undefined, problem: this.problem };
  }

  async test(): Promise<string> {
    await readdir(this.root).catch(() => {
      throw new ServiceError(`The music folder ${this.root} is missing or cannot be read`);
    });
    return `Songs found: ${this.songs.size}`;
  }

  private id(path: string): string {
    return createHash('sha256').update(path).digest('hex').slice(0, 32);
  }

  private put(path: string, entry: Entry): Track {
    const id = this.id(path);
    const text = words(`${entry.title} ${entry.artist} ${entry.album}`).map((word) => ` ${word}`).join('');
    this.songs.set(id, { path, entry, text });
    return this.track(id, entry);
  }

  private track(id: string, { title, artist, album, durationMs }: Entry): Track {
    return { library: this.key, id, title, artist, album, durationMs };
  }

  async search(term: string, limit: number): Promise<Track[]> {
    const wanted = meaningful(term);
    if (wanted.length === 0) return [];
    const asked = wanted.join(' ');
    const exact: Track[] = [];
    const others: Track[] = [];
    for (const [id, { entry, text }] of this.songs) {
      // Matching starts of words lets suggestions appear while someone is typing.
      if (!wanted.every((word) => text.includes(` ${word}`))) continue;
      const list = meaningful(entry.title).join(' ') === asked ? exact : others;
      if (list.length < limit) list.push(this.track(id, entry));
    }
    return [...exact, ...others].slice(0, limit);
  }

  async source(track: Track): Promise<AudioSource> {
    const path = this.songs.get(track.id)?.path;
    const file = path && join(this.root, path);
    if (!file || !(await stat(file).catch(() => undefined))?.isFile()) {
      throw new ServiceError('that file is no longer in the music folder');
    }
    return { file };
  }

  /** Puts one new file in the index straight away. */
  async added(file: string): Promise<Track | undefined> {
    const path = relative(this.root, file);
    if (path.startsWith('..')) return undefined;
    const info = await stat(file).catch(() => undefined);
    const entry = info && (await this.read(path, info.size, info.mtimeMs));
    if (!entry) return undefined;
    const track = this.put(path, entry);
    await this.save();
    return track;
  }

  private async read(path: string, size: number, modified: number): Promise<Entry | undefined> {
    const tags = await probe(join(this.root, path));
    if (!tags) return undefined;
    const named = nameFromPath(path);
    return {
      title: tags.title || named.title,
      artist: tags.artist || named.artist,
      album: tags.album || named.album,
      durationMs: tags.durationMs,
      size,
      modified,
    };
  }

  /** Joins a scan that is already running. */
  rescan(): Promise<void> {
    this.scan ??= this.scanOnce()
      .catch((error: unknown) => {
        this.problem = 'The last scan did not finish. See the app log';
        console.error('Music folder scan failed:', error);
      })
      .finally(() => {
        this.scan = undefined;
      });
    return this.scan;
  }

  private async scanOnce(): Promise<void> {
    const before = new Set(this.songs.keys());
    const found = new Set<string>();
    const unreadable: string[] = [];
    let changed = 0;

    const check = async (path: string) => {
      const info = await stat(join(this.root, path)).catch(() => undefined);
      if (!info) return;
      const id = this.id(path);
      const known = this.songs.get(id)?.entry;
      if (known && known.size === info.size && known.modified === info.mtimeMs) {
        found.add(id);
        return;
      }
      const entry = await this.read(path, info.size, info.mtimeMs);
      if (!entry) return;
      this.put(path, entry);
      found.add(id);
      if (++changed % SAVE_EVERY === 0) await this.save();
    };

    const files = this.walk('', unreadable);
    const workers = Array.from({ length: PROBES_AT_ONCE }, async () => {
      for (let next = await files.next(); !next.done && !this.stopped; next = await files.next()) await check(next.value);
    });
    await Promise.all(workers);
    if (this.stopped) return this.save();

    // A folder that could not be read, such as an unmounted disk, does not mean its songs are gone.
    if (unreadable.includes('')) {
      this.problem = `The music folder ${this.root} is missing or cannot be read`;
      return;
    }
    this.problem = unreadable.length > 0 ? `${unreadable.length} folders could not be read` : undefined;
    for (const id of before) {
      const path = this.songs.get(id)?.path;
      if (found.has(id) || !path || unreadable.some((folder) => path.startsWith(folder + sep))) continue;
      this.songs.delete(id);
      changed++;
    }
    if (changed > 0) await this.save();
    console.log(`Music folder: ${this.songs.size} songs`);
  }

  private async *walk(folder: string, unreadable: string[]): AsyncGenerator<string> {
    let entries: Dirent[];
    try {
      entries = await readdir(join(this.root, folder), { withFileTypes: true });
    } catch {
      unreadable.push(folder);
      return;
    }
    for (const entry of entries) {
      // Dot files include songs that are still being written.
      if (entry.name.startsWith('.')) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) yield* this.walk(path, unreadable);
      else if (entry.isFile() && AUDIO.has(extname(entry.name).toLowerCase())) yield path;
    }
  }

  private async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.indexFile, 'utf8')) as {
        version: number;
        root: string;
        songs: Record<string, Entry>;
      };
      if (saved.version !== INDEX_VERSION || saved.root !== this.root) return;
      for (const [path, entry] of Object.entries(saved.songs)) this.put(path, entry);
    } catch {
      // No index yet, or a damaged one. The scan makes a new one.
    }
  }

  private saving: Promise<void> = Promise.resolve();

  private save(): Promise<void> {
    this.saving = this.saving.then(async () => {
      const songs = Object.fromEntries([...this.songs.values()].map(({ path, entry }) => [path, entry]));
      const temporary = `${this.indexFile}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: INDEX_VERSION, root: this.root, songs }));
        await rename(temporary, this.indexFile);
      } catch (error) {
        // Playing still works. Only the next start is slower.
        console.error('The music index could not be saved:', error);
      }
    });
    return this.saving;
  }
}
