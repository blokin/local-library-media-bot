import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { type ConfigStore, InvalidSettings, type Settings } from './config.js';
import { ServiceError } from './http.js';
import type { FolderStatus } from './libraries/folder.js';
import type { BotStatus } from './runner.js';
import { makeFolderTest, makeJellyfin, makePlex, makeProwlarr, makeSabnzbd } from './services.js';

const COOKIE = 'lmb_session';
const SESSION_MS = 7 * 24 * 60 * 60_000;
const MAX_BODY = 64 * 1024;
const MIN_PASSWORD = 8;

interface Runner {
  restart(settings: Settings): Promise<void>;
  readonly status: BotStatus;
  readonly music: FolderStatus | undefined;
  scan(): boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const FILES: Record<string, { name: string; type: string }> = {
  '/': { name: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { name: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { name: 'style.css', type: 'text/css; charset=utf-8' },
};

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  // Other sites cannot send this type without the browser asking first.
  if (!request.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Send JSON');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'That is too much data');
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof body === 'object' && body !== null) return body as Record<string, unknown>;
  } catch {
    // Reported below with every other malformed body.
  }
  throw new HttpError(400, 'That was not valid JSON');
}

export function createWeb(config: ConfigStore, runner: Runner): Server {
  const sessions = new Map<string, number>();
  let failedLogins = 0;

  const sessionId = (request: IncomingMessage) =>
    new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)`).exec(request.headers.cookie ?? '')?.[1];

  const signedIn = (request: IncomingMessage) => {
    const id = sessionId(request);
    return id !== undefined && (sessions.get(id) ?? 0) > Date.now();
  };

  const signIn = (response: ServerResponse) => {
    const now = Date.now();
    for (const [id, expires] of sessions) if (expires < now) sessions.delete(id);
    const id = randomBytes(32).toString('base64url');
    sessions.set(id, now + SESSION_MS);
    response.setHeader('Set-Cookie', `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
  };

  const test = async (service: string, settings: Settings): Promise<string> => {
    const makers = {
      plex: makePlex,
      jellyfin: makeJellyfin,
      prowlarr: makeProwlarr,
      sabnzbd: makeSabnzbd,
      folders: makeFolderTest,
    };
    const target = makers[service as keyof typeof makers](settings);
    if (!target) throw new HttpError(400, 'Fill in this section first');
    return target.test();
  };

  const api = async (request: IncomingMessage, response: ServerResponse, route: string): Promise<unknown> => {
    if (route === 'GET /api/state') {
      return { needsPassword: !config.hasPassword, signedIn: signedIn(request) };
    }
    if (route === 'POST /api/setup') {
      const { password } = await readJson(request);
      if (config.hasPassword) throw new HttpError(409, 'A password is already set');
      if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
        throw new HttpError(400, `Use at least ${MIN_PASSWORD} characters`);
      }
      config.setPassword(password);
      signIn(response);
      return {};
    }
    if (route === 'POST /api/login') {
      const { password } = await readJson(request);
      // Each wrong guess makes the next one slower, up to 5 seconds.
      await sleep(Math.min(failedLogins * 500, 5_000));
      if (typeof password !== 'string' || !config.checkPassword(password)) {
        failedLogins++;
        throw new HttpError(401, 'That password is not right');
      }
      failedLogins = 0;
      signIn(response);
      return {};
    }

    if (!signedIn(request)) throw new HttpError(401, 'Sign in first');
    if (route === 'POST /api/logout') {
      sessions.delete(sessionId(request)!);
      return {};
    }
    if (route === 'GET /api/settings') return config.view();
    if (route === 'GET /api/status') return { bot: runner.status, music: runner.music };
    if (route === 'PUT /api/settings') {
      config.update(config.merge(await readJson(request)));
      void runner.restart(config.settings);
      return config.view();
    }
    if (route === 'POST /api/scan') {
      if (!runner.scan()) throw new HttpError(400, 'Save a music folder first');
      return {};
    }
    const service = /^POST \/api\/test\/(plex|jellyfin|prowlarr|sabnzbd|folders)$/.exec(route)?.[1];
    // Tests use what is typed on the page, without saving it.
    if (service) return { message: await test(service, config.merge(await readJson(request))) };
    throw new HttpError(404, 'Not found');
  };

  return createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'");

    const file = request.method === 'GET' ? FILES[path] : undefined;
    if (file) {
      response.setHeader('Content-Type', file.type);
      response.end(readFileSync(new URL(`../public/${file.name}`, import.meta.url)));
      return;
    }
    if (path === '/health') {
      response.end('ok');
      return;
    }
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    api(request, response, `${request.method} ${path}`).then(
      (body) => send(200, body),
      (error: unknown) => {
        if (error instanceof HttpError) send(error.status, { error: error.message });
        else if (error instanceof InvalidSettings) send(400, { error: error.message });
        else if (error instanceof ServiceError) send(502, { error: error.message });
        else {
          console.error('Setup page error:', error);
          send(500, { error: 'Something went wrong. See the app log' });
        }
      },
    );
  });
}
