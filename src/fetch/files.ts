import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, link, lstat, mkdir, readdir, realpath, rm, stat, unlink } from 'node:fs/promises';
import { basename, extname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { ServiceError } from '../http.js';
import { meaningful, words } from '../match.js';
import { type Probe, probe } from '../probe.js';
import type { MissingSong } from './types.js';

const run = promisify(execFile);
const AUDIO = new Set(['.flac', '.mp3', '.m4a', '.ogg', '.opus']);
const MAX_FILES = 500;
const MAX_DEPTH = 5;
const LENGTH_TOLERANCE_MS = 7_000;

/**
 * Finds a download in our view of the downloads folder. The download app may see
 * the same folder under another path, so the longest matching tail wins.
 */
export async function locate(root: string, reported: string): Promise<string | undefined> {
  const base = await realpath(root).catch(() => undefined);
  if (!base) return undefined;
  const parts = reported.split(/[\\/]+/).filter((part) => part && part !== '.' && part !== '..');
  for (let start = 0; start < parts.length; start++) {
    const candidate = await realpath(join(base, ...parts.slice(start))).catch(() => undefined);
    // A link must not lead out of the downloads folder.
    if (candidate?.startsWith(base + sep) && (await stat(candidate)).isDirectory()) return candidate;
  }
  return undefined;
}

async function audioFiles(folder: string, depth = 0): Promise<string[]> {
  if (depth > MAX_DEPTH) return [];
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await audioFiles(path, depth + 1)));
    // Links are neither files nor directories here, so they are never followed.
    else if (entry.isFile() && AUDIO.has(extname(entry.name).toLowerCase())) found.push(path);
  }
  return found.slice(0, MAX_FILES);
}

function sameTitle(wanted: string, given: string): boolean {
  // Guests are written in the title by some and in the artist by others.
  const plain = (text: string) => meaningful(text.replace(/[([]?\b(?:feat|ft|featuring)\b.*$/i, '')).join(' ');
  return plain(wanted) !== '' && plain(wanted) === plain(given);
}

/** How well a file fits the song. 0 means it is something else. */
export function fit(song: MissingSong, path: string, file: Omit<Probe, 'album'>): number {
  if (file.durationMs <= 0) return 0;
  const gap = song.durationMs ? Math.abs(file.durationMs - song.durationMs) : undefined;
  if (gap !== undefined && gap > LENGTH_TOLERANCE_MS) return 0;

  const artist = new Set(words(song.artist));
  const name = basename(path, extname(path));
  const named = name.replace(/^[\d\s._-]+/, '').replaceAll('_', ' ');
  if (file.title) {
    if (!sameTitle(song.title, file.title)) return 0;
    if (file.artist && !words(file.artist).some((word) => artist.has(word))) return 0;
  } else {
    const parts = named.split(/\s*-\s*/);
    if (!parts.some((_, index) => sameTitle(song.title, parts.slice(index).join(' ')))) return 0;
    // Without tags the length is the only other evidence that it is the right recording.
    if (gap === undefined) return 0;
  }
  return 1 + (gap === undefined ? 0 : 1 - gap / LENGTH_TOLERANCE_MS);
}

export async function pickSong(song: MissingSong, folder: string): Promise<string | undefined> {
  let best: { path: string; score: number } | undefined;
  for (const path of await audioFiles(folder)) {
    const file = await probe(path);
    const score = file ? fit(song, path, file) : 0;
    if (score > (best?.score ?? 0)) best = { path, score };
  }
  return best?.path;
}

/** Makes a name every common file system accepts. */
export function safeName(text: string): string {
  const name = text
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
    // Leading dots hide a file, and Windows shares drop trailing dots.
    .replace(/^\.+|[. ]+$/g, '');
  let cut = '';
  for (const character of name) {
    if (Buffer.byteLength(cut + character) > 180) break;
    cut += character;
  }
  return cut.trim() || '_';
}

/** Tags the song and files it as Artist/Album (Year)/Title. Never replaces a file. */
export async function fileSong(song: MissingSong, source: string, musicRoot: string): Promise<string> {
  await checkMusicFolder(musicRoot);
  const album = song.album || song.title;
  const folder = join(musicRoot, safeName(song.artist), safeName(song.year ? `${album} (${song.year})` : album));
  await mkdir(folder, { recursive: true });
  const extension = extname(source).toLowerCase();
  const target = join(folder, safeName(song.title) + extension);
  // The dot keeps media servers from picking up a half-written file.
  const temporary = join(folder, `.${randomUUID()}${extension}`);
  try {
    await run(
      process.env.FFMPEG_PATH || 'ffmpeg',
      [
        '-nostdin', '-loglevel', 'error', '-i', `file:${source}`,
        '-map', '0:a:0', '-map', '0:v?', '-c', 'copy', '-map_metadata', '0',
        '-metadata', `title=${song.title}`, '-metadata', `artist=${song.artist}`,
        '-metadata', `album=${album}`, '-metadata', `album_artist=${song.artist}`,
        ...(song.year ? ['-metadata', `date=${song.year}`] : []),
        `file:${temporary}`,
      ],
      { timeout: 120_000 },
    );
    try {
      await link(temporary, target);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Some shares have no hard links.
      if (code !== 'EEXIST') await copyFile(temporary, target, constants.COPYFILE_EXCL).catch(ignoreExisting);
    }
    return target;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

function ignoreExisting(error: NodeJS.ErrnoException): void {
  if (error.code !== 'EEXIST') throw error;
}

export async function checkMusicFolder(path: string): Promise<void> {
  try {
    if (!(await stat(path)).isDirectory()) throw new Error('not a folder');
    await access(path, constants.W_OK | constants.X_OK);
  } catch {
    throw new ServiceError(`The music folder ${path} is missing or cannot be written to`);
  }
}

export async function checkDownloadsFolder(path: string): Promise<void> {
  try {
    await readdir(path);
  } catch {
    throw new ServiceError(`The downloads folder ${path} is missing or cannot be read`);
  }
}

/** Deletes a finished download, but only a folder that carries the name we gave it. */
export async function removeDownload(folder: string, jobName: string): Promise<void> {
  if (basename(folder) !== jobName || (await lstat(folder)).isSymbolicLink()) return;
  await rm(folder, { recursive: true, force: true });
}
