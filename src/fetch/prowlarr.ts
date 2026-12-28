import { endpoint, requestJson } from '../http.js';
import type { Release } from './types.js';

const AUDIO = '3000';

interface ProwlarrRelease {
  title?: string;
  size?: number;
  protocol?: string;
  downloadUrl?: string;
}

export class Prowlarr {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  private get<T>(path: string, query?: Record<string, string>, timeoutMs?: number): Promise<T> {
    return requestJson<T>(endpoint(this.baseUrl, `/api/v1${path}`, query), {
      service: 'Prowlarr',
      headers: { 'X-Api-Key': this.apiKey },
      timeoutMs,
    });
  }

  async test(): Promise<string> {
    const indexers = await this.get<{ name: string; enable: boolean; protocol: string }[]>('/indexer');
    const on = indexers.filter((indexer) => indexer.enable && indexer.protocol === 'usenet');
    return on.length > 0
      ? `Connected. Usenet indexers: ${on.map((indexer) => indexer.name).join(', ')}`
      : 'Connected, but no Usenet indexer is turned on in Prowlarr';
  }

  async search(query: string): Promise<Release[]> {
    // Prowlarr waits for every indexer, so this can be slow.
    const found = await this.get<ProwlarrRelease[]>(
      '/search',
      { query, type: 'search', categories: AUDIO, limit: '100' },
      60_000,
    );
    return found.flatMap(({ title, size, protocol, downloadUrl }) =>
      title && protocol && downloadUrl ? [{ title, size: size ?? 0, protocol, downloadUrl }] : [],
    );
  }
}
