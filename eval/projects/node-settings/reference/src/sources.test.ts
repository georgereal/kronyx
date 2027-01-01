import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSettings, SettingsError, type Schema } from "./index.js";

const problems = (run: () => unknown): string[] => {
	try { run(); } catch (e) { if (e instanceof SettingsError) return e.problems; throw e; }
	return [];
};

test("env comes before the file", () => {
	assert.deepEqual(loadSettings({ maxRetries: { kind: "number", default: 1 } }, { file: { maxRetries: 2 }, env: { APP_MAX_RETRIES: "3" } }), { maxRetries: 3 });
});

test("converts text by kind", () => {
	const schema: Schema = { debug: { kind: "boolean" }, port: { kind: "number" } };
	assert.deepEqual(loadSettings(schema, { env: { APP_DEBUG: "TRUE", APP_PORT: "80" } }), { debug: true, port: 80 });
	assert.equal(problems(() => loadSettings(schema, { env: { APP_DEBUG: "yes", APP_PORT: " " } })).length, 2);
});

test("finds all problems at once", () => {
	const found = problems(() => loadSettings({ a: { kind: "text", required: true }, b: { kind: "number" } }, { file: { c: 1, b: "x" } }));
	assert.deepEqual(found.map((p) => p.split(" ")[0]), ["a", "b", "c"]);
});

test("never shows a secret", () => {
	const found = problems(() => loadSettings({ pin: { kind: "number", secret: true } }, { env: { APP_PIN: "hunter2" } }));
	assert.equal(found.length, 1);
	assert.doesNotMatch(found.join(), /hunter2/);
});
