import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSettings } from "./index.js";

test("takes values from the file, else the default", () => {
	const schema = { host: { kind: "text", default: "localhost" }, port: { kind: "number", default: 80 }, name: { kind: "text" } } as const;
	assert.deepEqual(loadSettings(schema, { file: { port: 8080 } }), { host: "localhost", port: 8080, name: undefined });
});
