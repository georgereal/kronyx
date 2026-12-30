import type { Job, Stats } from "./types.js";

interface Entry {
  start(): Promise<void>;
}

export class Queue {
  private readonly entries: Entry[] = [];
  private running = 0;
  private done = 0;
  private failed = 0;

  add<T>(job: Job<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.entries.push({
        start: async () => {
          try {
            const value = await job();
            this.done++;
            resolve(value);
          } catch (error) {
            this.failed++;
            reject(error);
          }
        },
      });
      this.next();
    });
  }

  stats(): Stats {
    return { waiting: this.entries.length, running: this.running, done: this.done, failed: this.failed };
  }

  private next(): void {
    if (this.running > 0) return;
    const entry = this.entries.shift();
    if (!entry) return;
    this.running++;
    void entry.start().finally(() => {
      this.running--;
      this.next();
    });
  }
}
