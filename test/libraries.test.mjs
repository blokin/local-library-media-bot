import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { AudioPlayerStatus, NoSubscriberBehavior, StreamType, createAudioPlayer, createAudioResource } from '@discordjs/voice';
import { AudioRelay } from '../dist/audio-relay.js';
import { JellyfinLibrary } from '../dist/libraries/jellyfin.js';
import { PlexLibrary } from '../dist/libraries/plex.js';
import { findTracks } from '../dist/match.js';
import { transcode } from '../dist/transcode.js';
import { makeTone, plex, serve, song } from './helpers.mjs';

const SONGS = [
  song('1', 'Creep (Live)', 'Radiohead'),
  song('2', 'Creep', 'Radiohead', 'Pablo Honey'),
  song('3', 'Creep', 'TLC'),
  song('4', "Don't Stop Me Now", 'Queen'),
  song('5', 'Déjà Vu', 'Beyoncé'),
];

test('finds a Plex song however it is typed', async (t) => {
  const server = await plex(SONGS);
  t.after(server.close);
  const library = new PlexLibrary(server.url, 'plex-token');
  assert.match(await library.test(), /Music/);
  const cases = {
    creep: '2',
    'creep radiohead': '2',
    'radiohead creep': '2',
    'Creep by TLC': '3',
    'Radiohead - Creep': '2',
    'creep live radiohead': '1',
    "Don't Stop Me Now Queen": '4',
  };
  for (const [query, id] of Object.entries(cases)) {
    const { tracks } = await findTracks([library], query);
    assert.equal(tracks[0]?.id, id, query);
  }
  assert.equal((await findTracks([library], 'Creep Metallica')).tracks.length, 0);
  assert.equal((await findTracks([library], 'creep radioh', { partial: true })).tracks[0]?.id, '2');
});

test('says when a library could not be searched', async (t) => {
  const server = await plex(SONGS);
  t.after(server.close);
  const result = await findTracks([new PlexLibrary(server.url, 'wrong')], 'creep');
  assert.deepEqual(result, { tracks: [], failed: ['Plex'] });
});

test('searches Jellyfin with its key in a header', async (t) => {
  const server = await serve(({ url, headers }) => {
    if (headers.authorization !== 'MediaBrowser Token="jf"') return { status: 401 };
    assert.equal(url.pathname, '/base/Items');
    assert.ok(!url.search.includes('jf'));
    const Items = [{ Id: 'a1', Name: 'Creep', Artists: ['Radiohead'], Album: 'Pablo Honey', RunTimeTicks: 10_000_000 }];
    return { json: { Items, TotalRecordCount: 1 } };
  });
  t.after(server.close);
  const { tracks } = await findTracks([new JellyfinLibrary(`${server.url}/base`, 'jf')], 'creep radiohead');
  assert.equal(tracks[0].durationMs, 1000);
  assert.equal(tracks[0].artist, 'Radiohead');
});

for (const extension of ['flac', 'mp3', 'm4a']) {
  test(`plays ${extension} from Plex as Discord audio`, async (t) => {
    const server = await plex(SONGS, makeTone(extension));
    const relay = new AudioRelay();
    await relay.start();
    t.after(() => {
      server.close();
      relay.stop();
    });
    const library = new PlexLibrary(server.url, 'plex-token');
    const [track] = await library.search('creep', 1);
    const local = relay.add(await library.source(track));
    const work = transcode(local.url);
    assert.ok(!work.process.spawnargs.join(' ').includes('plex-token'));
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    const resource = createAudioResource(work.audio, { inputType: StreamType.OggOpus });
    player.play(resource);
    await once(player, AudioPlayerStatus.Idle);
    assert.equal(work.problem(), '');
    assert.ok(resource.playbackDuration > 1800, `played ${resource.playbackDuration} ms`);
    local.remove();
    assert.equal((await fetch(local.url)).status, 404);
  });
}
