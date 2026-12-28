import { endpoint, requestJson } from '../http.js';
import type { Library, RemoteAudio, Track } from './types.js';

const TICKS_PER_MS = 10_000;

interface JellyfinItems {
  Items?: {
    Id: string;
    Name?: string;
    Artists?: string[];
    AlbumArtist?: string;
    Album?: string;
    RunTimeTicks?: number;
  }[];
  TotalRecordCount?: number;
}

export class JellyfinLibrary implements Library {
  readonly key = 'jellyfin';
  readonly name = 'Jellyfin';

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  private headers(): Record<string, string> {
    return { Authorization: `MediaBrowser Token="${this.apiKey}"` };
  }

  private items(query: Record<string, string>): Promise<JellyfinItems> {
    return requestJson<JellyfinItems>(
      endpoint(this.baseUrl, '/Items', { IncludeItemTypes: 'Audio', Recursive: 'true', ...query }),
      { service: this.name, headers: this.headers() },
    );
  }

  async test(): Promise<string> {
    const body = await this.items({ Limit: '1' });
    return `Connected. Songs found: ${body.TotalRecordCount ?? 0}`;
  }

  async search(term: string, limit: number): Promise<Track[]> {
    const body = await this.items({ searchTerm: term, Limit: String(limit) });
    return (body.Items ?? []).map((item) => ({
      library: this.key,
      id: item.Id,
      title: item.Name ?? 'Unknown title',
      artist: item.Artists?.join(', ') || item.AlbumArtist || 'Unknown artist',
      album: item.Album ?? '',
      durationMs: Math.round((item.RunTimeTicks ?? 0) / TICKS_PER_MS),
    }));
  }

  async source(track: Track): Promise<RemoteAudio> {
    const url = endpoint(this.baseUrl, `/Audio/${encodeURIComponent(track.id)}/stream`, { static: 'true' });
    return { url, headers: this.headers() };
  }

  async rescan(): Promise<void> {
    await requestJson(endpoint(this.baseUrl, '/Library/Refresh'), {
      service: this.name,
      method: 'POST',
      headers: this.headers(),
    });
  }
}
