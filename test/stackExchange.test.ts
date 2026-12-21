import { afterEach, describe, expect, it, vi } from "vitest";
import { distillAnswer, stackExchangeResearch, stackExchangeState, stackExchangeTopAnswers } from "../src/tools/stackExchange";

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
afterEach(() => {
	vi.unstubAllGlobals();
	stackExchangeState.backoffUntil = 0;
	stackExchangeState.quotaRemaining = Number.POSITIVE_INFINITY;
});

const ANSWER = "<p>Use the event API &amp; a handler:</p><pre><code>OPCPackage pkg = OPCPackage.open(path);\nXSSFReader r = new XSSFReader(pkg);\nif (a &lt; b) {}\n</code></pre><p>Don't do this:</p><pre><code>Workbook wb = new XSSFWorkbook(fis);\n</code></pre>";

describe("stack exchange source", () => {
	it("distills answers to text plus fenced code, decoding entities and dropping code that builds an avoided construct", () => {
		const out = distillAnswer(ANSWER, ["XSSFWorkbook"]);
		expect(out).toContain("Use the event API & a handler:");
		expect(out).toContain("```\nOPCPackage pkg = OPCPackage.open(path);");
		expect(out).toContain("if (a < b) {}");
		expect(out).not.toContain("new XSSFWorkbook");
	});

	it("ranks accepted answers first, then by score, and drops answers scored below 1", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => json({ items: [
			{ answer_id: 1, question_id: 10, score: 40, is_accepted: false, body: "<p>high</p>" },
			{ answer_id: 2, question_id: 11, score: 5, is_accepted: true, body: "<p>accepted</p>" },
			{ answer_id: 3, question_id: 10, score: 0, is_accepted: false, body: "<p>zero</p>" },
		], quota_remaining: 250 })));
		const answers = await stackExchangeTopAnswers([{ id: 10, title: "Q10", score: 3, url: "" }, { id: 11, title: "Q11", score: 1, url: "" }]);
		expect(typeof answers).not.toBe("string");
		expect((answers as { answerId: number }[]).map((a) => a.answerId)).toEqual([2, 1]);
		expect(stackExchangeState.quotaRemaining).toBe(250);
	});

	it("researches with the first query that yields answers and cites them", async () => {
		const fetchMock = vi.fn(async (url: string) =>
			url.includes("/search/advanced")
				? json({ items: [{ question_id: 7, title: "How to read XLSX file of size &gt;40MB", score: 8, link: "https://stackoverflow.com/q/7" }] })
				: json({ items: [{ answer_id: 70, question_id: 7, score: 17, is_accepted: true, body: ANSWER }] }),
		);
		vi.stubGlobal("fetch", fetchMock);
		const r = await stackExchangeResearch(["XSSFReader example"], ["XSSFWorkbook"]);
		expect(typeof r).not.toBe("string");
		const { facts, citations } = r as { facts: string; citations: string[] };
		expect(facts).toContain('From "How to read XLSX file of size >40MB" (accepted answer, score 17)');
		expect(facts).toContain("new XSSFReader(pkg)");
		expect(facts).not.toContain("new XSSFWorkbook");
		expect(citations).toEqual(["https://stackoverflow.com/a/70"]);
	});

	it("honours the API's backoff and stops near the daily quota without calling it", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		stackExchangeState.backoffUntil = Date.now() + 60_000;
		expect(await stackExchangeResearch(["XSSFReader streaming"])).toMatch(/back off/);
		stackExchangeState.backoffUntil = 0;
		stackExchangeState.quotaRemaining = 5;
		expect(await stackExchangeResearch(["XSSFReader streaming"])).toMatch(/quota/);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("web_search on stack exchange", () => {
	it("returns hits with the best answer inline and enforces the per-run budget", async () => {
		vi.stubGlobal("fetch", vi.fn(async (url: string) =>
			url.includes("/search/advanced")
				? json({ items: [{ question_id: 7, title: "Read big xlsx", score: 8, link: "https://stackoverflow.com/q/7" }] })
				: json({ items: [{ answer_id: 70, question_id: 7, score: 17, is_accepted: true, body: ANSWER }] }),
		));
		const { createFetchTools } = await import("../src/tools/fetchTools");
		const search = createFetchTools().find((t) => t.name === "web_search")!;
		const out = String(await search.execute({ query: "XSSFReader example" }, {} as never));
		expect(out).toMatch(/^1\. Read big xlsx \(accepted, score 17\) — https:\/\/stackoverflow\.com\/a\/70/);
		expect(out).toContain("new XSSFReader(pkg)");
		for (let i = 0; i < 7; i++) await search.execute({ query: `q${i}` }, {} as never);
		expect(String(await search.execute({ query: "one more" }, {} as never))).toMatch(/search budget for this run/);
	});
});

describe("loop hides web_search when its backend is down", () => {
	it("after two consecutive failures web_search is no longer offered, with one honest note", async () => {
		const { HarnessLoop } = await import("../src/harness/core/loop");
		const { MemoryEventLog } = await import("../src/harness/core/eventLog");
		const script = [1, 2, 3].map((i) => [{ callId: `s${i}`, name: "web_search", input: { query: `q${i}` } }]);
		const requests: { tools: { name: string }[] }[] = [];
		const model = { async complete(r: { tools: { name: string }[] }) { requests.push(r); const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools = { specs: () => ["web_search", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async () => ({ ok: true, output: "web_search: stack exchange request failed — timeout" }) };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model: model as never, tools: tools as never, writable: true }).run("Look this up.");
		expect(requests[1]!.tools.map((t) => t.name)).toContain("web_search");
		expect(requests[2]!.tools.map((t) => t.name)).not.toContain("web_search");
		const notes = (await log.read()).filter((e) => e.type === "steer.note" && (e as { rule: string }).rule === "tools.search-unavailable");
		expect(notes).toHaveLength(1);
	});
});

describe("stack exchange query planning", () => {
	it("tags the library, keeps class names first, drops filler, and relaxes 4 → 3 → 2 terms, ending on the lead identifier", async () => {
		const { planQueries } = await import("../src/tools/stackExchange");
		const p = planQueries("Apache POI SXSSFWorkbook FormulaEvaluator evaluateFormulaInCell streaming example");
		expect(p.tag).toBe("apache-poi");
		expect(p.tries[0]).toBe("SXSSFWorkbook FormulaEvaluator evaluateFormulaInCell streaming");
		expect(p.tries).toContain("SXSSFWorkbook FormulaEvaluator");
		expect(p.tries.at(-1)).toBe("SXSSFWorkbook");
		expect(p.tries.join(" ")).not.toMatch(/\b(Apache|POI|example)\b/);
	});
	it("infers the tag from context when the query does not name the library", async () => {
		const { planQueries } = await import("../src/tools/stackExchange");
		expect(planQueries("Cell getCachedFormulaResultType", "Use Apache POI streaming/XSSF event reader APIs").tag).toBe("apache-poi");
		expect(planQueries("useEffect cleanup").tag).toBeUndefined();
		// A lone plain word is too vague to search; a lone distinctive identifier is not.
		expect(planQueries("Cell", "Apache POI").tries).toEqual([]);
		expect(planQueries("XSSFReader example").tries).toEqual(["XSSFReader"]);
	});
});

describe("stack exchange relevance gate", () => {
	it("drops a popular off-topic accepted answer and keeps the on-topic one (real shapes, 2026-12-16)", async () => {
		vi.stubGlobal("fetch", vi.fn(async (url: string) =>
			url.includes("/search/advanced")
				? json({ items: [
					{ question_id: 1, title: "How to Protect Excel Workbook Via SXSSF?", score: 30, link: "" },
					{ question_id: 2, title: "How to read XLSX file of size &gt;40MB", score: 8, link: "" },
				] })
				: json({ items: [
					{ answer_id: 10, question_id: 1, score: 30, is_accepted: true, body: "<p>Encrypt the SXSSF workbook as a stream:</p><pre><code>InputStream is = open(); Encryptor enc = info.getEncryptor();</code></pre>" },
					{ answer_id: 20, question_id: 2, score: 17, is_accepted: true, body: "<p>Use the event API:</p><pre><code>OPCPackage pkg = OPCPackage.open(path);\nXSSFReader reader = new XSSFReader(pkg);\nnew XSSFSheetXMLHandler(styles, strings, handler, false);</code></pre>" },
				] }),
		));
		const r = await stackExchangeResearch(["XSSF streaming event reader"], []);
		const { citations } = r as { citations: string[] };
		expect(citations).toEqual(["https://stackoverflow.com/a/20"]);
	});
});

describe("term matching", () => {
	it("is case-insensitive, stemmed, and matches compounds across case styles", async () => {
		const { tokens } = await import("../src/tools/stackExchange");
		expect(tokens("XSSFReader readers Streaming")).toEqual(["xssf", "read", "read", "stream"]);
		expect(tokens("SXSSFWorkbook")).toEqual(["sxssf", "workbook"]);
		vi.stubGlobal("fetch", vi.fn(async (url: string) =>
			url.includes("/search/advanced")
				? json({ items: [{ question_id: 2, title: "Big files", score: 8, link: "" }] })
				: json({ items: [{ answer_id: 20, question_id: 2, score: 17, is_accepted: true, body: "<p>Streaming with the event API:</p><pre><code>XSSFReader reader = new XSSFReader(pkg);</code></pre>" }] }),
		));
		const r = await stackExchangeResearch(["xssfreader STREAMING"], []);
		expect((r as { citations: string[] }).citations).toEqual(["https://stackoverflow.com/a/20"]);
	});
});

describe("weighted relevance (real answers that slipped through, 2026-12-16)", () => {
	it("generic words cannot carry an off-topic answer; distinctive class names can carry an on-topic one", async () => {
		const { relevanceScore } = await import("../src/tools/stackExchange");
		const q = "XSSF streaming event reader";
		const encrypt = "How to Protect Excel Workbook Via SXSSF? Encrypt the SXSSF workbook; after writing you need the content as a stream. InputStream is = open();";
		const good = "How to read XLSX file of size >40MB. Use the event API: OPCPackage pkg = OPCPackage.open(path); XSSFReader reader = new XSSFReader(pkg); new XSSFSheetXMLHandler(styles, strings, handler, false);";
		const e = relevanceScore(q, encrypt);
		const g = relevanceScore(q, good);
		expect(e.score).toBeLessThan(e.need);
		expect(g.score).toBeGreaterThanOrEqual(g.need);
		// The forbidden class never counts as a distinctive match.
		const r = relevanceScore("XSSFWorkbook large xlsx streaming memory", "XSSFWorkbook Problem - Stream closed: a stream can only be read once", ["XSSFWorkbook"]);
		expect(r.score).toBeLessThan(r.need);
	});

	it("a search outage does not block deferred tools", async () => {
		const { HarnessLoop } = await import("../src/harness/core/loop");
		const { MemoryEventLog } = await import("../src/harness/core/eventLog");
		const { withDeferred, FOCUSED_DEFER } = await import("../src/harness/tools/deferredTools");
		const script = [[{ callId: "s1", name: "web_search", input: { query: "a" } }], [{ callId: "s2", name: "web_search", input: { query: "b" } }], [{ callId: "d1", name: "recall_context", input: { query: "x" } }]];
		const model = { async complete() { const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const base = { specs: () => ["web_search", "read_file", "recall_context"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async (name: string) => ({ ok: true, output: name === "web_search" ? "web_search: backend down" : "recalled" }) };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model: model as never, tools: withDeferred(base as never, FOCUSED_DEFER), writable: true }).run("Look this up.");
		const d1 = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "d1") as { ok: boolean; output: string };
		expect(d1.ok).toBe(true);
		expect(d1.output).toBe("recalled");
	});
});
