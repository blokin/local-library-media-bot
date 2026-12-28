import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MusicBot } from '../dist/bot.js';

/** An interaction with only what the bot reads; `said` collects its answers. */
function interaction(fields, member) {
  const said = [];
  const answer = async (message) => void said.push(typeof message === 'string' ? { content: message } : message);
  return {
    said,
    user: { id: member.id },
    member,
    guildId: 'g',
    channelId: 'text',
    inCachedGuild: () => true,
    deferReply: async function () { this.deferred = true; },
    deferUpdate: async function () { this.deferred = true; },
    reply: answer,
    editReply: answer,
    ...fields,
  };
}

const play = (query, member) =>
  interaction({ commandName: 'play', options: { getString: () => query } }, member);

function setUp(services) {
  const bot = new MusicBot({ libraries: [], requestsPerDay: 1, ...services }, undefined);
  const posted = [];
  bot.say = async (_channel, content) => void posted.push(content);
  return { bot, posted };
}

const inVoice = { id: 'u1', guild: { id: 'g' }, voice: { channel: { id: 'v' } } };

test('offers a missing song, lets only the asker pick it and says when it arrives', async () => {
  const song = { recordingId: 'r1', title: 'Halo *x*', artist: 'Beyoncé', album: 'I Am', year: '', releases: [] };
  let shelf = [];
  const library = {
    key: 'plex', name: 'Plex', rescan: async () => undefined,
    search: async () => shelf,
  };
  const fetcher = {
    search: async () => [song],
    fetch: async () => {
      shelf = [{ library: 'plex', id: '1', title: 'Halo x', artist: 'Beyoncé', album: '', durationMs: 0 }];
      return { path: '/music/halo.flac' };
    },
  };
  const { bot, posted } = setUp({ libraries: [library], fetcher });
  const asked = play('halo beyonce', { ...inVoice });
  await bot.command(asked);
  const menu = asked.said[0].components[0].toJSON().components[0];
  assert.equal(menu.options[0].description, 'Beyoncé, from I Am');

  const pick = (member) => interaction({ customId: menu.custom_id, values: ['0'] }, member);
  const other = pick({ ...inVoice, id: 'u2' });
  await bot.picked(other);
  assert.match(other.said[0].content, /Only the person/);

  const left = { ...inVoice, voice: { channel: null } };
  const mine = pick(left);
  await bot.picked(mine);
  assert.match(mine.said[0].content, /Requested \*\*Halo \\\*x\\\*\*\*/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(posted[0], /<@u1> .* is in the library now/);

  const again = pick(left);
  await bot.picked(again);
  assert.match(again.said[0].content, /expired/);

  shelf = [];
  const second = play('halo beyonce', inVoice);
  await bot.command(second);
  const limited = interaction({ customId: second.said[0].components[0].toJSON().components[0].custom_id, values: ['0'] }, left);
  await bot.picked(limited);
  assert.match(limited.said[0].content, /all your requests/);
});

test('answers plainly when it cannot play', async () => {
  const broken = { key: 'plex', name: 'Plex', search: async () => { throw new Error('down'); } };
  const cases = [
    [{ libraries: [broken] }, { ...inVoice, voice: { channel: null } }, /Join a voice channel/],
    [{}, inVoice, /No music/],
    [{ libraries: [broken], fetcher: {} }, inVoice, /Plex could not be searched/],
    [{ libraries: [{ ...broken, search: async () => [] }] }, inVoice, /isn't in the library/],
  ];
  for (const [services, member, expected] of cases) {
    const asked = play('song', member);
    await setUp(services).bot.command(asked);
    assert.match(asked.said[0].content, expected);
  }
});
