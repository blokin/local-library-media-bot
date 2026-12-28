import type { Settings } from './config.js';
import { SongFetcher } from './fetch/fetcher.js';
import { checkDownloadsFolder, checkMusicFolder } from './fetch/files.js';
import { MusicBrainz } from './fetch/musicbrainz.js';
import { Prowlarr } from './fetch/prowlarr.js';
import { Sabnzbd } from './fetch/sabnzbd.js';
import type { FolderLibrary } from './libraries/folder.js';
import { JellyfinLibrary } from './libraries/jellyfin.js';
import { PlexLibrary } from './libraries/plex.js';
import type { Library } from './libraries/types.js';

export function makePlex({ plex }: Settings): PlexLibrary | undefined {
  return plex.url && plex.token ? new PlexLibrary(plex.url, plex.token) : undefined;
}

export function makeJellyfin({ jellyfin }: Settings): JellyfinLibrary | undefined {
  return jellyfin.url && jellyfin.apiKey ? new JellyfinLibrary(jellyfin.url, jellyfin.apiKey) : undefined;
}

export function makeProwlarr({ prowlarr }: Settings): Prowlarr | undefined {
  return prowlarr.url && prowlarr.apiKey ? new Prowlarr(prowlarr.url, prowlarr.apiKey) : undefined;
}

export function makeSabnzbd({ sabnzbd }: Settings): Sabnzbd | undefined {
  return sabnzbd.url && sabnzbd.apiKey ? new Sabnzbd(sabnzbd.url, sabnzbd.apiKey, sabnzbd.category) : undefined;
}

export function makeFolderTest({ folders }: Settings): { test(): Promise<string> } | undefined {
  if (!folders.music) return undefined;
  return {
    async test() {
      await checkMusicFolder(folders.music);
      if (!folders.downloads) return 'The music folder can be used';
      await checkDownloadsFolder(folders.downloads);
      return 'Both folders can be used';
    },
  };
}

/** Song requests need all of these parts, so nothing is offered until they are set. */
export function makeFetcher(settings: Settings): SongFetcher | undefined {
  const prowlarr = makeProwlarr(settings);
  const sabnzbd = makeSabnzbd(settings);
  const { downloads, music } = settings.folders;
  if (!prowlarr || !sabnzbd || !downloads || !music) return undefined;
  return new SongFetcher(new MusicBrainz(), prowlarr, [sabnzbd], {
    downloadsFolder: downloads,
    musicFolder: music,
    quality: settings.quality,
  });
}

/** Everywhere music can be played from, in the order they are preferred. */
export function makeLibraries(settings: Settings, folder?: FolderLibrary): Library[] {
  return [folder, makePlex(settings), makeJellyfin(settings)].filter((library) => library !== undefined);
}
