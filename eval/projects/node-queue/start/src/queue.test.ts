import assert from "node:assert/strict";
import { test } from "node:test";
import { Queue } from "./index.js";

test("runs jobs one after the other", async () => {
  const queue = new Queue();
  const seen: string[] = [];
  const job = (name: string) => async () => {
    seen.push(`${name} starts`);
    await new Promise((r) => setImmediate(r));
    seen.push(`${name} ends`);
    return name;
  };
  assert.deepEqual(await Promise.all([queue.add(job("a")), queue.add(job("b"))]), ["a", "b"]);
  assert.deepEqual(seen, ["a starts", "a ends", "b starts", "b ends"]);
});

test("a job that fails does not stop the others", async () => {
  const queue = new Queue();
  const bad = queue.add(() => {
    throw new Error("no");
  });
  const good = queue.add(() => 1);
  await assert.rejects(bad, /no/);
  assert.equal(await good, 1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(queue.stats(), { waiting: 0, running: 0, done: 1, failed: 1 });
});
