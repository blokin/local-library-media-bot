/** A song someone can ask for, as MusicBrainz knows it. */
export interface MissingSong {
  recordingId: string;
  title: string;
  artist: string;
  /** Where the song will be filed. */
  album: string;
  year: string;
  durationMs?: number;
  /** Names of singles and albums it came out on, the likeliest first. */
  releases: string[];
}

export interface Release {
  title: string;
  size: number;
  protocol: string;
  downloadUrl: string;
}

export type DownloadState = { state: 'working' } | { state: 'done'; folder: string } | { state: 'failed'; reason: string };

/** A download app. Each handles one kind of release. */
export interface Downloader {
  readonly protocol: string;
  readonly name: string;
  test(): Promise<string>;
  /** Starts a download called `jobName` and returns the app's id for it. */
  add(release: Release, jobName: string): Promise<string>;
  /** `folder` is the path as the download app sees it. */
  state(id: string): Promise<DownloadState>;
  /** Takes the download off the app's lists, stopping it if it is still running. */
  forget(id: string): Promise<void>;
}
