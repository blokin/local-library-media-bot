import { ServiceError, endpoint, requestJson } from '../http.js';
import type { DownloadState, Downloader, Release } from './types.js';

const MAX_NZB = 50 * 1024 * 1024;
const HIGH_PRIORITY = '1';

interface Slot {
  nzo_id: string;
  status?: string;
  storage?: string;
  fail_message?: string;
}

interface Reply {
  status?: boolean;
  error?: string;
  nzo_ids?: string[];
  categories?: string[];
  queue?: { slots?: Slot[] };
  history?: { slots?: Slot[] };
}

export class Sabnzbd implements Downloader {
  readonly protocol = 'usenet';
  readonly name = 'SABnzbd';

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly category: string,
  ) {}

  private url(query: Record<string, string>): URL {
    return endpoint(this.baseUrl, '/api', { ...query, output: 'json', apikey: this.apiKey });
  }

  /** SABnzbd reports its own errors with a success status. */
  private check(reply: Reply): Reply {
    if (reply.error) {
      throw new ServiceError(/key/i.test(reply.error) ? 'SABnzbd refused the key' : 'SABnzbd reported an error');
    }
    return reply;
  }

  private async get(query: Record<string, string>): Promise<Reply> {
    return this.check(await requestJson<Reply>(this.url(query), { service: this.name }));
  }

  async test(): Promise<string> {
    const { categories = [] } = await this.get({ mode: 'get_cats' });
    if (this.category && !categories.includes(this.category)) {
      throw new ServiceError(`SABnzbd has no category called "${this.category}"`);
    }
    return 'Connected';
  }

  async add(release: Release, jobName: string): Promise<string> {
    // Fetched here because SABnzbd may not be able to reach Prowlarr's address.
    const nzb = await this.download(release.downloadUrl);
    const form = new FormData();
    form.append('name', new Blob([nzb], { type: 'application/x-nzb' }), `${jobName}.nzb`);
    const query: Record<string, string> = { mode: 'addfile', nzbname: jobName, priority: HIGH_PRIORITY };
    if (this.category) query.cat = this.category;
    let reply: Reply;
    try {
      const response = await fetch(this.url(query), {
        method: 'POST',
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      reply = (await response.json()) as Reply;
    } catch {
      throw new ServiceError('SABnzbd could not be reached');
    }
    const id = this.check(reply).nzo_ids?.[0];
    if (!id) throw new ServiceError('SABnzbd did not accept the download');
    return id;
  }

  private async download(address: string): Promise<ArrayBuffer> {
    try {
      const response = await fetch(address, { signal: AbortSignal.timeout(60_000) });
      if (response.ok && Number(response.headers.get('content-length') ?? 0) <= MAX_NZB) {
        const body = await response.arrayBuffer();
        if (body.byteLength <= MAX_NZB && Buffer.from(body).includes('<nzb')) return body;
      }
    } catch {
      // Reported below. The address is left out because it holds a key.
    }
    throw new ServiceError('The indexer did not hand over the download file');
  }

  async state(id: string): Promise<DownloadState> {
    const { queue } = await this.get({ mode: 'queue', nzo_ids: id });
    if (queue?.slots?.some((slot) => slot.nzo_id === id)) return { state: 'working' };
    const { history } = await this.get({ mode: 'history', nzo_ids: id, limit: '10' });
    const slot = history?.slots?.find((entry) => entry.nzo_id === id);
    if (slot?.status === 'Completed') return { state: 'done', folder: slot.storage ?? '' };
    if (slot?.status === 'Failed') return { state: 'failed', reason: slot.fail_message || 'the download failed' };
    // Unpacking, or moving between the two lists.
    return { state: 'working' };
  }

  async forget(id: string): Promise<void> {
    await this.get({ mode: 'queue', name: 'delete', value: id, del_files: '1' });
    await this.get({ mode: 'history', name: 'delete', value: id, del_files: '1' });
  }
}
