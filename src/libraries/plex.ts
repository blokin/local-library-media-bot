import { ServiceError, endpoint, requestJson } from '../http.js';
import type { Library, RemoteAudio, Track } from './types.js';

const TRACK_TYPE = '10';

interface PlexTrack {
  ratingKey: string;
  title?: string;
  /** Track artist, when it differs from the album artist. */
  originalTitle?: string;
  grandparentTitle?: string;
  parentTitle?: string;
  duration?: number;
  Media?: { Part?: { key?: string }[] }[];
}

interface PlexContainer {
  MediaContainer?: {
    Directory?: { key: string; type: string; title: string }[];
    Metadata?: PlexTrack[];
  };
}

export class PlexLibrary implements Library {
  readonly key = 'plex';
  readonly name = 'Plex';
  private sections?: { key: string; title: string }[];

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private headers(): Record<string, string> {
    return {
      'X-Plex-Token': this.token,
      'X-Plex-Client-Identifier': 'local-library-media-bot',
      'X-Plex-Product': 'Local Library Media Bot',
    };
  }

  private get<T>(path: string, query?: Record<string, string>): Promise<T> {
    return requestJson<T>(endpoint(this.baseUrl, path, query), { service: this.name, headers: this.headers() });
  }

  private async musicSections(): Promise<{ key: string; title: string }[]> {
    if (!this.sections) {
      const body = await this.get<PlexContainer>('/library/sections');
      const music = (body.MediaContainer?.Directory ?? []).filter((section) => section.type === 'artist');
      if (music.length === 0) throw new ServiceError('Plex has no music library');
      this.sections = music;
    }
    return this.sections;
  }

  async test(): Promise<string> {
    this.sections = undefined;
    const sections = await this.musicSections();
    return `Connected. Music libraries: ${sections.map((section) => section.title).join(', ')}`;
  }

  async search(term: string, limit: number): Promise<Track[]> {
    const sections = await this.musicSections();
    const pages = await Promise.all(
      sections.map((section) =>
        this.get<PlexContainer>(`/library/sections/${encodeURIComponent(section.key)}/all`, {
          type: TRACK_TYPE,
          title: term,
          'X-Plex-Container-Start': '0',
          'X-Plex-Container-Size': String(limit),
        }),
      ),
    );
    return pages.flatMap((page) => page.MediaContainer?.Metadata ?? []).map((item) => ({
      library: this.key,
      id: item.ratingKey,
      title: item.title ?? 'Unknown title',
      artist: item.originalTitle || item.grandparentTitle || 'Unknown artist',
      album: item.parentTitle ?? '',
      durationMs: item.duration ?? 0,
    }));
  }

  async source(track: Track): Promise<RemoteAudio> {
    const body = await this.get<PlexContainer>(`/library/metadata/${encodeURIComponent(track.id)}`);
    const key = body.MediaContainer?.Metadata?.[0]?.Media?.[0]?.Part?.[0]?.key;
    if (!key?.startsWith('/')) throw new ServiceError('Plex has no file for that song');
    return { url: endpoint(this.baseUrl, key), headers: this.headers() };
  }

  async rescan(): Promise<void> {
    for (const section of await this.musicSections()) {
      const url = endpoint(this.baseUrl, `/library/sections/${encodeURIComponent(section.key)}/refresh`);
      const response = await fetch(url, {
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined);
      if (!response?.ok) throw new ServiceError('Plex did not start a library scan');
      await response.body?.cancel();
    }
  }
}
