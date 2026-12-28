import { randomUUID } from 'node:crypto';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { RemoteAudio } from './libraries/types.js';

/**
 * Gives ffmpeg a local address for each song. ffmpeg's command line is visible
 * to other programs on the machine, so it must never hold a media server key.
 */
export class AudioRelay {
  private readonly sources = new Map<string, RemoteAudio>();
  private server?: Server;

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      const source = this.sources.get((request.url ?? '').slice(1));
      if (!source) {
        response.writeHead(404).end();
        return;
      }
      const abort = new AbortController();
      response.on('close', () => abort.abort());
      const range = request.headers.range;
      fetch(source.url, {
        headers: { ...source.headers, ...(range ? { Range: range } : {}) },
        redirect: 'error',
        signal: abort.signal,
      })
        .then(async (upstream) => {
          const headers: Record<string, string> = {};
          for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
            const value = upstream.headers.get(name);
            if (value) headers[name] = value;
          }
          response.writeHead(upstream.status, headers);
          if (!upstream.body) response.end();
          else await pipeline(Readable.fromWeb(upstream.body as never), response);
        })
        .catch(() => {
          if (!response.headersSent) response.writeHead(502);
          response.end();
        });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    this.server = server;
  }

  add(source: RemoteAudio): { url: string; remove: () => void } {
    if (!this.server) throw new Error('The audio relay is not running');
    const id = randomUUID();
    this.sources.set(id, source);
    const { port } = this.server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/${id}`, remove: () => this.sources.delete(id) };
  }

  stop(): void {
    this.server?.close();
    this.server?.closeAllConnections();
  }
}
