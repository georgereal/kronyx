import { describe, expect, it } from "vitest";
import { extractUnresolvedSymbols, parseSymbolLine } from "../../src/harness/tools/symbolFacts";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import type { ModelPort, ModelRequest, ModelResponse } from "../../src/harness/core/contracts";
import { builtinRules, type SteerContext } from "../../src/harness/defaults/steering";
import { emptyLedger } from "../../src/harness/core/taskLedger";
import type { HookRule } from "../../src/harness/core/contracts";

function scriptedModel(script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>) {
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request) {
			requests.push(request);
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.calls ?? next.toolCalls ?? [], usage: next.usage ?? { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model, requests };
}
import type { ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const acting = (...calls: ToolCall[]) => ({ text: "", calls });
const finish = () => ({ text: "done", calls: [] as ToolCall[] });
const tools = (handler: (name: string, input: unknown) => ToolResult | Promise<ToolResult>, specNames = ["run_command"]): ToolPort => ({
	specs: () => specNames.map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
	execute: async (name, input) => handler(name, input),
});

const JAVAC = `[ERROR] COMPILATION ERROR :
[ERROR] /ws/src/main/java/com/x/ExcelReader.java:[76,45] cannot find symbol
  symbol:   class XSSFWorkbookEventReader
  location: class com.x.ExcelReader
[ERROR] -> [Help 1]`;

const run = async (deps: Omit<ConstructorParameters<typeof HarnessLoop>[0], "runId" | "log">) => {
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r1", log, ...deps });
	await loop.run("task").catch(() => undefined);
	return log.read();
};

describe("extractUnresolvedSymbols", () => {
	it("javac cannot-find-symbol with location", () => {
		expect(extractUnresolvedSymbols(JAVAC)).toEqual([
			{ path: "/ws/src/main/java/com/x/ExcelReader.java", line: 76, symbol: "XSSFWorkbookEventReader", locationClass: "com.x.ExcelReader" },
		]);
	});
	it("javac package does not exist", () => {
		const out = "[ERROR] /ws/src/A.java:[3,20] package org.acme.fake does not exist";
		expect(extractUnresolvedSymbols(out)).toEqual([{ path: "/ws/src/A.java", line: 3, symbol: "org.acme.fake" }]);
	});
	it("tsc Cannot find name", () => {
		const out = "src/app.ts(12,5): error TS2304: Cannot find name 'FooBar'";
		expect(extractUnresolvedSymbols(out)).toEqual([{ path: "src/app.ts", line: 12, symbol: "FooBar" }]);
	});
	it("non-symbol failures return empty", () => {
		expect(extractUnresolvedSymbols("[ERROR] Tests run: 5, Failures: 2")).toEqual([]);
	});
});

describe("parseSymbolLine", () => {
	it("import line → package + completion position", () => {
		expect(parseSymbolLine("import org.apache.poi.xssf.eventusermodel.XSSFWorkbookEventReader;"))
			.toEqual({ kind: "import", pkg: "org.apache.poi.xssf.eventusermodel", afterDot: "import org.apache.poi.xssf.eventusermodel.".length });
	});
	it("static import", () => {
		expect(parseSymbolLine("import static a.b.C;")).toEqual({ kind: "import", pkg: "a.b", afterDot: "import static a.b.".length });
	});
	it("qualified reference", () => {
		const q = parseSymbolLine("    org.apache.poi.xssf.eventusermodel.XSSFReader reader = null;");
		expect(q?.kind).toBe("qualified");
		expect(q?.pkg).toBe("org.apache.poi.xssf.eventusermodel");
	});
	it("plain line → undefined", () => {
		expect(parseSymbolLine("int x = 1;")).toBeUndefined();
	});
});

describe("loop implementation.symbol-facts", () => {
	const javacTools = tools(async (name) => name === "run_command"
		? { ok: false, output: JAVAC }
		: { ok: true, output: "ok" });
	const script = [acting(call("c1", "run_command", { command: "mvn test" })), finish()];

	it("emits a symbol-facts note with probe results after failed verification", async () => {
		const seen: { path: string; line: number; symbol?: string }[] = [];
		const events = await run({
			model: scriptedModel(script).model as never, tools: javacTools, writable: true, workspaceRoot: "/ws",
			symbolProbe: { resolve: async (q) => { seen.push(q); return { packageMembers: { pkg: "org.apache.poi.xssf.eventusermodel", members: ["XSSFReader", "XSSFSheetXMLHandler"] } }; } },
		});
		expect(seen).toEqual([{ path: "src/main/java/com/x/ExcelReader.java", line: 76, symbol: "XSSFWorkbookEventReader", locationClass: "com.x.ExcelReader" }]);
		const note = events.find((e) => e.type === "steer.note" && e.rule === "implementation.symbol-facts") as { text: string } | undefined;
		expect(note?.text).toContain("package org.apache.poi.xssf.eventusermodel contains XSSFReader, XSSFSheetXMLHandler");
		expect(note?.text).toContain("XSSFWorkbookEventReader does not exist there");
		expect(note?.text).toContain("do not guess another class");
	});

	it("receiver-members facts render the member-level correction", async () => {
		const events = await run({
			model: scriptedModel([acting(call("c1", "run_command", { command: "mvn test" })), finish()]).model as never,
			tools: javacTools,
			writable: true,
			workspaceRoot: "/ws",
			symbolProbe: {
				resolve: async () => ({
					receiverMembers: { receiver: "org.apache.poi.xssf.eventusermodel.XSSFReader", members: ["getSheetsData", "getSharedStringsTable", "getStylesTable"] },
				}),
			},
		});
		const note = events.find((e) => e.type === "steer.note" && e.rule === "implementation.symbol-facts") as { text: string } | undefined;
		expect(note?.text).toContain("XSSFReader members: getSheetsData, getSharedStringsTable, getStylesTable");
		expect(note?.text).toContain("XSSFWorkbookEventReader does not exist there");
	});

	it("probe absent → no note", async () => {
		const events = await run({ model: scriptedModel(script).model as never, tools: javacTools, writable: true, workspaceRoot: "/ws" });
		expect(events.filter((e) => (e as { rule?: string }).rule === "implementation.symbol-facts")).toEqual([]);
	});

	it("probe throws → no note, no crash", async () => {
		const events = await run({
			model: scriptedModel(script).model as never, tools: javacTools, writable: true, workspaceRoot: "/ws",
			symbolProbe: { resolve: async () => { throw new Error("ls died"); } },
		});
		expect(events.filter((e) => (e as { rule?: string }).rule === "implementation.symbol-facts")).toEqual([]);
	});

	it("same symbol probed once per run", async () => {
		let n = 0;
		const script2 = [
			acting(call("c1", "run_command", { command: "mvn test" })),
			acting(call("c2", "run_command", { command: "mvn test" })),
			finish(),
		];
		await run({
			model: scriptedModel(script2).model as never, tools: javacTools, writable: true, workspaceRoot: "/ws",
			symbolProbe: { resolve: async () => { n++; return { matches: [{ name: "X" }] }; } },
		});
		expect(n).toBe(1);
	});
});

describe("language-intel exemption from verify-before-reconstruction", () => {
	const rules = () => {
		const registered = builtinRules({ writable: true });
		return {
			before: registered.find((r) => r.rule.id === "implementation.verify-before-reconstruction")!.rule as HookRule<SteerContext["beforeTool"]>,
			after: registered.find((r) => r.rule.id === "implementation.verify-before-reconstruction.state")!.rule as HookRule<SteerContext["afterTool"]>,
		};
	};
	const beforeCtx = (name: string, input: unknown, turn: number): SteerContext["beforeTool"] => ({
		call: { callId: `${name}-${turn}`, name, input }, ledger: emptyLedger(), outcomes: {}, turn,
	});
	const afterCtx = (name: string, input: unknown, ok: boolean, turn: number, output = ""): SteerContext["afterTool"] => ({
		call: { callId: `${name}-${turn}`, name, input }, ok, output, ledger: emptyLedger(), turn,
	});

	it("get_symbol_context is allowed post-write while read_file stays refused", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1));
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 2))).toMatchObject({ kind: "deny" });
		for (const intel of ["get_symbol_context", "search_symbols", "get_completions", "get_file_structure", "get_diagnostics", "get_signature_help"])
			expect(await before.decide(beforeCtx(intel, { path: "src/A.java", line: 1 }, 2)), intel).toEqual({ kind: "allow" });
	});

	it("intel calls do not count toward repair-read rationing", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1));
		await after.decide(afterCtx("run_command", { command: "mvn test" }, false, 2, "[ERROR] cannot find symbol"));
		// Five intel calls — beyond MAX_REPAIR_READS — none counts as a repair read.
		for (let i = 0; i < 5; i++) {
			expect(await before.decide(beforeCtx("get_symbol_context", { path: "src/A.java" }, 3 + i))).toEqual({ kind: "allow" });
			await after.decide(afterCtx("get_symbol_context", { path: "src/A.java" }, true, 3 + i, "Class X"));
		}
		// Plain reads still rationed at 3.
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 10))).toEqual({ kind: "allow" });
		await after.decide(afterCtx("read_file", { path: "src/A.java" }, true, 10));
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 11))).toEqual({ kind: "allow" });
		await after.decide(afterCtx("read_file", { path: "src/A.java" }, true, 11));
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 12))).toEqual({ kind: "allow" });
		await after.decide(afterCtx("read_file", { path: "src/A.java" }, true, 12));
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 13))).toMatchObject({ kind: "deny" });
	});
});

describe("symbol.probe observability", () => {
	const javacTools = tools(async (name) => name === "run_command"
		? { ok: false, output: JAVAC }
		: { ok: true, output: "ok" });

	it("emits a symbol.probe event per attempt with outcome and latency", async () => {
		const events = await run({
			model: scriptedModel([acting(call("c1", "run_command", { command: "mvn test" })), finish()]).model as never,
			tools: javacTools, writable: true, workspaceRoot: "/ws",
			symbolProbe: { resolve: async () => ({ packageMembers: { pkg: "p", members: ["A", "B"] } }) },
		});
		const probes = events.filter((e) => e.type === "symbol.probe") as Array<{ outcome: string; symbol?: string; members?: number; latencyMs: number }>;
		expect(probes.length).toBeGreaterThan(0);
		expect(probes[0]).toMatchObject({ outcome: "facts", symbol: "XSSFWorkbookEventReader", members: 2 });
		expect(probes[0].latencyMs).toBeGreaterThanOrEqual(0);
	});

	it("empty probe results are recorded, not silent", async () => {
		const events = await run({
			model: scriptedModel([acting(call("c1", "run_command", { command: "mvn test" })), finish()]).model as never,
			tools: javacTools, writable: true, workspaceRoot: "/ws",
			symbolProbe: { resolve: async () => undefined },
		});
		const probes = events.filter((e) => e.type === "symbol.probe") as Array<{ outcome: string }>;
		expect(probes.length).toBeGreaterThan(0);
		expect(probes.every((p) => p.outcome === "empty")).toBe(true);
	});

	it("throwing probe records error outcome", async () => {
		const events = await run({
			model: scriptedModel([acting(call("c1", "run_command", { command: "mvn test" })), finish()]).model as never,
			tools: javacTools, writable: true, workspaceRoot: "/ws",
			symbolProbe: { resolve: async () => { throw new Error("cold ls"); } },
		});
		const probes = events.filter((e) => e.type === "symbol.probe") as Array<{ outcome: string }>;
		expect(probes.length).toBeGreaterThan(0);
		expect(probes.every((p) => p.outcome === "error")).toBe(true);
	});

	it("an empty probe does not blacklist the symbol — one retry is allowed, then it stops", async () => {
		let n = 0;
		const script = [
			acting(call("c1", "run_command", { command: "mvn test" })),
			acting(call("c2", "run_command", { command: "mvn test" })),
			acting(call("c3", "run_command", { command: "mvn test" })),
			acting(call("c4", "run_command", { command: "mvn test" })),
			finish(),
		];
		await run({
			model: scriptedModel(script).model as never,
			tools: javacTools, writable: true, workspaceRoot: "/ws",
			symbolProbe: { resolve: async () => { n++; return undefined; } },
		});
		expect(n).toBe(2);
	});

	it("/private/var javac paths normalize against a /var workspace root", async () => {
		const privateJavac = JAVAC.replace("/ws/src", "/private/ws/src");
		const localTools = tools(async (name) => name === "run_command" ? { ok: false, output: privateJavac } : { ok: true, output: "ok" });
		const seen: string[] = [];
		await run({
			model: scriptedModel([acting(call("c1", "run_command", { command: "mvn test" })), finish()]).model as never,
			tools: localTools, writable: true, workspaceRoot: "/ws",
			symbolProbe: { resolve: async (q) => { seen.push(q.path); return undefined; } },
		});
		expect(seen[0]).toBe("src/main/java/com/x/ExcelReader.java");
	});
});

describe("extractUnresolvedSymbols — member-level errors", () => {
	const javacMemberError = [
		"[ERROR] src/main/java/com/threadestimator/ExcelReader.java:[90,45] cannot find symbol",
		"  symbol:   method getSheets",
		"  location: class org.apache.poi.xssf.eventusermodel.XSSFReader",
		"[ERROR] src/main/java/com/threadestimator/ExcelReader.java:[198,12] cannot find symbol",
		"  symbol:   method setSharedStrings",
		"  location: class org.apache.poi.xssf.eventusermodel.XSSFReader",
	].join("\n");

	it("captures the receiver class from javac location lines", () => {
		const sites = extractUnresolvedSymbols(javacMemberError);
		expect(sites.length).toBeGreaterThanOrEqual(1);
		expect(sites[0]!.symbol).toBe("getSheets");
		expect(sites[0]!.locationClass).toBe("org.apache.poi.xssf.eventusermodel.XSSFReader");
	});

	it("leaves locationClass undefined for class-level errors without a location line", () => {
		const out = extractUnresolvedSymbols(
			"[ERROR] src/main/java/com/threadestimator/ExcelReader.java:[4,42] cannot find symbol\n  symbol:   class XSSFEventExcelReader",
		);
		expect(out[0]!.symbol).toBe("XSSFEventExcelReader");
		expect(out[0]!.locationClass).toBeUndefined();
	});
});
