import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ServiceError } from '../http.js';
import { checkDownloadsFolder, checkMusicFolder, fileSong, locate, pickSong, removeDownload } from './files.js';
import type { MusicBrainz } from './musicbrainz.js';
import type { Prowlarr } from './prowlarr.js';
import { type Quality, rankReleases, searchQueries } from './rank.js';
import type { Downloader, MissingSong, Release } from './types.js';

export interface FetchSettings {
  downloadsFolder: string;
  musicFolder: string;
  quality: Quality;
  pollMs?: number;
  /** How long one download may take before the next release is tried. */
  downloadMs?: number;
}

const MAX_RELEASES = 4;
/** A download app that is restarting misses a few checks, not this many. */
const MAX_MISSED_CHECKS = 24;

export type FetchOutcome = { path: string } | { problem: string };

/** Finds, downloads, checks and files one song. */
export class SongFetcher {
  constructor(
    private readonly catalog: MusicBrainz,
    private readonly prowlarr: Prowlarr,
    private readonly downloaders: Downloader[],
    private readonly settings: FetchSettings,
  ) {}

  search(query: string): Promise<MissingSong[]> {
    return this.catalog.search(query);
  }

  async fetch(song: MissingSong, signal: AbortSignal): Promise<FetchOutcome> {
    // Checked first, so a wrong folder does not cost a download.
    await checkMusicFolder(this.settings.musicFolder);
    await checkDownloadsFolder(this.settings.downloadsFolder);

    const tried = new Set<string>();
    let problem = 'nothing matching was found on your indexers';
    // The song's own name is searched first, and albums only if that did not work.
    for (const query of searchQueries(song)) {
      const found = await this.prowlarr.search(query);
      const usable = found.filter((release) => this.downloaders.some((app) => app.protocol === release.protocol));
      for (const release of rankReleases(song, usable, this.settings.quality)) {
        if (tried.has(release.downloadUrl)) continue;
        if (tried.size >= MAX_RELEASES) return { problem };
        tried.add(release.downloadUrl);
        const outcome = await this.attempt(song, release, signal);
        if ('path' in outcome) return outcome;
        console.log(`Tried "${release.title}": ${outcome.problem}`);
        problem = outcome.problem;
      }
    }
    return { problem };
  }

  private async attempt(song: MissingSong, release: Release, signal: AbortSignal): Promise<FetchOutcome> {
    const app = this.downloaders.find((entry) => entry.protocol === release.protocol)!;
    const jobName = `lmb-${randomUUID()}`;
    let id: string;
    try {
      id = await app.add(release, jobName);
    } catch (error) {
      if (error instanceof ServiceError) return { problem: error.message };
      throw error;
    }

    let folder: string | undefined;
    try {
      const finished = await this.wait(app, id, signal);
      if ('problem' in finished) return finished;
      folder = await locate(this.settings.downloadsFolder, finished.folder);
      if (!folder) {
        // Every release would end the same way, so this stops the whole request.
        throw new ServiceError(`${app.name} finished, but its download is not in the downloads folder you set`);
      }
      const file = await pickSong(song, folder);
      if (!file) return { problem: 'the download did not hold the right song' };
      return { path: await fileSong(song, file, this.settings.musicFolder) };
    } finally {
      await app.forget(id).catch(() => undefined);
      if (folder) {
        await removeDownload(folder, jobName).catch(() => console.error(`Could not delete the download ${jobName}`));
      }
    }
  }

  private async wait(
    app: Downloader,
    id: string,
    signal: AbortSignal,
  ): Promise<{ folder: string } | { problem: string }> {
    const deadline = Date.now() + (this.settings.downloadMs ?? 30 * 60_000);
    let missed = 0;
    while (Date.now() < deadline) {
      try {
        const state = await app.state(id);
        missed = 0;
        if (state.state === 'done') return { folder: state.folder };
        if (state.state === 'failed') return { problem: `the download failed (${state.reason.slice(0, 120)})` };
      } catch (error) {
        if (++missed >= MAX_MISSED_CHECKS) throw error;
      }
      await sleep(this.settings.pollMs ?? 2_500, undefined, { signal });
    }
    return { problem: 'the download took too long' };
  }
}
