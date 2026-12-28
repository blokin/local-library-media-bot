import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Quality } from './fetch/rank.js';

export interface Settings {
  discord: { token: string };
  plex: { url: string; token: string };
  jellyfin: { url: string; apiKey: string };
  prowlarr: { url: string; apiKey: string };
  sabnzbd: { url: string; apiKey: string; category: string };
  /** Folders as this app sees them. */
  folders: { downloads: string; music: string };
  quality: Quality;
  /** Songs one person may request in 24 hours. 0 turns requests off. */
  requestsPerDay: number;
}

const EMPTY: Settings = {
  discord: { token: '' },
  plex: { url: '', token: '' },
  jellyfin: { url: '', apiKey: '' },
  prowlarr: { url: '', apiKey: '' },
  sabnzbd: { url: '', apiKey: '', category: '' },
  folders: { downloads: process.env.DOWNLOADS_DIR ?? '', music: process.env.MUSIC_DIR ?? '' },
  quality: 'lossless',
  requestsPerDay: 10,
};

/** Fields that are write-only from the setup page. */
const SECRETS = new Set(['token', 'apiKey']);

export class InvalidSettings extends Error {}

interface Stored {
  passwordHash?: string;
  settings: Settings;
}

function cleanUrl(value: string): string {
  if (!value) return '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InvalidSettings(`"${value}" is not a full address. It should look like http://192.168.1.10:32400`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InvalidSettings('Addresses must start with http:// or https://');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new InvalidSettings('Addresses cannot hold a sign-in, a ? or a #');
  }
  return url.href.replace(/\/+$/, '');
}

export class ConfigStore {
  private readonly file: string;
  private stored: Stored;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, 'config.json');
    this.stored = this.load();
  }

  private load(): Stored {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { settings: structuredClone(EMPTY) };
      throw error;
    }
    // A damaged file stops the start, so saved settings are never overwritten with blanks.
    const saved = JSON.parse(text) as Partial<Stored>;
    return { passwordHash: saved.passwordHash, settings: { ...structuredClone(EMPTY), ...saved.settings } };
  }

  private save(next: Stored): void {
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(temporary, this.file);
    this.stored = next;
  }

  get settings(): Settings {
    return this.stored.settings;
  }

  get hasPassword(): boolean {
    return Boolean(this.stored.passwordHash);
  }

  setPassword(password: string): void {
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 32);
    this.save({ ...this.stored, passwordHash: `${salt.toString('hex')}:${hash.toString('hex')}` });
  }

  checkPassword(password: string): boolean {
    const [salt, hash] = (this.stored.passwordHash ?? '').split(':');
    if (!salt || !hash) return false;
    return timingSafeEqual(scryptSync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
  }

  /** Settings for the page: secrets are replaced by whether they are set. */
  view(): unknown {
    const hide = (group: Record<string, string>) =>
      Object.fromEntries(Object.entries(group).map(([key, value]) => [key, SECRETS.has(key) ? Boolean(value) : value]));
    const { discord, plex, jellyfin, prowlarr, sabnzbd, folders, quality, requestsPerDay } = this.settings;
    return {
      discord: hide(discord),
      plex: hide(plex),
      jellyfin: hide(jellyfin),
      prowlarr: hide(prowlarr),
      sabnzbd: hide(sabnzbd),
      folders,
      quality,
      requestsPerDay,
    };
  }

  /** Checks a change from the page. A blank secret keeps the saved one. */
  merge(input: unknown): Settings {
    if (typeof input !== 'object' || input === null) throw new InvalidSettings('Nothing to save');
    const change = input as Record<string, unknown>;
    const group = <T extends object>(name: 'discord' | 'plex' | 'jellyfin' | 'prowlarr' | 'sabnzbd' | 'folders'): T => {
      const current = this.settings[name] as Record<string, string>;
      const given = (change[name] ?? {}) as Record<string, unknown>;
      const next: Record<string, string> = {};
      for (const [key, saved] of Object.entries(current)) {
        const value = typeof given[key] === 'string' ? (given[key] as string).trim() : undefined;
        if (key === 'url') next[key] = value === undefined ? saved : cleanUrl(value);
        else if (SECRETS.has(key)) next[key] = value || saved;
        else next[key] = value ?? saved;
        // Header values cannot hold these, and a pasted key never should.
        if (/[\r\n"]/.test(next[key]!)) throw new InvalidSettings('A key has a character that does not belong in it');
      }
      // Clearing the address disconnects the service and forgets its key.
      if ('url' in next && !next.url) for (const key of SECRETS) if (key in next) next[key] = '';
      return next as T;
    };
    const folders = group<Settings['folders']>('folders');
    for (const path of Object.values(folders)) {
      if (path && !isAbsolute(path)) throw new InvalidSettings('Folders must be full paths, such as /music');
    }
    const quality = change.quality ?? this.settings.quality;
    if (quality !== 'lossless' && quality !== 'small') throw new InvalidSettings('Pick a quality from the list');
    const limit = change.requestsPerDay ?? this.settings.requestsPerDay;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > 1000) {
      throw new InvalidSettings('Requests per day must be a whole number from 0 to 1000');
    }
    return {
      discord: group('discord'),
      plex: group('plex'),
      jellyfin: group('jellyfin'),
      prowlarr: group('prowlarr'),
      sabnzbd: group('sabnzbd'),
      folders,
      quality,
      requestsPerDay: limit,
    };
  }

  update(settings: Settings): void {
    this.save({ ...this.stored, settings });
  }
}
