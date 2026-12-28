import type { Track } from './libraries/types.js';

export interface QueueItem {
  track: Track;
  requestedBy: string;
}

export const MAX_QUEUE = 200;

/** What is playing in one Discord server and what comes next. */
export class Queue {
  current?: QueueItem;
  readonly upcoming: QueueItem[] = [];

  /** Returns the place in line, or undefined when the queue is full. */
  add(item: QueueItem): number | undefined {
    if (this.upcoming.length >= MAX_QUEUE) return undefined;
    return this.upcoming.push(item);
  }

  next(): QueueItem | undefined {
    this.current = this.upcoming.shift();
    return this.current;
  }

  remove(position: number): QueueItem | undefined {
    return position >= 1 ? this.upcoming.splice(position - 1, 1)[0] : undefined;
  }

  clear(): void {
    this.current = undefined;
    this.upcoming.length = 0;
  }
}
