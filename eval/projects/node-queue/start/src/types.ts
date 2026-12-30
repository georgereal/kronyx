export type Job<T> = () => Promise<T> | T;

export interface Stats {
  waiting: number;
  running: number;
  done: number;
  failed: number;
}
