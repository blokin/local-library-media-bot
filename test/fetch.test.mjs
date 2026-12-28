import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { SongFetcher } from '../dist/fetch/fetcher.js';
import { fileSong, fit, locate, pickSong, removeDownload, safeName } from '../dist/fetch/files.js';
import { MusicBrainz, rankRecordings } from '../dist/fetch/musicbrainz.js';
import { Prowlarr } from '../dist/fetch/prowlarr.js';
import { rankReleases, searchQueries } from '../dist/fetch/rank.js';
import { Sabnzbd } from '../dist/fetch/sabnzbd.js';
import { PlexLibrary } from '../dist/libraries/plex.js';
import { RequestLimit, fetchMissing } from '../dist/requests.js';
import { plex, serve, song as plexSong, tempDir } from './helpers.mjs';

const MB = 1024 * 1024;
const signal = new AbortController().signal;
const HALO = {
  recordingId: 'r1', title: 'Halo', artist: 'Beyoncé', album: 'I Am… Sasha Fierce', year: '2008',
  durationMs: 2000, releases: ['I Am… Sasha Fierce', 'Halo'],
};

function tone(path, seconds, tags = {}, cover = false) {
  const metadata = Object.entries(tags).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);
  const ffmpeg = (...args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
  ffmpeg('-f', 'lavfi', '-i', `sine=duration=${seconds}`, ...metadata, path);
  if (!cover) return;
  const bare = join(tempDir(), basename(path));
  const picture = join(tempDir(), 'cover.jpg');
  renameSync(path, bare);
  ffmpeg('-f', 'lavfi', '-i', 'color=red:size=16x16', '-frames:v', '1', picture);
  ffmpeg('-i', bare, '-i', picture, '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v', 'attached_pic', path);
}

const probe = (path) =>
  JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path]).toString());

test('puts the studio recording first and leaves out versions nobody asked for', () => {
  const recording = (id, title, artist, groups, extra = {}) => ({
    id, title, length: 1000, 'artist-credit': [{ name: artist }], ...extra,
    releases: groups.map(([name, types, count = 1, status = 'Official', date = '1993-02-22']) =>
      Array.from({ length: count }, () => ({ title: name, status, date, 'release-group': { title: name, 'primary-type': 'Album', 'secondary-types': types } })),
    ).flat(),
  });
  const list = [
    recording('cover', 'Creep (Radiohead)', 'Some Duo', [['Covers', null, 40]]),
    recording('live', 'Creep', 'Radiohead', [['Tour', ['Live'], 9]], { disambiguation: 'live, 1994: Astoria' }),
    recording('video', 'Creep', 'Radiohead', [['Pablo Honey', null, 9]], { video: true }),
    recording('boot', 'Creep', 'Radiohead', [['Bends', null, 9, 'Bootleg']]),
    recording('studio', 'Creep', 'Radiohead', [['The Best Of', ['Compilation'], 30], ['Pablo Honey', null, 5]], { disambiguation: 'stereo mix' }),
  ];
  const [first, ...rest] = rankRecordings('creep radiohead', list);
  assert.deepEqual([first.recordingId, first.album, first.year], ['studio', 'Pablo Honey', '1993']);
  assert.deepEqual(rest.map((song) => song.recordingId), ['cover']);
  assert.equal(rankRecordings('creep live radiohead', [list[1]])[0].recordingId, 'live');
});

test('tries again when MusicBrainz is busy', async (t) => {
  let calls = 0;
  const server = await serve(({ url }) => {
    calls++;
    if (calls < 3) return { status: 503, json: { error: 'busy' } };
    assert.match(url.searchParams.get('query'), /recording:"halo" OR artist:"halo"/);
    return { json: { recordings: [] } };
  });
  t.after(server.close);
  assert.deepEqual(await new MusicBrainz(server.url, 1).search('halo beyonce'), []);
  calls = -9;
  await assert.rejects(new MusicBrainz(server.url, 1).search('halo'), /busy right now/);
});

test('ranks singles before albums and drops what cannot be the song', () => {
  const song = { ...HALO, durationMs: 262_000 };
  const release = (title, mb) => ({ title, size: mb * MB, protocol: 'usenet', downloadUrl: title });
  const releases = [
    release('Beyonce-I_Am_Sasha_Fierce-CD-FLAC-2008-GRP', 400),
    release('Beyonce - Halo (2008) MP3', 9),
    release('Beyoncé - Halo [FLAC]', 30),
    release('Beyonce - Halo Karaoke [FLAC]', 30),
    release('Beyonce - Halo Live 2009 FLAC', 30),
    release('Beyonce - Halo [FLAC] sample', 1),
    release('Texas - Halo [FLAC]', 30),
    release('Beyonce Discography FLAC I Am Sasha Fierce', 2000),
    release('Beyonce - Lemonade [FLAC]', 300),
  ];
  const names = (quality) => rankReleases(song, releases, quality).map((entry) => entry.size / MB);
  assert.deepEqual(names('lossless'), [30, 9, 400]);
  assert.deepEqual(names('small'), [9, 30, 400]);
  assert.deepEqual(searchQueries({ ...song, artist: 'Beyoncé feat. Someone' }), ['beyonce halo', 'beyonce i am sasha fierce']);
});

test('tells the right song from others', () => {
  const file = (title, artist, durationMs) => ({ title, artist, durationMs });
  const song = { ...HALO, durationMs: 262_000 };
  assert.ok(fit(song, '/x/01.flac', file('Halo', 'Beyonce', 261_000)) > 0);
  assert.ok(fit(song, '/x/01.flac', file('HALO (feat. Someone)', 'Beyoncé', 262_000)) > 0);
  assert.ok(fit(song, '/x/05 - Beyonce - Halo.mp3', file('', '', 262_000)) > 0);
  assert.equal(fit(song, '/x/01.flac', file('Halo', 'Beyonce', 300_000)), 0, 'length');
  assert.equal(fit(song, '/x/01.flac', file('Halo', 'Texas', 262_000)), 0, 'artist');
  assert.equal(fit(song, '/x/halo.flac', file('Diva', 'Beyoncé', 262_000)), 0, 'title');
  assert.equal(fit({ ...song, durationMs: undefined }, '/x/halo.mp3', file('', '', 262_000)), 0, 'no evidence');
});

test('names and folders stay inside where they belong', async () => {
  assert.equal(safeName('../../etc'), '_.._etc');
  assert.equal(safeName('AC/DC: Live?'), 'AC_DC_ Live_');
  assert.equal(safeName('...'), '_');
  assert.ok(Buffer.byteLength(safeName('é'.repeat(400))) <= 180);

  const root = tempDir();
  const outside = tempDir();
  mkdirSync(join(root, 'music/lmb-1'), { recursive: true });
  symlinkSync(outside, join(root, 'escape'));
  assert.equal(await locate(root, '/config/Downloads/complete/music/lmb-1'), join(root, 'music/lmb-1'));
  assert.equal(await locate(root, 'C:\\sab\\music\\lmb-1'), join(root, 'music/lmb-1'));
  for (const path of ['/data/escape', '/../..', '', '/nothing/here']) assert.equal(await locate(root, path), undefined, path);
  await removeDownload(join(root, 'music'), 'lmb-1');
  assert.ok(existsSync(join(root, 'music/lmb-1')), 'only a folder with our name is deleted');
});

for (const extension of ['flac', 'mp3', 'm4a']) {
  test(`tags and files ${extension} without replacing anything`, async () => {
    const downloads = tempDir();
    const music = tempDir();
    const source = join(downloads, `05 halo.${extension}`);
    tone(source, 2, { title: 'halo', artist: 'beyonce', track: '5' }, true);
    tone(join(downloads, `01 diva.${extension}`), 2, { title: 'Diva', artist: 'Beyoncé' });
    assert.equal(await pickSong(HALO, downloads), source);
    const target = await fileSong(HALO, source, music);
    assert.equal(target, join(music, 'Beyoncé', 'I Am… Sasha Fierce (2008)', `Halo.${extension}`));
    const { format, streams } = probe(target);
    assert.equal(format.tags.artist ?? format.tags.ARTIST, 'Beyoncé');
    assert.equal(format.tags.title ?? format.tags.TITLE, 'Halo');
    assert.ok(Math.abs(Number(format.duration) - 2) < 0.2, `length ${format.duration}`);
    assert.ok(streams.some((stream) => stream.codec_type === 'video'), 'the cover is kept');
    writeFileSync(target, 'mine');
    await fileSong(HALO, source, music);
    assert.deepEqual(readdirSync(join(target, '..')), [`Halo.${extension}`]);
    assert.equal(readFileSync(target, 'utf8'), 'mine', 'the file already there was left alone');
  });
}

/** Prowlarr and SABnzbd stand-ins. `contents` maps a release to what its download holds. */
async function usenet(releases, contents) {
  const downloads = tempDir();
  const jobs = new Map();
  const log = [];
  const prowlarr = await serve(({ url, headers }) => {
    if (url.pathname.startsWith('/nzb/')) return Buffer.from(`<?xml version="1.0"?><nzb>${url.pathname.slice(5)}</nzb>`);
    if (headers['x-api-key'] !== 'pk') return { status: 401 };
    if (url.pathname === '/api/v1/indexer') return { json: [{ name: 'Geek', enable: true, protocol: 'usenet' }] };
    log.push(url.searchParams.get('query'));
    const json = releases.map(({ id, ...release }) => ({ protocol: 'usenet', ...release, downloadUrl: `${prowlarr.url}/nzb/${id}` }));
    return { json };
  });
  const sab = await serve(
    ({ url, text }) => {
      const query = Object.fromEntries(url.searchParams);
      if (query.apikey !== 'sk') return { json: { status: false, error: 'API Key Incorrect' } };
      if (query.mode === 'get_cats') return { json: { categories: ['*', 'music'] } };
      if (query.mode === 'addfile') {
        const id = `nzo_${jobs.size}`;
        jobs.set(id, { name: query.nzbname, release: /<nzb>(.*)<\/nzb>/.exec(text)[1], cat: query.cat, polls: 0 });
        return { json: { status: true, nzo_ids: [id] } };
      }
      const job = jobs.get(query.nzo_ids ?? query.value);
      if (query.name === 'delete') {
        job.forgotten = true;
        return { json: { status: true } };
      }
      if (query.mode === 'queue') return { json: { queue: { slots: job.polls++ < 2 ? [{ nzo_id: query.nzo_ids }] : [] } } };
      const make = contents[job.release];
      const slot = { nzo_id: query.nzo_ids, status: 'Failed', fail_message: 'Aborted, cannot be completed' };
      if (make) {
        const folder = join(downloads, 'music', job.name);
        mkdirSync(folder, { recursive: true });
        make(folder);
        Object.assign(slot, { status: 'Completed', storage: `/config/complete/music/${job.name}` });
      }
      return { json: { history: { slots: [slot] } } };
    },
    { raw: true },
  );
  return {
    downloads, jobs, log,
    prowlarr: new Prowlarr(prowlarr.url, 'pk'),
    sab: new Sabnzbd(sab.url, 'sk', 'music'),
    sabUrl: sab.url,
    close: () => (prowlarr.close(), sab.close()),
  };
}

const RELEASES = [
  { id: 'broken', title: 'Beyonce - Halo FLAC', size: MB },
  { id: 'wrong', title: 'Beyonce - Halo [FLAC] WEB', size: MB * 0.5 },
  { id: 'album', title: 'Beyonce - I Am Sasha Fierce FLAC', size: MB * 3 },
  { id: 'torrent', title: 'Beyonce - Halo FLAC torrent', size: MB, protocol: 'torrent' },
];

test('goes from a missing song to one Plex can play, past two bad downloads', async (t) => {
  const net = await usenet(RELEASES, {
    wrong: (folder) => tone(join(folder, 'halo.flac'), 1, { title: 'Halo', artist: 'Texas' }),
    album: (folder) => {
      mkdirSync(join(folder, 'CD1'));
      tone(join(folder, 'CD1', '01.flac'), 2, { title: 'If I Were a Boy', artist: 'Beyoncé' });
      tone(join(folder, 'CD1', '02.flac'), 2, { title: 'Halo', artist: 'Beyoncé' });
    },
  });
  const shelf = [];
  const media = await plex(shelf);
  t.after(() => (net.close(), media.close()));
  const music = tempDir();
  const fetcher = new SongFetcher(undefined, net.prowlarr, [net.sab], {
    downloadsFolder: net.downloads, musicFolder: music, quality: 'lossless', pollMs: 5,
  });
  const library = new PlexLibrary(media.url, 'plex-token');
  const work = fetchMissing(fetcher, [library], HALO, signal, { pollMs: 10, scanMs: 5_000 });
  const file = join(music, 'Beyoncé', 'I Am… Sasha Fierce (2008)', 'Halo.flac');
  while (!media.calls.rescans) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(existsSync(file), 'the song is in place before the scan');
  shelf.push(plexSong('9', 'Halo', 'Beyoncé'));
  assert.equal((await work).track.id, '9');

  const tried = [...net.jobs.values()];
  assert.deepEqual(tried.map((job) => job.release), ['wrong', 'broken', 'album']);
  assert.ok(tried.every((job) => job.forgotten && job.cat === 'music'));
  assert.deepEqual(net.log, ['beyonce halo']);
  assert.deepEqual(readdirSync(join(net.downloads, 'music')), [], 'downloads are cleaned up');
});

test('says why a song could not be fetched', async (t) => {
  const net = await usenet([RELEASES[0]], {});
  t.after(net.close);
  const music = tempDir();
  const settings = { downloadsFolder: net.downloads, musicFolder: music, quality: 'lossless', pollMs: 1 };
  const fetchWith = (changes, sab = net.sab) =>
    new SongFetcher(undefined, net.prowlarr, [sab], { ...settings, ...changes }).fetch(HALO, signal);
  assert.match((await fetchWith({})).problem, /download failed/);
  await assert.rejects(fetchWith({ musicFolder: join(music, 'gone') }), /music folder/);
  assert.match((await fetchWith({}, new Sabnzbd(net.sabUrl, 'bad', ''))).problem, /refused the key/);
  await assert.rejects(new Sabnzbd(net.sabUrl, 'sk', 'nope').test(), /no category/);
  assert.match(await net.prowlarr.test(), /Geek/);
});

test('limits requests per person per day', () => {
  const limit = new RequestLimit(2);
  assert.deepEqual([limit.take('a', 0), limit.take('a', 1), limit.take('a', 2), limit.take('b', 2)], [true, true, false, true]);
  assert.equal(limit.take('a', 24 * 60 * 60_000 + 1), true);
});
