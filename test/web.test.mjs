import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigStore } from '../dist/config.js';
import { createWeb } from '../dist/web.js';
import { plex, tempDir } from './helpers.mjs';

test('sets up, protects and saves settings', async (t) => {
  const dir = tempDir();
  const config = new ConfigStore(dir);
  const restarts = [];
  const web = createWeb(config, { status: { state: 'off' }, music: undefined, scan: () => false, restart: async (settings) => void restarts.push(settings) });
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  const media = await plex([]);
  t.after(() => (web.close(), web.closeAllConnections(), media.close()));
  const base = `http://127.0.0.1:${web.address().port}`;
  let cookie = '';
  const call = async (method, path, body, headers = { 'Content-Type': 'application/json' }) => {
    const response = await fetch(base + path, { method, headers: { ...headers, cookie }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
  };

  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/../package.json`)).status, 401);
  for (const [method, path] of [['GET', '/api/settings'], ['PUT', '/api/settings'], ['GET', '/api/status'], ['POST', '/api/test/plex']]) {
    assert.equal((await call(method, path, method === 'GET' ? undefined : {})).status, 401, path);
  }
  assert.equal((await call('POST', '/api/setup', { password: 'short' })).status, 400);
  assert.equal((await call('POST', '/api/setup', { password: 'long enough' }, { 'Content-Type': 'text/plain' })).status, 415);
  const setup = await call('POST', '/api/setup', { password: 'long enough' });
  assert.match(setup.cookie, /HttpOnly; SameSite=Strict/);
  assert.equal((await call('POST', '/api/setup', { password: 'someone else' })).status, 409);
  assert.equal((await call('POST', '/api/login', { password: 'wrong' })).status, 401);
  cookie = (await call('POST', '/api/login', { password: 'long enough' })).cookie.split(';')[0];

  const plexSettings = { plex: { url: `${media.url}/`, token: 'plex-token' } };
  assert.match((await call('POST', '/api/test/plex', plexSettings)).body.message, /Music/);
  assert.equal(config.settings.plex.url, '', 'a test saves nothing');
  const wrong = await call('POST', '/api/test/plex', { plex: { url: media.url, token: 'nope' } });
  assert.deepEqual([wrong.status, wrong.body.error], [502, 'Plex refused the key']);
  assert.equal((await call('POST', '/api/test/jellyfin', {})).status, 400);

  const saved = await call('PUT', '/api/settings', { ...plexSettings, discord: { token: 'secret-token' }, requestsPerDay: 3 });
  assert.deepEqual(saved.body.plex, { url: media.url, token: true });
  assert.ok(!JSON.stringify(saved.body).includes('secret-token'));
  assert.equal(restarts.length, 1);
  await call('PUT', '/api/settings', { plex: { url: media.url, token: '' } });
  assert.equal(config.settings.plex.token, 'plex-token', 'a blank key keeps the saved one');
  assert.equal((await call('PUT', '/api/settings', { plex: { url: 'file:///etc' } })).status, 400);
  assert.equal((await call('PUT', '/api/settings', { requestsPerDay: -1 })).status, 400);
  assert.equal((await call('PUT', '/api/settings', { folders: { music: 'music' } })).status, 400);
  assert.equal((await call('POST', '/api/test/folders', { folders: { downloads: dir, music: dir } })).status, 200);
  assert.equal((await call('POST', '/api/scan', {})).status, 400);
  assert.match((await call('POST', '/api/test/folders', { folders: { downloads: dir, music: '/nope' } })).body.error, /music folder/);

  const file = join(dir, 'config.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, 'utf8').includes('long enough'));
  assert.equal(new ConfigStore(dir).settings.discord.token, 'secret-token');
  await call('PUT', '/api/settings', { plex: { url: '' } });
  assert.equal(config.settings.plex.token, '', 'clearing the address forgets the key');
  assert.equal((await call('POST', '/api/logout', {})).status, 200);
  assert.equal((await call('GET', '/api/settings')).status, 401);
});
