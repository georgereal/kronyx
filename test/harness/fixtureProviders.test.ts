import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { fixtureProviders } from "../../src/harness/verification/providers";
import { observe, type IndependentCheck, type IndependentHost } from "../../src/harness/verification/independent";

const signal = new AbortController().signal;
const check = (domain: IndependentCheck["domain"], expected: Record<string, unknown>): IndependentCheck => ({
	id: "save", domain, requirement: "r1", revision: () => "seed1", scope: "local-fixture",
	assertions: Object.entries(expected).map(([field, value]) => ({ field, rule: { kind: "equal", expected: value } })),
});
const run = (c: IndependentCheck, providers: IndependentHost["providers"]) => observe({ checks: [c], providers }, c, signal);

it.each(["ok", "status", "header", "schema", "state", "invalid-json"])("checks HTTP metadata, typed payload and effect (%s)", async fault => {
	let closed = false;
	const providers = fixtureProviders({ api: async () => ({
		invoke: async () => new Response(fault === "invalid-json" ? "broken" : JSON.stringify({ id: fault === "schema" ? "1" : 1 }), {
			status: fault === "status" ? 202 : 201, headers: { "content-type": "application/json", "x-test": fault === "header" ? "other" : "ok" },
		}),
		readState: async () => fault !== "state",
		close: async () => { closed = true; },
	}) });
	const result = await run(check("api", { status: 201, "headers.x-test": "ok", "body.id": 1, state: true }), providers);
	expect(result.status).toBe(fault === "ok" ? "met" : "unmet");
	expect(closed).toBe(true);
});

it.each(["ok", "value", "constraint", "rollback", "setup"])("checks disposable rows, constraints and rollback (%s)", async fault => {
	let closed = false;
	const providers = fixtureProviders({ database: async () => {
		const db = new DatabaseSync(":memory:");
		db.exec("CREATE TABLE x(v TEXT " + (fault === "constraint" ? "" : "NOT NULL") + "); BEGIN");
		return {
			read: async () => db.prepare("SELECT v FROM x").all().map(r => r.v),
			apply: async () => {
				if (fault === "setup") throw new Error("private setup error");
				db.prepare("INSERT INTO x VALUES (?)").run(fault === "value" ? "wrong" : "right");
			},
			constraintRejected: async () => {
				try { db.exec("INSERT INTO x VALUES (NULL)"); return false; } catch { return true; }
			},
			rollback: async () => { if (fault !== "rollback") db.exec("ROLLBACK"); },
			close: async () => { db.close(); closed = true; },
		};
	} });
	const result = await run(check("database", { before: [], rows: ["right"], constraintRejected: true, rolledBack: true }), providers);
	expect(result.status).toBe(fault === "ok" ? "met" : fault === "setup" ? "open" : "unmet");
	expect(closed).toBe(true);
});

it("checks a browser interaction before and after reload and closes the isolated session", async () => {
	const events: string[] = [];
	const providers = fixtureProviders({ browser: async () => ({
		interact: async () => { events.push("click"); },
		readAccessible: async () => { events.push("read"); return events.includes("reload") ? "missing" : "saved"; },
		destination: () => "/saved",
		reload: async () => { events.push("reload"); },
		close: async () => { events.push("close"); },
	}) });
	const result = await run(check("browser", { accessible: "saved", destination: "/saved", afterReload: "saved" }), providers);
	expect(result).toMatchObject({ status: "unmet", reason: "Assertion 3 (equal) failed" });
	expect(events).toEqual(["click", "read", "reload", "read", "close"]);
});

it("rejects a pass if the host cannot confirm cleanup", async () => {
	const providers = fixtureProviders({ values: async () => ({
		read: async () => 42, close: async () => { throw new Error("private cleanup error"); },
	}) });
	expect((await run(check("values", { value: 42 }), providers)).status).toBe("open");
});
