import type { AudioRelay } from './audio-relay.js';
import { MusicBot } from './bot.js';
import type { Settings } from './config.js';
import { FolderLibrary, type FolderStatus } from './libraries/folder.js';
import { makeFetcher, makeLibraries } from './services.js';

export type BotStatus =
  | { state: 'off' }
  | { state: 'starting' }
  | { state: 'on'; name: string; servers: number; invite: string }
  | { state: 'failed'; problem: string };

/** Keeps one bot running with the latest settings. */
export class BotRunner {
  private bot?: MusicBot;
  private folder?: FolderLibrary;
  private phase: 'off' | 'starting' | 'on' | 'failed' = 'off';
  private problem = '';
  private work: Promise<void> = Promise.resolve();

  constructor(
    private readonly relay: AudioRelay,
    private readonly indexFile: string,
  ) {}

  /** Restarts run one after another, so two saves never leave two bots signed in. */
  restart(settings: Settings): Promise<void> {
    this.work = this.work.then(() => this.replace(settings));
    return this.work;
  }

  private async replace(settings: Settings): Promise<void> {
    await this.bot?.stop().catch(() => undefined);
    this.bot = undefined;
    this.phase = 'off';
    await this.useFolder(settings.folders.music);
    if (!settings.discord.token) return;

    this.phase = 'starting';
    const bot = new MusicBot(
      { libraries: makeLibraries(settings, this.folder), fetcher: makeFetcher(settings), requestsPerDay: settings.requestsPerDay },
      this.relay,
    );
    try {
      await bot.start(settings.discord.token);
      this.bot = bot;
      this.phase = 'on';
      console.log(`Signed in to Discord as ${bot.status?.name}`);
    } catch (error) {
      await bot.stop().catch(() => undefined);
      this.phase = 'failed';
      const code = (error as { code?: unknown }).code;
      this.problem =
        code === 'TokenInvalid' ? 'Discord refused the bot token' : 'Discord could not be reached. See the app log';
      console.error('Discord sign-in failed:', error instanceof Error ? error.message : error);
    }
  }

  /** The index is kept while the folder stays the same. */
  private async useFolder(path: string): Promise<void> {
    if (this.folder?.root === path) return;
    await this.folder?.stop();
    this.folder = path ? new FolderLibrary(path, this.indexFile) : undefined;
    await this.folder?.start();
  }

  get music(): FolderStatus | undefined {
    return this.folder?.status;
  }

  /** Starts a scan without waiting for it. */
  scan(): boolean {
    void this.folder?.rescan();
    return this.folder !== undefined;
  }

  get status(): BotStatus {
    if (this.phase === 'failed') return { state: 'failed', problem: this.problem };
    if (this.phase !== 'on') return { state: this.phase };
    const status = this.bot?.status;
    return status ? { state: 'on', ...status } : { state: 'starting' };
  }

  async stop(): Promise<void> {
    await this.work;
    await this.bot?.stop().catch(() => undefined);
    await this.folder?.stop();
  }
}
