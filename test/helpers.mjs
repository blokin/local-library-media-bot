import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const tempDir = () => mkdtempSync(join(tmpdir(), 'lmb-'));

/** Two seconds of tone. M4A keeps its index at the end, so ffmpeg has to seek. */
export function makeTone(extension) {
  const file = join(tempDir(), `tone.${extension}`);
  const made = spawnSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', file]);
  if (made.status !== 0) throw new Error(String(made.stderr));
  return readFileSync(file);
}

export async function serve(handler, { raw = false } = {}) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    let body = '';
    for await (const chunk of request) body += chunk;
    const answer = await handler({ method: request.method, url, headers: request.headers, text: body, body: raw || !body ? undefined : JSON.parse(body) });
    if (Buffer.isBuffer(answer)) {
      const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '');
      const from = range ? Number(range[1]) : 0;
      const to = range?.[2] ? Number(range[2]) : answer.length - 1;
      response.writeHead(range ? 206 : 200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': to - from + 1,
        ...(range ? { 'Content-Range': `bytes ${from}-${to}/${answer.length}` } : {}),
      });
      response.end(answer.subarray(from, to + 1));
      return;
    }
    const { status = 200, json } = answer ?? { status: 404 };
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(json === undefined ? '' : JSON.stringify(json));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** A Plex stand-in with the calls the bot makes. `songs` can change while it runs. */
export function plex(songs, audio) {
  const calls = { rescans: 0 };
  return serve(({ url, headers }) => {
    if (headers['x-plex-token'] !== 'plex-token') return { status: 401 };
    if (url.pathname === '/library/sections') {
      const Directory = [
        { key: '1', type: 'movie', title: 'Films' },
        { key: '3', type: 'artist', title: 'Music' },
      ];
      return { json: { MediaContainer: { Directory } } };
    }
    if (url.pathname === '/library/sections/3/all') {
      const title = url.searchParams.get('title').toLowerCase();
      const Metadata = songs.filter((song) => song.title.toLowerCase().includes(title));
      return { json: { MediaContainer: { Metadata } } };
    }
    if (url.pathname === '/library/sections/3/refresh') {
      calls.rescans++;
      return { status: 200 };
    }
    if (url.pathname.startsWith('/library/metadata/')) {
      return { json: { MediaContainer: { Metadata: [{ Media: [{ Part: [{ key: '/library/parts/9/file' }] }] }] } } };
    }
    if (url.pathname === '/library/parts/9/file') return audio;
  }).then((server) => Object.assign(server, { calls }));
}

export const song = (ratingKey, title, artist, album = 'Album') => ({
  ratingKey,
  title,
  grandparentTitle: artist,
  parentTitle: album,
  duration: 1000,
});
