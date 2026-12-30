import type { AddOptions, Job, QueueOptions, Stats } from "./types.js";

interface Entry {
  priority: number;
  order: number;
  run(): Promise<void>;
}

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export class Queue {
  private readonly entries: Entry[] = [];
  private readonly concurrency: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly idlers: Array<() => void> = [];
  private added = 0;
  /** Jobs that wait for their next try. */
  private pausing = 0;
  private running = 0;
  private done = 0;
  private failed = 0;

  constructor({ concurrency = 1, sleep = wait }: QueueOptions = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError(`concurrency must be a whole number of at least 1, got ${concurrency}`);
    this.concurrency = concurrency;
    this.sleep = sleep;
  }

  add<T>(job: Job<T>, { priority = 0, retries = 0, delay = 0, signal }: AddOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let tries = 0;
      let pausing = false;
      const settle = (failed: boolean, act: () => void) => {
        signal?.removeEventListener("abort", aborted);
        if (failed) this.failed++;
        else this.done++;
        act();
      };
      const entry: Entry = {
        priority,
        order: this.added++,
        run: async () => {
          tries++;
          try {
            const value = await job(signal);
            settle(false, () => resolve(value));
          } catch (error) {
            if (tries > retries) settle(true, () => reject(error));
            else if (signal?.aborted) settle(true, () => reject(signal.reason));
            else void pause();
          }
        },
      };
      const pause = async () => {
        pausing = true;
        this.pausing++;
        try {
          await this.sleep(delay * 2 ** (tries - 1));
        } finally {
          if (pausing) {
            pausing = false;
            this.pausing--;
            this.enter(entry);
          }
        }
      };
      const aborted = () => {
        const at = this.entries.indexOf(entry);
        if (at < 0 && !pausing) return;
        if (at >= 0) this.entries.splice(at, 1);
        if (pausing) {
          pausing = false;
          this.pausing--;
        }
        settle(true, () => reject(signal!.reason));
        this.checkIdle();
      };
      if (signal?.aborted) {
        settle(true, () => reject(signal.reason));
        return;
      }
      signal?.addEventListener("abort", aborted);
      this.enter(entry);
    });
  }

  stats(): Stats {
    return { waiting: this.entries.length + this.pausing, running: this.running, done: this.done, failed: this.failed };
  }

  idle(): Promise<void> {
    return new Promise((resolve) => {
      this.idlers.push(resolve);
      this.checkIdle();
    });
  }

  private enter(entry: Entry): void {
    const at = this.entries.findIndex((e) => e.priority < entry.priority || (e.priority === entry.priority && e.order > entry.order));
    this.entries.splice(at < 0 ? this.entries.length : at, 0, entry);
    this.next();
  }

  private next(): void {
    while (this.running < this.concurrency) {
      const entry = this.entries.shift();
      if (!entry) break;
      this.running++;
      void entry.run().finally(() => {
        this.running--;
        this.next();
        this.checkIdle();
      });
    }
  }

  private checkIdle(): void {
    if (this.running || this.entries.length || this.pausing) return;
    for (const done of this.idlers.splice(0)) done();
  }
}
