import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  type GuildMember,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
  type VoiceBasedChannel,
  escapeMarkdown,
} from 'discord.js';
import type { AudioRelay } from './audio-relay.js';
import type { SongFetcher } from './fetch/fetcher.js';
import type { MissingSong } from './fetch/types.js';
import { ServiceError } from './http.js';
import type { Library, Track } from './libraries/types.js';
import { findTracks } from './match.js';
import { RequestLimit, fetchMissing } from './requests.js';
import { Session } from './session.js';

const PICK_PREFIX = 'track:';
const REQUEST_PREFIX = 'request:';
const OFFER_MS = 10 * 60_000;
const MAX_REMEMBERED = 2_000;
/** View channel, send messages, connect and speak. */
const PERMISSIONS = '3148800';

const COMMANDS = [
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song from the library, or request it if it is missing')
    .addStringOption((option) =>
      option
        .setName('song')
        .setDescription('Song title, with the artist if you know it')
        .setRequired(true)
        .setMaxLength(200)
        .setAutocomplete(true),
    ),
  new SlashCommandBuilder().setName('queue').setDescription('Show what is playing and what comes next'),
  new SlashCommandBuilder().setName('skip').setDescription('Skip the current song'),
  new SlashCommandBuilder().setName('pause').setDescription('Pause the music'),
  new SlashCommandBuilder().setName('resume').setDescription('Carry on playing'),
  new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Take a song out of the queue')
    .addIntegerOption((option) =>
      option.setName('position').setDescription('Its number in /queue').setRequired(true).setMinValue(1),
    ),
  new SlashCommandBuilder().setName('stop').setDescription('Clear the queue and leave the voice channel'),
].map((command) => command.setDMPermission(false).toJSON());

export interface BotServices {
  libraries: Library[];
  fetcher?: SongFetcher;
  requestsPerDay: number;
}

const cut = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);
const label = (item: { title: string; artist: string }) =>
  `**${escapeMarkdown(cut(item.title, 150))}** by ${escapeMarkdown(cut(item.artist, 100))}`;

/** A message for the person, as opposed to a fault in the bot. */
class Notice extends Error {}

export class MusicBot {
  private readonly client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    // Song names come from outside, so they must never ping anyone.
    allowedMentions: { parse: [] },
  });
  private readonly sessions = new Map<string, Session>();
  private readonly offers = new Map<string, { userId: string; songs: MissingSong[]; expires: number }>();
  private readonly remembered = new Map<string, Track>();
  private readonly fetching = new Set<string>();
  private readonly limit: RequestLimit;
  private readonly stopping = new AbortController();

  constructor(
    private readonly services: BotServices,
    private readonly relay: AudioRelay,
  ) {
    this.limit = new RequestLimit(services.requestsPerDay);
    this.client.on(Events.Error, (error) => console.error('Discord error:', error.message));
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isAutocomplete()) void this.suggest(interaction).catch(() => undefined);
      else if (interaction.isChatInputCommand()) void this.command(interaction);
      else if (interaction.isStringSelectMenu() && interaction.customId.startsWith(REQUEST_PREFIX)) {
        void this.picked(interaction);
      }
    });
  }

  async start(token: string): Promise<void> {
    const ready = new Promise<void>((resolve, reject) => {
      this.client.once(Events.ClientReady, (client) => {
        client.application.commands.set(COMMANDS).then(() => resolve(), reject);
      });
    });
    // Keeps a failed sign-in from also being reported as an unhandled rejection.
    ready.catch(() => undefined);
    await this.client.login(token);
    await ready;
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    for (const session of [...this.sessions.values()]) session.close();
    await this.client.destroy();
  }

  get status(): { name: string; servers: number; invite: string } | undefined {
    if (!this.client.isReady()) return undefined;
    const invite = new URL('https://discord.com/oauth2/authorize');
    invite.searchParams.set('client_id', this.client.application.id);
    invite.searchParams.set('scope', 'bot applications.commands');
    invite.searchParams.set('permissions', PERMISSIONS);
    return { name: this.client.user.tag, servers: this.client.guilds.cache.size, invite: invite.href };
  }

  private remember(track: Track): string {
    const key = `${PICK_PREFIX}${track.library}:${track.id}`;
    this.remembered.delete(key);
    this.remembered.set(key, track);
    if (this.remembered.size > MAX_REMEMBERED) this.remembered.delete(this.remembered.keys().next().value!);
    return key;
  }

  private async suggest(interaction: AutocompleteInteraction): Promise<void> {
    const text = interaction.options.getFocused().trim();
    if (text.length < 2) return interaction.respond([]);
    // Discord drops suggestions that take longer than 3 seconds.
    const late = new Promise<Track[]>((resolve) => setTimeout(() => resolve([]), 2_500).unref());
    const found = findTracks(this.services.libraries, text, { partial: true }).then((result) => result.tracks);
    const tracks = await Promise.race([found, late]);
    await interaction.respond(
      tracks
        .slice(0, 10)
        .map((track) => ({ name: cut(`${track.title} by ${track.artist}`, 100), value: this.remember(track) }))
        .filter((choice) => choice.value.length <= 100),
    );
  }

  private async command(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inCachedGuild()) return;
    try {
      if (interaction.commandName === 'play') await this.play(interaction);
      else await interaction.reply(this.control(interaction));
    } catch (error) {
      await this.report(interaction, error);
    }
  }

  private async report(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction,
    error: unknown,
  ): Promise<void> {
    const known = error instanceof Notice || error instanceof ServiceError;
    if (!known) console.error('Command failed:', error);
    const content = known ? (error as Error).message : 'Something went wrong. The app log has the details.';
    const sent =
      interaction.deferred || interaction.replied
        ? interaction.editReply({ content, components: [] })
        : interaction.reply({ content, flags: MessageFlags.Ephemeral });
    await sent.catch(() => undefined);
  }

  /** The voice channel this person may control the music from. */
  private voiceChannel(member: GuildMember): VoiceBasedChannel {
    const channel = member.voice.channel;
    if (!channel) throw new Notice('Join a voice channel first.');
    const session = this.sessions.get(member.guild.id);
    if (session && session.channelId !== channel.id) {
      throw new Notice(`I'm already playing in <#${session.channelId}>. Join me there.`);
    }
    return channel;
  }

  private control(interaction: ChatInputCommandInteraction<'cached'>): string {
    const session = this.sessions.get(interaction.guildId);
    if (!session) return 'Nothing is playing.';
    if (interaction.commandName === 'queue') return this.describeQueue(session);

    this.voiceChannel(interaction.member);
    switch (interaction.commandName) {
      case 'skip': {
        const skipped = session.skip();
        return skipped ? `Skipped ${label(skipped.track)}.` : 'Nothing is playing.';
      }
      case 'pause':
        return session.pause() ? 'Paused. Use /resume to carry on.' : 'Nothing is playing.';
      case 'resume':
        return session.resume() ? 'Playing again.' : "The music isn't paused.";
      case 'remove': {
        const removed = session.queue.remove(interaction.options.getInteger('position', true));
        return removed ? `Removed ${label(removed.track)}.` : 'There is no song at that number.';
      }
      case 'stop':
        session.close();
        return 'Stopped and cleared the queue.';
      default:
        return "I don't know that command.";
    }
  }

  private describeQueue(session: Session): string {
    const { current, upcoming } = session.queue;
    if (!current) return 'Nothing is playing.';
    const lines = [`${session.paused ? 'Paused' : 'Now playing'}: ${label(current.track)}`];
    lines.push(...upcoming.slice(0, 5).map((item, index) => `${index + 1}. ${label(item.track)}`));
    if (upcoming.length > 5) lines.push(`and ${upcoming.length - 5} more`);
    return lines.join('\n');
  }

  private async play(interaction: ChatInputCommandInteraction<'cached'>): Promise<void> {
    const channel = this.voiceChannel(interaction.member);
    if (this.services.libraries.length === 0) throw new Notice('No music is connected yet.');
    await interaction.deferReply();

    const query = interaction.options.getString('song', true);
    let track = this.remembered.get(query);
    if (!track) {
      if (query.startsWith(PICK_PREFIX)) throw new Notice('That suggestion has expired. Please search again.');
      const result = await findTracks(this.services.libraries, query);
      track = result.tracks[0];
      // Requesting a song the library may already hold would waste a download.
      if (!track && result.failed.length > 0) {
        throw new Notice(`${result.failed.join(' and ')} could not be searched. Try again in a minute.`);
      }
    }
    if (track) {
      await interaction.editReply(await this.enqueue(channel, interaction.channelId, track, interaction.user.id));
      return;
    }
    await this.offer(interaction, query);
  }

  private async session(channel: VoiceBasedChannel, textChannelId: string): Promise<Session> {
    const guildId = channel.guild.id;
    const existing = this.sessions.get(guildId);
    if (existing) return existing;
    const session: Session = new Session(channel.id, channel, () => this.services.libraries, this.relay, {
      playing: (item) => void this.say(textChannelId, `Now playing: ${label(item.track)}`),
      failed: (item, reason) => void this.say(textChannelId, `Skipped ${label(item.track)}: ${reason}.`),
      ended: () => {
        if (this.sessions.get(guildId) === session) this.sessions.delete(guildId);
      },
    });
    this.sessions.set(guildId, session);
    try {
      await session.ready();
    } catch {
      session.close();
      throw new Notice("I couldn't join your voice channel. Check that I'm allowed to connect and speak there.");
    }
    return session;
  }

  private async enqueue(
    channel: VoiceBasedChannel,
    textChannelId: string,
    track: Track,
    userId: string,
  ): Promise<string> {
    const session = await this.session(channel, textChannelId);
    const busy = session.queue.current !== undefined;
    const position = session.add({ track, requestedBy: userId });
    if (position === undefined) throw new Notice('The queue is full.');
    return busy ? `Added ${label(track)} at number ${position}.` : `Starting ${label(track)}.`;
  }

  private async offer(interaction: ChatInputCommandInteraction<'cached'>, query: string): Promise<void> {
    const { fetcher, requestsPerDay } = this.services;
    if (!fetcher || requestsPerDay === 0) throw new Notice("That song isn't in the library.");
    const songs = (await fetcher.search(query)).slice(0, 5);
    if (songs.length === 0) throw new Notice("That song isn't in the library, and I couldn't find it to request.");

    const now = Date.now();
    for (const [id, offer] of this.offers) if (offer.expires < now) this.offers.delete(id);
    const id = randomUUID();
    this.offers.set(id, { userId: interaction.user.id, songs, expires: now + OFFER_MS });
    const menu = new StringSelectMenuBuilder()
      .setCustomId(REQUEST_PREFIX + id)
      .setPlaceholder('Pick the song to request')
      .addOptions(
        songs.map((song, index) => ({
          label: cut(song.title, 100),
          description: cut(song.album ? `${song.artist}, from ${song.album}` : song.artist, 100),
          value: String(index),
        })),
      );
    await interaction.editReply({
      content: "That song isn't in the library. Which one should I request?",
      components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
    });
  }

  private async picked(interaction: StringSelectMenuInteraction): Promise<void> {
    if (!interaction.inCachedGuild()) return;
    const id = interaction.customId.slice(REQUEST_PREFIX.length);
    const offer = this.offers.get(id);
    if (offer && offer.userId !== interaction.user.id) {
      const content = 'Only the person who searched can pick.';
      await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
      return;
    }
    try {
      await interaction.deferUpdate();
      const song = offer?.songs[Number(interaction.values[0])];
      const { fetcher } = this.services;
      if (!offer || offer.expires < Date.now() || !song || !fetcher) {
        throw new Notice('That list has expired. Please use /play again.');
      }
      this.offers.delete(id);
      if (this.fetching.has(song.recordingId)) throw new Notice(`${label(song)} is already on its way.`);
      if (!this.limit.take(interaction.user.id)) throw new Notice("You've used all your requests for today.");
      this.fetching.add(song.recordingId);
      await interaction.editReply({
        content: `Requested ${label(song)}. I'll queue it when it arrives.`,
        components: [],
      });
      void this.deliver(fetcher, song, interaction.member, interaction.channelId);
    } catch (error) {
      await this.report(interaction, error);
    }
  }

  private async deliver(fetcher: SongFetcher, song: MissingSong, member: GuildMember, textChannelId: string) {
    const mention = `<@${member.id}>`;
    const tell = (text: string) => this.say(textChannelId, `${mention} ${text}`, member.id);
    try {
      const outcome = await fetchMissing(fetcher, this.services.libraries, song, this.stopping.signal);
      if ('problem' in outcome) {
        this.limit.giveBack(member.id);
        await tell(`${label(song)} didn't make it: ${outcome.problem}.`);
        return;
      }
      const channel = member.voice.channel;
      const session = this.sessions.get(member.guild.id);
      if (!channel || (session && session.channelId !== channel.id)) {
        await tell(`${label(song)} is in the library now. Use /play when you want it.`);
        return;
      }
      await tell(`${label(song)} arrived. ${await this.enqueue(channel, textChannelId, outcome.track, member.id)}`);
    } catch (error) {
      if (this.stopping.signal.aborted) return;
      this.limit.giveBack(member.id);
      const known = error instanceof Notice || error instanceof ServiceError;
      if (!known) console.error('Request failed:', error);
      await tell(`${label(song)} didn't make it: ${known ? (error as Error).message : 'something went wrong'}`);
    } finally {
      this.fetching.delete(song.recordingId);
    }
  }

  /** Posts in a text channel. Playback carries on when the bot may not write there. */
  private async say(channelId: string, content: string, mentionUserId?: string): Promise<void> {
    const channel = this.client.channels.cache.get(channelId);
    if (!channel?.isSendable()) return;
    await channel
      .send({ content, allowedMentions: mentionUserId ? { users: [mentionUserId] } : { parse: [] } })
      .catch(() => undefined);
  }
}
