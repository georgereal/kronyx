import { describe, expect, it } from "vitest";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import type { ResearchProvider, ResearchQuery } from "../../src/harness/core/policies/research";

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

const javacFail = tools(async (name) => (name === "run_command" ? { ok: false, output: JAVAC } : { ok: true, output: "ok" }), ["run_command", "write_file"]);
/** A real API misuse that is NOT an unresolved symbol — harness web research still applies here.
 *  (Unresolved symbols get a documentation-lookup suggestion instead; see the last test.) */
const JAVAC_TYPES = `[ERROR] COMPILATION ERROR :
[ERROR] /ws/src/main/java/com/x/ExcelReader.java:[76,45] incompatible types: com.x.XSSFWorkbookEventReader cannot be converted to org.apache.poi.openxml4j.opc.OPCPackage
[ERROR] -> [Help 1]`;
const typesFail = tools(async (name) => (name === "run_command" ? { ok: false, output: JAVAC_TYPES } : { ok: true, output: "ok" }), ["run_command", "write_file"]);

const run = async (deps: Omit<ConstructorParameters<typeof HarnessLoop>[0], "runId" | "log">) => {
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r1", log, ...deps });
	await loop.run("rework the excel reader to streaming").catch(() => undefined);
	return log.read();
};

const round = (i: number) =>
	acting(
		call(`w${i}`, "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: `// attempt ${i}\nclass ExcelReader {}` }),
		call(`c${i}`, "run_command", { command: "mvn test" }),
	);
const failingScript = (rounds: number) => [
	...Array.from({ length: rounds }, (_, i) => round(i)),
	finish(),
];

function fakeResearch(facts = "XSSFReader reads sheets via XSSFSheetXMLHandler.SheetContentsHandler; formulas arrive through formulaResultCell."):
	{ provider: ResearchProvider; queries: ResearchQuery[] } {
	const queries: ResearchQuery[] = [];
	return {
		queries,
		provider: {
			research: async (q) => {
				queries.push(q);
				return facts ? { facts, source: "web" as const, citations: ["https://poi.apache.org/xssf"] } : { facts: "", source: "none" as const, citations: [] };
			},
		},
	};
}

describe("escalation ladder — harness-side research", () => {
	it("fires research after the threshold of consecutive same-signature failures and injects the facts", async () => {
		const { provider, queries } = fakeResearch();
		const events = await run({
			model: scriptedModel(failingScript(4)).model as never,
			tools: typesFail, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		expect(queries.length).toBe(1);
		expect(queries[0].subject).toContain("XSSFWorkbookEventReader");
		expect(queries[0].language).toBe("java");
		expect(queries[0].evidence).toContain("incompatible types");
		const requested = events.find((e) => e.type === "research.requested");
		expect(requested).toBeTruthy();
		const facts = events.find((e) => e.type === "research.facts") as { facts: string; citations: string[]; source: string } | undefined;
		expect(facts?.source).toBe("web");
		expect(facts?.facts).toContain("XSSFSheetXMLHandler");
		expect(facts?.citations).toEqual(["https://poi.apache.org/xssf"]);
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "research.facts") as { text: string } | undefined;
		expect(note?.text).toContain("trust these facts over recall");
		expect(note?.text).toContain("formulaResultCell");
	});

	it("does not fire before the threshold", async () => {
		const { provider, queries } = fakeResearch();
		await run({
			model: scriptedModel(failingScript(2)).model as never,
			tools: javacFail, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		expect(queries.length).toBe(0);
	});

	it("fires once per signature, not per failure", async () => {
		const { provider, queries } = fakeResearch();
		await run({
			model: scriptedModel(failingScript(5)).model as never,
			tools: typesFail, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		expect(queries.length).toBe(1);
	});

	it("a passing verification resets the count — resolution clears stuckness", async () => {
		const { provider, queries } = fakeResearch();
		let failures = 0;
		const flaky = tools(async (name) => {
			if (name !== "run_command") return { ok: true, output: "ok" };
			failures++;
			// fail, fail, pass, fail, fail — never 3 consecutive
			return failures % 3 === 0 ? { ok: true, output: "BUILD SUCCESS" } : { ok: false, output: JAVAC };
		}, ["run_command", "write_file"]);
		await run({
			model: scriptedModel(failingScript(6)).model as never,
			tools: flaky, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		expect(queries.length).toBe(0);
	});

	it("compile passes do NOT reset a recurring test-failure streak (the qwen-spiral regression)", async () => {
		// Live-measured 2026-12-16: mvn compile passing between identical mvn test
		// failures reset the streak and research never fired on 9 identical failures.
		const { provider, queries } = fakeResearch();
		const failThenCompilePass = tools(async (name, input) => {
			if (name !== "run_command") return { ok: true, output: "ok" };
			const cmd = String((input as { command?: string }).command ?? "");
			if (cmd.includes("mvn compile")) return { ok: true, output: "BUILD SUCCESS" };
			return { ok: false, output: "ERROR StatusLogger Log4j2 could not find a logging implementation\n[ERROR] Tests run: 11, Errors: 11" };
		}, ["run_command", "write_file"]);
		const script = [];
		for (let i = 0; i < 3; i++) {
			script.push(
				acting(
					call(`w${i}`, "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: `// a${i}\nclass ExcelReader {}` }),
					call(`c${i}`, "run_command", { command: "mvn test -q 2>&1" }),
					call(`k${i}`, "run_command", { command: "mvn compile -q 2>&1" }),
				),
			);
		}
		script.push(finish());
		await run({ model: scriptedModel(script).model as never, tools: failThenCompilePass, writable: true, workspaceRoot: "/ws", research: provider });
		expect(queries.length).toBe(1);
	});

	it("no provider wired → no research events, no crash", async () => {
		const events = await run({
			model: scriptedModel(failingScript(5)).model as never,
			tools: javacFail, writable: true, workspaceRoot: "/ws",
		});
		expect(events.filter((e) => e.type === "research.requested")).toEqual([]);
	});

	it("persistent failure after research pauses with a specific question for the user", async () => {
		const { provider } = fakeResearch();
		const events = await run({
			model: scriptedModel(failingScript(7)).model as never,
			tools: javacFail, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		const exhausted = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "research.exhausted");
		expect(exhausted).toBeTruthy();
		const paused = events.find((e) => e.type === "run.status" && (e as { status?: string }).status === "paused") as { reason?: string } | undefined;
		expect(paused?.reason).toBe("question");
		// Asked through the same channel as ask_user, so the chat renders a question, not a limit stop.
		const asked = events.find((e) => e.type === "user.question") as { questions: Array<{ question: string }> } | undefined;
		expect(asked?.questions[0]?.question).toContain("pointed it to the library's documentation");
	});

	it("empty research results still emit durable research.facts with source none", async () => {
		const { provider } = fakeResearch("");
		const events = await run({
			model: scriptedModel(failingScript(4)).model as never,
			tools: typesFail, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		const facts = events.find((e) => e.type === "research.facts") as { source: string; facts: string } | undefined;
		expect(facts?.source).toBe("none");
		// and no facts note is injected when there is nothing to say
		expect(events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "research.facts")).toBeUndefined();
	});
	it("research.exhausted fires once per run even across a resume with a fresh loop instance", async () => {
		// Measured noise: qwen round 5 emitted this note 10x because each resume
		// constructs a fresh HarnessLoop and in-memory dedup reset. The durable
		// event log is the only state that survives — budgets seed from it.
		const { provider } = fakeResearch();
		const log = new MemoryEventLog(() => 1);
		const first = new HarnessLoop({
			runId: "r1", log,
			model: scriptedModel(failingScript(7)).model as never,
			tools: javacFail, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		await first.run("rework the excel reader to streaming").catch(() => undefined);
		const afterFirst = await log.read();
		const firstCount = afterFirst.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "research.exhausted").length;
		expect(firstCount).toBe(1);

		// Resume: a brand-new instance on the SAME log, more identical failures.
		const second = new HarnessLoop({
			runId: "r1", log,
			model: scriptedModel(failingScript(7)).model as never,
			tools: javacFail, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		await second.run("continue").catch(() => undefined);
		const afterSecond = await log.read();
		const totalCount = afterSecond.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "research.exhausted").length;
		expect(totalCount).toBe(1);
	});

	it("an unresolved-symbol failure gets a documentation-lookup suggestion, never a harness web search", async () => {
		const { provider, queries } = fakeResearch();
		const events = await run({
			model: scriptedModel(failingScript(4)).model as never,
			tools: javacFail, writable: true, workspaceRoot: "/ws",
			research: provider,
		});
		expect(queries.length).toBe(0);
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "research.suggest") as { text: string } | undefined;
		expect(note?.text).toContain("XSSFWorkbookEventReader");
	});
});
