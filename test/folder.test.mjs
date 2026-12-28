import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { FolderLibrary, nameFromPath } from '../dist/libraries/folder.js';
import { findTracks } from '../dist/match.js';
import { fetchMissing } from '../dist/requests.js';
import { transcode } from '../dist/transcode.js';
import { tempDir } from './helpers.mjs';

function tone(path, tags = {}) {
  mkdirSync(join(path, '..'), { recursive: true });
  const metadata = Object.entries(tags).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', ...metadata, path]);
}

async function open(root, index = join(tempDir(), 'index.json')) {
  const library = new FolderLibrary(root, index);
  await library.start();
  await library.rescan();
  return { library, index };
}

test('reads names from paths when tags are missing', () => {
  const cases = {
    'Radiohead/Pablo Honey/02 - Creep.flac': ['Creep', 'Radiohead', 'Pablo Honey'],
    'Radiohead/Pablo Honey/1-02 Creep.mp3': ['Creep', 'Radiohead', 'Pablo Honey'],
    'Radiohead - Creep.mp3': ['Creep', 'Radiohead', ''],
    'Mixed/03. Queen - Radio_Ga_Ga.ogg': ['Radio Ga Ga', 'Queen', ''],
    'Prince/1999.mp3': ['1999', 'Prince', ''],
    'The National/99 Problems.mp3': ['Problems', 'The National', ''],
  };
  for (const [path, expected] of Object.entries(cases)) {
    const { title, artist, album } = nameFromPath(path.replaceAll('/', sep));
    assert.deepEqual([title, artist, album], expected, path);
  }
});

test('finds, plays and keeps up with a music folder', async () => {
  const root = tempDir();
  const outside = tempDir();
  tone(join(root, 'a', 'one.flac'), { title: 'Creep', artist: 'Radiohead', album: 'Pablo Honey' });
  tone(join(root, 'Queen', 'Jazz', '12 - Dont Stop Me Now.mp3'));
  tone(join(root, '.half.flac'), { title: 'Creep', artist: 'Half written' });
  tone(join(outside, 'x.flac'), { title: 'Outside', artist: 'Outside' });
  symlinkSync(outside, join(root, 'link'));
  writeFileSync(join(root, 'broken.mp3'), 'not audio');
  writeFileSync(join(root, 'cover.jpg'), 'x');

  const { library, index } = await open(root);
  assert.equal(library.status.songs, 2);
  const best = async (query, options) => (await findTracks([library], query, options)).tracks[0];
  assert.equal((await best('radiohead creep')).album, 'Pablo Honey');
  assert.equal((await best("don't stop me now by queen")).artist, 'Queen');
  assert.equal((await best('radioh', { partial: true })).title, 'Creep');
  assert.equal(await best('creep metallica'), undefined);

  const { file } = await library.source(await best('creep'));
  const work = transcode(file);
  let bytes = 0;
  for await (const chunk of work.audio) bytes += chunk.length;
  assert.equal(work.problem(), '');
  assert.ok(bytes > 1000);

  // Renamed, changed and deleted files.
  const old = await best('creep');
  renameSync(join(root, 'a'), join(root, 'b'));
  await assert.rejects(library.source(old), /no longer/);
  tone(join(root, 'Queen', 'Jazz', '12 - Dont Stop Me Now.mp3'), { title: 'Bicycle Race', artist: 'Queen' });
  await library.rescan();
  assert.equal(library.status.songs, 2);
  assert.ok((await library.source(await best('creep'))).file.includes(`${sep}b${sep}`));
  assert.equal((await best('bicycle race')).title, 'Bicycle Race');

  // The saved index is enough on its own, and a vanished folder does not empty it.
  await library.stop();
  assert.ok(readFileSync(index, 'utf8').includes('Bicycle Race'));
  rmSync(root, { recursive: true });
  const again = await open(root, index);
  assert.equal(again.library.status.songs, 2);
  assert.match(again.library.status.problem, /missing/);
  await assert.rejects(again.library.test(), /missing/);
  await again.library.stop();
});

test('queues a fetched song without a scan', async () => {
  const root = tempDir();
  const { library } = await open(root);
  const file = join(root, 'Beyoncé', 'Album', 'Halo.flac');
  const fetcher = {
    fetch: async () => {
      tone(file, { title: 'Halo', artist: 'Beyoncé' });
      return { path: file };
    },
  };
  let rescans = 0;
  const other = { key: 'plex', rescan: async () => void rescans++, search: () => assert.fail('not needed') };
  const outcome = await fetchMissing(fetcher, [library, other], { title: 'Halo' }, new AbortController().signal);
  assert.equal(outcome.track.title, 'Halo');
  assert.equal((await library.source(outcome.track)).file, file);
  assert.equal(rescans, 1);
  await library.stop();
});
