export type Job<T> = (signal?: AbortSignal) => Promise<T> | T;

export interface QueueOptions {
  concurrency?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface AddOptions {
  priority?: number;
  retries?: number;
  delay?: number;
  signal?: AbortSignal;
}

export interface Stats {
  waiting: number;
  running: number;
  done: number;
  failed: number;
}
