import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { Archive } from "./archive.js";

test("packs and unpacks", async () => {
  const a = new Archive();
  const seen = [];
  a.on("packed", (f) => seen.push(f));
  const r = await a.pack("hello");
  assert.equal(r.back, "hello");
  assert.match(r.file, /a-b\.gz$/);
  assert.ok(existsSync(seen[0]));
});
