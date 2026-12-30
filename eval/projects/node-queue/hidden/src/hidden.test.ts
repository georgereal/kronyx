import assert from "node:assert/strict";
import { test } from "node:test";
import { Queue } from "./index.js";

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
};
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

test("hidden: never more than n at once, and a free place is used", { timeout: 5000 }, async () => {
  const queue = new Queue({ concurrency: 3 });
  const gates = Array.from({ length: 6 }, gate);
  let now = 0;
  let most = 0;
  const all = gates.map((g, i) => queue.add(async () => {
    most = Math.max(most, ++now);
    await g.opened;
    now--;
    return i;
  }));
  await settle();
  assert.equal(now, 3);
  gates[1]!.open();
  await settle();
  assert.equal(now, 3);
  for (const g of gates) g.open();
  assert.deepEqual(await Promise.all(all), [0, 1, 2, 3, 4, 5]);
  assert.equal(most, 3);
});

test("hidden: refuses a wrong concurrency", () => {
  for (const concurrency of [0, -1, 1.5, Number.NaN]) assert.throws(() => new Queue({ concurrency }), (e: unknown) => e instanceof RangeError && /concurrency/.test(e.message), String(concurrency));
});

test("hidden: priority orders what waits, and stops nothing that runs", { timeout: 5000 }, async () => {
  const queue = new Queue();
  const g = gate();
  const seen: string[] = [];
  const note = (name: string) => () => void seen.push(name);
  const first = queue.add(() => g.opened.then(note("first")));
  await settle();
  const all = [queue.add(note("low"), { priority: -1 }), queue.add(note("a")), queue.add(note("high"), { priority: 5 }), queue.add(note("b")), queue.add(note("high too"), { priority: 5 })];
  g.open();
  await Promise.all([first, ...all]);
  assert.deepEqual(seen, ["first", "high", "high too", "a", "b", "low"]);
});

test("hidden: retries wait longer each time and take no place", { timeout: 5000 }, async () => {
  const slept: Array<{ ms: number; wake: () => void }> = [];
  const queue = new Queue({ sleep: (ms) => new Promise<void>((wake) => slept.push({ ms, wake })) });
  let tries = 0;
  const flaky = queue.add(() => {
    if (++tries < 4) throw new Error(`try ${tries}`);
    return "at last";
  }, { retries: 3, delay: 50 });
  await settle();
  assert.equal(await queue.add(() => "meanwhile"), "meanwhile");
  for (let i = 0; i < 3; i++) {
    slept[i]!.wake();
    await settle();
  }
  assert.equal(await flaky, "at last");
  assert.deepEqual(slept.map((s) => s.ms), [50, 100, 200]);
});

test("hidden: the last try's error counts, once", { timeout: 5000 }, async () => {
  const queue = new Queue({ sleep: async () => undefined });
  let tries = 0;
  await assert.rejects(queue.add(async () => { throw new Error(`try ${++tries}`); }, { retries: 2, delay: 1 }), /try 3/);
  await queue.idle();
  assert.equal(tries, 3);
  assert.equal(queue.stats().failed, 1);
  assert.equal(queue.stats().done, 0);
});

test("hidden: aborted while it waits", { timeout: 5000 }, async () => {
  const queue = new Queue();
  const g = gate();
  const stop = new AbortController();
  const reason = new Error("stop");
  let ran = false;
  const first = queue.add(() => g.opened);
  const never = queue.add(() => { ran = true; }, { signal: stop.signal });
  const already = queue.add(() => { ran = true; }, { signal: AbortSignal.abort(reason) });
  stop.abort(reason);
  await assert.rejects(never, (e) => e === reason);
  await assert.rejects(already, (e) => e === reason);
  g.open();
  await first;
  await queue.idle();
  assert.equal(ran, false);
});

test("hidden: aborted before a retry", { timeout: 5000 }, async () => {
  const stop = new AbortController();
  const reason = new Error("stop");
  let tries = 0;
  const queue = new Queue({ sleep: () => new Promise<void>(() => undefined) });
  const job = queue.add(() => { tries++; throw new Error("no"); }, { retries: 5, delay: 1, signal: stop.signal });
  await settle();
  stop.abort(reason);
  await assert.rejects(job, (e) => e === reason);
  await queue.idle();
  assert.equal(tries, 1);
});

test("hidden: a running job gets the signal and keeps its own result", { timeout: 5000 }, async () => {
  const queue = new Queue();
  const g = gate();
  const stop = new AbortController();
  let got: AbortSignal | undefined;
  const job = queue.add(async (signal?: AbortSignal) => {
    got = signal;
    await g.opened;
    return "done";
  }, { signal: stop.signal });
  await settle();
  stop.abort(new Error("late"));
  g.open();
  assert.equal(await job, "done");
  assert.equal(got, stop.signal);
});

test("hidden: idle waits for running jobs, waiting jobs and retries", { timeout: 5000 }, async () => {
  const wakes: Array<() => void> = [];
  const queue = new Queue({ sleep: () => new Promise<void>((wake) => wakes.push(wake)) });
  await queue.idle();
  let tries = 0;
  const job = queue.add(() => { if (++tries < 2) throw new Error("no"); }, { retries: 1, delay: 1 });
  let idle = false;
  const rest = queue.idle().then(() => { idle = true; });
  await settle();
  assert.equal(idle, false);
  wakes[0]!();
  await job;
  await rest;
  assert.equal(idle, true);
});
