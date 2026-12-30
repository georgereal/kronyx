import { DatabaseSync } from "node:sqlite";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";
import { observe, satisfies, type Domain, type IndependentCheck, type IndependentHost } from "../../src/harness/verification/independent";
import { parseSessionEvent } from "../../src/harness/core/contracts";
import { project } from "../../src/harness/core/projections";

const signal = new AbortController().signal;
const plan = (domain: Domain, fields: Record<string, unknown>): IndependentCheck => ({
	id: domain, domain, requirement: "r1", scope: "fixture", revision: () => "v1",
	assertions: Object.entries(fields).map(([field, expected]) => ({ field, rule: { kind: "equal", expected } })),
});

it("checks independently declared structure without coercion", () => {
	expect(satisfies([1, 1], { kind: "count", expected: 2 })).toBe(true);
	expect(satisfies([1, 1], { kind: "unique" })).toBe(false);
	expect(satisfies([1, 2], { kind: "ascending" })).toBe(true);
	expect(satisfies([2, 1], { kind: "ascending" })).toBe(false);
	expect(satisfies([1, 2], { kind: "limit", expected: 1 })).toBe(false);
	expect(satisfies([{ x: 1 }, { x: "1" }], { kind: "roundTrip" })).toBe(false);
	expect(satisfies([{ count: 1 }, { count: 2 }], { kind: "idempotent" })).toBe(false);
});

it.each(["api", "browser", "database", "values"] as const)("keeps unavailable %s evidence open", async domain => {
	const c = plan(domain, { value: 42 });
	for (const providers of [{}, { [domain]: async () => { throw new Error("sensitive"); } }]) {
		const result = await observe({ checks: [c], providers }, c, signal);
		expect(result.status).toBe("open");
		expect(JSON.stringify(result)).not.toContain("sensitive");
	}
});

it("rejects changed revisions, and replays only the verdict for a particular invocation", async () => {
	let revision = "v1";
	const c = { ...plan("values", { value: 1 }), revision: () => revision };
	const host: IndependentHost = { checks: [c], providers: { values: async () => {
		revision = "v2";
		return { domain: "values", value: "private result" };
	} } };
	expect((await observe(host, c, signal)).status).toBe("open");
	const observation = await observe(host, c, signal);
	expect(observation.status).toBe("unmet");
	expect(JSON.stringify(observation)).not.toContain("private result");
	const base = { at: 0, runId: "r" };
	const replay = project([
		parseSessionEvent({ ...base, type: "requirements.set", seq: 1, requirements: [], keyed: true }),
		parseSessionEvent({ ...base, type: "verification.observed", seq: 2, ...observation }),
	]);
	expect(replay.requirements?.observations?.values).toMatchObject(observation);
});

// Local fixture with an actual DOM event, Request/Response handler and disposable database.
// No remote URLs, credentials or production state.
async function fixture(fault: string) {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE saved(id INTEGER PRIMARY KEY, label TEXT NOT NULL); BEGIN");
	const rows = () => db.prepare("SELECT label FROM saved ORDER BY id").all().map(r => r.label);
	const before = rows();
	const handler = async (request: Request) => {
		if (request.method !== "POST" || new URL(request.url).pathname !== "/save") return new Response(null, { status: 404 });
		if (fault !== "lost") db.prepare("INSERT INTO saved VALUES (1, ?)").run(fault === "row" ? "wrong" : await request.text());
		return Response.json(fault === "schema" ? {} : { id: 1 }, { status: fault === "status" ? 200 : 201 });
	};
	const page = () => new JSDOM('<button>Save</button><output></output>', { url: "https://fixture.invalid/" });
	const first = page();
	const second = page();
	try {
		const doc = first.window.document;
		let response: Response | undefined;
		let pending: Promise<void> | undefined;
		doc.querySelector("button")!.addEventListener("click", () => {
			pending = handler(new Request("https://fixture.invalid/save", { method: "POST", body: "item" })).then(r => {
				response = r;
				if (fault !== "control") doc.querySelector("output")!.textContent = "Saved";
				if (fault !== "route") first.window.history.pushState({}, "", "/saved");
			});
		});
		doc.querySelector("button")!.click();
		await pending;
		if (!response) throw new Error("no response");
		const body: unknown = await response.json();
		const state = rows();
		second.window.document.querySelector("output")!.textContent = rows().join();
		let rejected = false;
		try { db.exec("INSERT INTO saved VALUES (2, NULL)"); } catch { rejected = true; }
		db.exec("ROLLBACK");
		const checks = [
			plan("api", { status: 201, "headers.type": "application/json", "body.id": 1, state: ["item"] }),
			plan("browser", { accessible: "Saved", destination: "/saved", afterReload: "item" }),
			plan("database", { before: [], rows: ["item"], constraintRejected: true, rolledBack: true }),
		];
		const host: IndependentHost = { checks, providers: {
			api: async () => ({ domain: "api", status: response!.status, headers: { type: response!.headers.get("content-type")! }, body, state }),
			browser: async () => ({ domain: "browser", accessible: doc.querySelector("output")!.textContent, destination: first.window.location.pathname, afterReload: second.window.document.querySelector("output")!.textContent }),
			database: async () => ({ domain: "database", before, rows: state, constraintRejected: rejected, rolledBack: rows().length === 0 }),
		} };
		return await Promise.all(checks.map(c => observe(host, c, signal)));
	} finally {
		first.window.close();
		second.window.close();
		db.close();
	}
}

it.each([
	["good", []], ["lost", ["api", "browser", "database"]], ["status", ["api"]], ["schema", ["api"]],
	["control", ["browser"]], ["route", ["browser"]], ["row", ["api", "browser", "database"]],
] as const)("cross-checks visible success with stored state (%s)", async (fault, failures) => {
	const results = await fixture(fault);
	expect(results.filter(r => r.status !== "met").map(r => r.domain)).toEqual(failures);
	expect(results.every(r => r.status !== "open")).toBe(true);
});

it("cancels a timed-out fixture and never treats a setup failure as a mismatch", async () => {
	const c = plan("values", { value: true });
	const host: IndependentHost = { timeoutMs: 5, checks: [c], providers: { values: () => new Promise(() => {}) } };
	expect((await observe(host, c, signal)).status).toBe("open");
	c.revision = () => { throw new Error("cannot read fixture"); };
	expect((await observe(host, c, signal)).status).toBe("open");
});

it("invalidates evidence on a new edit, a new target or missing capability after resume", async () => {
	const { independentVerdicts } = await import("../../src/harness/verification/independent");
	const c = plan("values", { value: 1 });
	const host: IndependentHost = { checks: [c], providers: { values: async () => ({ domain: "values", value: 1 }) } };
	const records = { values: { ...await observe(host, c, signal), seq: 10 } };
	const result = (h: IndependentHost | undefined, seq: number) => independentVerdicts(h, records, "r1", seq)[0]?.status;
	expect(result(host, 9)).toBe("met");
	expect(result(host, 11)).toBe("open");
	expect(result(undefined, 9)).toBe("open");
	expect(result({ ...host, providers: {} }, 9)).toBe("open");
	expect(result({ ...host, checks: [c, c] }, 9)).toBe("open");
	c.scope = "another-target";
	expect(result(host, 9)).toBe("open");
});

it("a trusted project fixture can verify the otherwise missing exit without exposing its data", async () => {
	const { independentVerdicts } = await import("../../src/harness/verification/independent");
	const c = plan("values", { "value.exitCode": 2 });
	c.invocation = { command: "node report.js empty.csv", exitCode: 2, expectedOutput: [] };
	const host: IndependentHost = { checks: [c], providers: { values: async () => ({ domain: "values", value: { exitCode: 2 } }) } };
	const records = { values: { ...await observe(host, c, signal), seq: 2 } };
	expect(independentVerdicts(host, records, "r1", 1)[0]?.exitCode).toBe(2);
	expect(independentVerdicts(host, records, "r1", 3)[0]?.exitCode).toBeUndefined();
});
