import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  type VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import type { AudioRelay } from './audio-relay.js';
import type { Library } from './libraries/types.js';
import { Queue, type QueueItem } from './queue.js';
import { type Transcode, transcode } from './transcode.js';

const IDLE_LEAVE_MS = 5 * 60_000;

interface SessionEvents {
  playing(item: QueueItem): void;
  failed(item: QueueItem, reason: string): void;
  ended(): void;
}

/** One Discord server's voice connection, player and queue. */
export class Session {
  readonly queue = new Queue();
  private readonly player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
  private readonly connection: VoiceConnection;
  private transcoding?: Transcode;
  private removeSource?: () => void;
  private idleTimer?: NodeJS.Timeout;
  private heard = false;
  private advancing = false;
  private closed = false;

  constructor(
    readonly channelId: string,
    channel: VoiceBasedChannel,
    private readonly libraries: () => Library[],
    private readonly relay: AudioRelay,
    private readonly events: SessionEvents,
  ) {
    this.connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    this.connection.subscribe(this.player);
    this.connection.on('error', (error) => console.error('Voice connection error:', error.message));
    this.connection.on(VoiceConnectionStatus.Disconnected, () => void this.recover());
    this.player.on(AudioPlayerStatus.Idle, () => void this.advance());
    this.player.on('error', (error) => console.error('Playback error:', error.message));
    this.waitThenLeave();
  }

  /** Waits for the voice connection, so a missing permission is reported at once. */
  async ready(): Promise<void> {
    await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000);
  }

  private async recover(): Promise<void> {
    try {
      // Discord drops the connection briefly when the bot is moved to another channel.
      await Promise.race([
        entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(this.connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      this.close();
    }
  }

  add(item: QueueItem): number | undefined {
    const position = this.queue.add(item);
    if (position !== undefined && !this.queue.current) void this.advance();
    return position;
  }

  private async advance(): Promise<void> {
    if (this.advancing || this.closed) return;
    this.advancing = true;
    try {
      for (;;) {
        const finished = this.queue.current;
        const problem = this.transcoding?.problem();
        const heard = this.transcoding !== undefined && this.heard;
        this.release();
        if (finished && problem && !heard) this.events.failed(finished, 'the file could not be played');
        if (problem) console.error('ffmpeg:', problem);

        const item = this.queue.next();
        if (!item) {
          this.waitThenLeave();
          return;
        }
        clearTimeout(this.idleTimer);
        try {
          if (await this.play(item)) return;
        } catch (error) {
          this.events.failed(item, error instanceof Error ? error.message : 'something went wrong');
        }
      }
    } finally {
      this.advancing = false;
    }
  }

  /** Returns false when the song was skipped or the session closed before it started. */
  private async play(item: QueueItem): Promise<boolean> {
    const library = this.libraries().find((entry) => entry.key === item.track.library);
    if (!library) throw new Error('that media server is no longer connected');
    const source = await library.source(item.track);
    if (this.closed || this.queue.current !== item) return false;
    let input: string;
    if ('file' in source) input = source.file;
    else ({ url: input, remove: this.removeSource } = this.relay.add(source));
    this.transcoding = transcode(input);
    this.heard = false;
    const resource = createAudioResource(this.transcoding.audio, { inputType: StreamType.OggOpus });
    resource.playStream.once('data', () => {
      this.heard = true;
    });
    this.player.play(resource);
    this.events.playing(item);
    return true;
  }

  private release(): void {
    this.transcoding?.process.kill('SIGKILL');
    this.transcoding = undefined;
    this.removeSource?.();
    this.removeSource = undefined;
  }

  skip(): QueueItem | undefined {
    const skipped = this.queue.current;
    // With nothing playing yet, clearing the current song stops it from starting.
    if (skipped && !this.player.stop(true)) this.queue.current = undefined;
    return skipped;
  }

  pause(): boolean {
    return this.player.pause();
  }

  resume(): boolean {
    return this.player.unpause();
  }

  get paused(): boolean {
    return this.player.state.status === AudioPlayerStatus.Paused;
  }

  private waitThenLeave(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), IDLE_LEAVE_MS);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.queue.clear();
    this.player.stop(true);
    this.release();
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    this.events.ended();
  }
}
