import assert from "node:assert/strict";
import { test } from "node:test";
import { Queue } from "./index.js";

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
};

test("runs up to the given number at once", async () => {
  const queue = new Queue({ concurrency: 2 });
  const g = gate();
  const all = [1, 2, 3].map((n) => queue.add(() => g.opened.then(() => n)));
  assert.deepEqual([queue.stats().running, queue.stats().waiting], [2, 1]);
  g.open();
  assert.deepEqual(await Promise.all(all), [1, 2, 3]);
  assert.throws(() => new Queue({ concurrency: 0 }), RangeError);
});

test("starts the highest priority first", async () => {
  const queue = new Queue();
  const g = gate();
  const seen: string[] = [];
  void queue.add(() => g.opened);
  const all = [["a", 0], ["b", 2], ["c", 2]].map(([name, priority]) => queue.add(() => void seen.push(name as string), { priority: priority as number }));
  g.open();
  await Promise.all(all);
  assert.deepEqual(seen, ["b", "c", "a"]);
});

test("tries again after a growing delay", async () => {
  const slept: number[] = [];
  const queue = new Queue({ sleep: async (ms) => void slept.push(ms) });
  let tries = 0;
  await assert.rejects(queue.add(() => { throw new Error(`try ${++tries}`); }, { retries: 2, delay: 10 }), /try 3/);
  assert.deepEqual(slept, [10, 20]);
});

test("an aborted job never starts, and the queue comes to rest", async () => {
  const queue = new Queue();
  const g = gate();
  const stop = new AbortController();
  void queue.add(() => g.opened);
  const never = queue.add(() => assert.fail("it ran"), { signal: stop.signal });
  stop.abort(new Error("changed my mind"));
  await assert.rejects(never, /changed my mind/);
  g.open();
  await queue.idle();
  assert.equal(queue.stats().running, 0);
});
