import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface Probe {
  title: string;
  artist: string;
  album: string;
  durationMs: number;
}

/** Reads a file's tags and length, or undefined when it is not playable audio. */
export async function probe(path: string): Promise<Probe | undefined> {
  try {
    const { stdout } = await run(
      process.env.FFPROBE_PATH || 'ffprobe',
      [
        '-v', 'error', '-show_entries', 'format=duration:format_tags:stream=codec_type:stream_tags',
        '-of', 'json', `file:${path}`,
      ],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const data = JSON.parse(stdout) as {
      format?: { duration?: string; tags?: Record<string, string> };
      streams?: { codec_type?: string; tags?: Record<string, string> }[];
    };
    const audio = data.streams?.find((stream) => stream.codec_type === 'audio');
    if (!audio) return undefined;
    const tags: Record<string, string> = {};
    // Ogg files keep their tags on the stream.
    for (const group of [audio.tags, data.format?.tags]) {
      for (const [key, value] of Object.entries(group ?? {})) tags[key.toLowerCase()] = value;
    }
    return {
      title: tags.title ?? '',
      artist: tags.artist ?? tags.album_artist ?? '',
      album: tags.album ?? '',
      durationMs: Math.round(Number(data.format?.duration ?? 0) * 1000),
    };
  } catch {
    return undefined;
  }
}
