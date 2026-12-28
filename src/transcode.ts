import { type ChildProcess, spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

export interface Transcode {
  audio: Readable;
  process: ChildProcess;
  /** What ffmpeg complained about, if anything. */
  problem: () => string;
}

/** Turns a file or a local relay address into the Opus stream Discord plays. */
export function transcode(input: string): Transcode {
  const remote = input.startsWith('http:');
  const child = spawn(
    process.env.FFMPEG_PATH || 'ffmpeg',
    [
      '-nostdin', '-loglevel', 'error',
      ...(remote ? ['-reconnect', '1', '-reconnect_delay_max', '5'] : []),
      '-i', remote ? input : `file:${input}`,
      '-map', '0:a:0', '-vn', '-ar', '48000', '-ac', '2',
      '-c:a', 'libopus', '-b:a', '128k', '-f', 'ogg', 'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let log = '';
  child.on('error', (error) => {
    log = `ffmpeg could not start: ${error.message}`;
  });
  child.stderr.on('data', (chunk: Buffer) => {
    log = (log + chunk.toString()).slice(-500);
  });
  return { audio: child.stdout, process: child, problem: () => log.trim() };
}
