import assert from "node:assert/strict";
import { test } from "node:test";
import * as settings from "./index.js";

const lib = settings as unknown as { loadSettings: (schema: object, sources?: object) => Record<string, unknown>; SettingsError: new (...a: unknown[]) => Error };
const load = lib.loadSettings;
function wrong(schema: object, sources?: object): { problems: string[]; message: string } {
	try { load(schema, sources); } catch (e) {
		assert.ok(e instanceof Error && e instanceof lib.SettingsError, `a SettingsError, not ${String(e)}`);
		return e as unknown as { problems: string[]; message: string };
	}
	assert.fail("nothing was thrown");
}

test("hidden: env, then file, then default", () => {
	const schema = { host: { kind: "text", default: "a" }, port: { kind: "number", default: 1 }, name: { kind: "text", default: "n" } };
	assert.deepEqual(load(schema, { file: { host: "b", port: 2 }, env: { APP_HOST: "c" } }), { host: "c", port: 2, name: "n" });
	assert.deepEqual(load(schema), { host: "a", port: 1, name: "n" });
	assert.deepEqual(load(schema, { env: { APP_PORT: "5" } }), { host: "a", port: 5, name: "n" });
});

test("hidden: a name of several words", () => {
	assert.deepEqual(load({ maxOpenFiles: { kind: "number" } }, { env: { APP_MAX_OPEN_FILES: "7", MAX_OPEN_FILES: "8" } }), { maxOpenFiles: 7 });
});

test("hidden: false and 0 are values", () => {
	const schema = { debug: { kind: "boolean", default: true, required: true }, port: { kind: "number", default: 3 } };
	assert.deepEqual(load(schema, { env: { APP_DEBUG: "0", APP_PORT: "0" } }), { debug: false, port: 0 });
	assert.deepEqual(load(schema, { file: { debug: false, port: 0 } }), { debug: false, port: 0 });
	assert.deepEqual(load(schema, { env: { APP_DEBUG: "False" } }).debug, false);
});

test("hidden: wrong numbers in env", () => {
	for (const text of ["", " ", "x", "1x", "Infinity", "NaN"]) assert.equal(wrong({ port: { kind: "number", default: 3 } }, { env: { APP_PORT: text } }).problems.length, 1, JSON.stringify(text));
});

test("hidden: a file's value has its type already", () => {
	const e = wrong({ port: { kind: "number" }, debug: { kind: "boolean" }, host: { kind: "text" } }, { file: { port: "80", debug: 1, host: 5 } });
	assert.deepEqual(e.problems.map((p) => ["port", "debug", "host"].find((k) => p.includes(k))), ["port", "debug", "host"]);
});

test("hidden: all problems at once, in order", () => {
	const e = wrong({ zeta: { kind: "text", required: true }, alpha: { kind: "number" }, fine: { kind: "text", required: true, default: "d" } }, { file: { other: 1 }, env: { APP_ALPHA: "x" } });
	assert.equal(e.problems.length, 3);
	["zeta", "alpha", "other"].forEach((k, i) => assert.ok(e.problems[i]!.includes(k), `${k} in ${e.problems[i]}`));
});

test("hidden: a secret is not shown", () => {
	const fromEnv = wrong({ token: { kind: "number", secret: true } }, { env: { APP_TOKEN: "s3cr3t" } });
	assert.ok(fromEnv.problems[0]!.includes("token"));
	assert.ok(!`${fromEnv.problems.join()}${fromEnv.message}`.includes("s3cr3t"));
	const fromFile = wrong({ token: { kind: "text", secret: true } }, { file: { token: 987654 } });
	assert.ok(!`${fromFile.problems.join()}${fromFile.message}`.includes("987654"));
});
