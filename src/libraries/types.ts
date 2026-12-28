export interface Track {
  /** Which library holds it, such as `plex`. */
  library: string;
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
}

export interface RemoteAudio {
  url: URL;
  headers: Record<string, string>;
}

export type AudioSource = RemoteAudio | { file: string };

export interface Library {
  readonly key: string;
  readonly name: string;
  /** Checks the connection and says what was found. */
  test(): Promise<string>;
  search(term: string, limit: number): Promise<Track[]>;
  source(track: Track): Promise<AudioSource>;
  rescan(): Promise<void>;
  /** Takes in one new file at once, for libraries that can. */
  added?(file: string): Promise<Track | undefined>;
}
