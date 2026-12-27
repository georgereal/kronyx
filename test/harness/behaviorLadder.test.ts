import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, HarnessLoop, failingTestName, isBehaviorFailure, stuckFailureSummary } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import type { ModelPort, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import { contractSites, deadPrivateMethodRanges, renderContractFacts } from "../../src/harness/tools/contractFacts";
import { parseJavadocs } from "../../src/languages/java/javadoc";

/**
 * The behaviour-failure rungs and the reworked question rung, on the qwen 2m-r2 shape: the build is green,
 * `mvn test` keeps failing on assertions (one wrong library call), and the model edits between runs.
 * Measured before this: no rung fired for ~40 turns / 900k tokens, and across 484 recorded runs the
 * question rung reached a user once.
 */

function scriptedModel(script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>) {
	const model: ModelPort = {
		async complete() {
			const next = script.shift();
			if (!next) return { text: "done", toolCalls: [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
			return { text: next.text ?? "", toolCalls: next.calls ?? next.toolCalls ?? [], usage: next.usage ?? { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return model;
}
const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const acting = (...calls: ToolCall[]) => ({ text: "", calls });

const SUREFIRE = `[INFO] Running com.threadestimator.ExcelReaderTest
[ERROR] Tests run: 11, Failures: 7, Errors: 0, Skipped: 0, Time elapsed: 0.447 s <<< FAILURE! -- in com.threadestimator.ExcelReaderTest
[ERROR] com.threadestimator.ExcelReaderTest.testNormalOutput_CSVFormat -- Time elapsed: 0.011 s <<< FAILURE!
org.opentest4j.AssertionFailedError: should contain markdown link for repo name ==> expected: <true> but was: <false>
[ERROR]   ExcelReaderTest.testNormalOutput_CSVFormat:113 should contain markdown link for repo name ==> expected: <true> but was: <false>
[ERROR] Tests run: 11, Failures: 7, Errors: 0, Skipped: 0
[INFO] BUILD FAILURE`;
const COMPILE = `[ERROR] COMPILATION ERROR :
[ERROR] /ws/src/main/java/com/x/ExcelReader.java:[76,45] incompatible types: int cannot be converted to java.lang.String
[INFO] BUILD FAILURE`;

const READER = "src/main/java/com/threadestimator/ExcelReader.java";
const CONTRACT = "- ExcelReader.java:245 CellReference.convertColStringToIndex(String ref) — takes in a column reference portion of a CellRef and converts it from ALPHA-26 number format to 0-based base 10.";

/** One repair cycle: an edit to the reader, then the suite. */
const cycle = (i: number) => [
	acting(call(`w${i}`, "edit_file", { path: READER, edits: [{ old_text: "a", new_text: `b${i}` }] })),
	acting(call(`t${i}`, "run_command", { command: "mvn test" })),
];
/** Turns that spend the episode's budget without verifying — API lookups, which no read gate refuses. */
const reads = (n: number, tag: string) => Array.from({ length: n }, (_, i) => acting(call(`${tag}${i}`, "get_type_api", { type: `CellReference${tag}${i}` })));

const tools = (testOutput: (n: number) => ToolResult): ToolPort => {
	let runs = 0;
	return {
		specs: () => ["run_command", "edit_file", "read_file", "get_type_api"].map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
		execute: async (name) => (name === "run_command" ? testOutput(++runs) : { ok: true, output: name === "get_type_api" ? "No class named that on the project's dependency classpath." : "edited" }),
	};
};
const failing = () => tools(() => ({ ok: false, output: `tool error: exit 1\n${SUREFIRE}` }));

const rules = (events: readonly SessionEvent[]) => events.filter((e) => e.type === "steer.note").map((e) => (e as { rule: string }).rule);
const asked = (events: readonly SessionEvent[]) => events.filter((e) => e.type === "user.question") as Array<Extract<SessionEvent, { type: "user.question" }>>;

async function runLoop(script: ReturnType<typeof acting>[], t: ToolPort, extra: Partial<ConstructorParameters<typeof HarnessLoop>[0]> = {}, log = new MemoryEventLog(() => 1)) {
	const files: string[][] = [];
	const loop = new HarnessLoop({
		runId: "r1", log, model: scriptedModel(script), tools: t, writable: true, workspaceRoot: "/ws",
		contractFacts: async (f) => {
			files.push([...f]);
			return CONTRACT;
		},
		...extra,
	});
	await loop.run("make ExcelReader stream rows; tests in ExcelReaderTest must pass").catch(() => undefined);
	return { events: await log.read(), files, log };
}

describe("behaviour failures — classification", () => {
	it("assertion/test-error output is behavioural; compile gaps never are", () => {
		expect(isBehaviorFailure(SUREFIRE)).toBe(true);
		expect(isBehaviorFailure("[ERROR] Tests run: 11, Failures: 0, Errors: 10, Skipped: 0")).toBe(true);
		expect(isBehaviorFailure(COMPILE)).toBe(false);
		expect(isBehaviorFailure(`${SUREFIRE}\n[ERROR] cannot find symbol`)).toBe(false);
		expect(failingTestName(SUREFIRE)).toBe("ExcelReaderTest.testNormalOutput_CSVFormat");
	});

	it("the question's failure summary is user-readable for compile errors too (paths reduced to file names)", () => {
		const compile = "[ERROR] COMPILATION ERROR :\n[ERROR] /tmp/ws/src/main/java/com/threadestimator/ExcelReader.java:[232,36] <anonymous com.threadestimator.ExcelReader$SheetHandler$1> is not abstract and does not override abstract method getArrayFormulaRange() in org.apache.poi.ss.usermodel.Cell\n[INFO] BUILD FAILURE";
		const summary = stuckFailureSummary(compile);
		expect(summary).toContain("ExcelReader.java:[232,36]");
		expect(summary).not.toMatch(/src|\/tmp/);
	});
});

describe("behaviour ladder (qwen 2m-r2: green build, 7 assertion failures, one wrong library call)", () => {
	it("contracts at the 2nd failure, the observe method at the 3rd, then a real question — never web research", async () => {
		const queries: unknown[] = [];
		const { events, files } = await runLoop(Array.from({ length: 7 }, (_, i) => cycle(i)).flat(), failing(), {
			research: { research: async (q) => { queries.push(q); return { facts: "noise", source: "web", citations: [] }; } },
		});
		const fired = rules(events).filter((r) => r.startsWith("behavior.") || r.startsWith("research."));
		expect(fired).toEqual(["behavior.contracts", "behavior.observe"]);
		// The contracts are for the files the run wrote, and land verbatim in the note.
		expect(files[0]).toEqual([READER]);
		const contracts = events.find((e) => e.type === "steer.note" && e.rule === "behavior.contracts") as { text: string };
		expect(contracts.text).toContain("convertColStringToIndex(String ref) — takes in a column reference portion");
		const observe = events.find((e) => e.type === "steer.note" && e.rule === "behavior.observe") as { text: string };
		expect(observe.text).toContain("`ExcelReaderTest.testNormalOutput_CSVFormat`");
		expect(observe.text).toContain("temporary print");
		expect(queries).toEqual([]);
		// The question rung: asked once, through user.question, in user language, naming what was tried.
		const q = asked(events);
		expect(q).toHaveLength(1);
		expect(q[0]!.questions[0]!.question).toMatch(/^I'm stuck: `mvn test` has failed 6 times over \d+ turns \(7 of 11 tests failing — ExcelReaderTest\.testNormalOutput_CSVFormat: should contain markdown link for repo name\)/);
		expect(q[0]!.questions[0]!.question).toContain("checked the library calls against their documentation, asked for the intermediate values to be traced");
		const pause = events.find((e) => e.type === "run.status" && e.status === "paused") as { reason?: string };
		expect(pause.reason).toBe("question");
	});

	it("cost reaches the question even when the model verifies rarely (the r2 shape: 4 runs in ~40 turns)", async () => {
		const script = [...cycle(0), ...reads(8, "a"), ...cycle(1), ...reads(8, "b"), ...cycle(2), ...reads(8, "c"), ...cycle(3), ...reads(4, "d")];
		const { events } = await runLoop(script, failing());
		expect(rules(events).filter((r) => r.startsWith("behavior."))).toEqual(["behavior.contracts", "behavior.observe"]);
		// 4 failures (< 3+3) but past askAfterTurns (24 at l1): the user is asked.
		expect(asked(events)).toHaveLength(1);
		expect(asked(events)[0]!.questions[0]!.question).toContain("has failed 4 times");
	});

	it("survives a resume: a fresh loop on the same log continues the episode instead of restarting it", async () => {
		const log = new MemoryEventLog(() => 1);
		// The first process stops mid-episode (turn cap), the way a paused run ends before a resume.
		const first = await runLoop([...cycle(0), ...cycle(1)], failing(), { limits: { ...DEFAULT_LIMITS, maxTurns: 4 } }, log);
		expect(first.events.filter((e) => e.type === "run.status").at(-1)).toMatchObject({ status: "paused" });
		expect(rules(first.events).filter((r) => r.startsWith("behavior."))).toEqual(["behavior.contracts"]);
		const second = new HarnessLoop({
			runId: "r1", log, model: scriptedModel([...cycle(2), ...cycle(3), ...cycle(4), ...cycle(5)]), tools: failing(), writable: true, workspaceRoot: "/ws",
			contractFacts: async () => CONTRACT,
		});
		await second.recover();
		await second.resume().catch(() => undefined);
		const events = await log.read();
		// No second contracts note, the observe rung at the 3rd failure overall, and the question at the 6th.
		expect(rules(events).filter((r) => r.startsWith("behavior."))).toEqual(["behavior.contracts", "behavior.observe"]);
		// The first process's turn-limit stop asks the user to continue; the stuck question comes once, at the 6th.
		expect(asked(events)).toHaveLength(2);
		expect(asked(events)[0]!.questions[0]!.question).toMatch(/^This run reached its limit of 4 turns/);
		expect(asked(events)[1]!.questions[0]!.question).toContain("has failed 6 times");
	});

	it("a passing suite ends the episode: later failures start the ladder over", async () => {
		const t = tools((n) => (n === 3 ? { ok: true, output: "[INFO] Tests run: 11, Failures: 0\n[INFO] BUILD SUCCESS" } : { ok: false, output: `tool error: exit 1\n${SUREFIRE}` }));
		const { events } = await runLoop(Array.from({ length: 5 }, (_, i) => cycle(i)).flat(), t);
		// Failures 1-2 → contracts; pass at 3; failures 4-5 are a new episode → contracts again at its 2nd failure.
		expect(rules(events).filter((r) => r.startsWith("behavior."))).toEqual(["behavior.contracts", "behavior.contracts"]);
		expect(asked(events)).toEqual([]);
	});

	it("compile failures never get the behaviour rungs", async () => {
		const t = tools(() => ({ ok: false, output: `tool error: exit 1\n${COMPILE}` }));
		const { events } = await runLoop(Array.from({ length: 4 }, (_, i) => cycle(i)).flat(), t);
		expect(rules(events).filter((r) => r.startsWith("behavior."))).toEqual([]);
	});

	it("unattended hosts answer the question in-loop, the same way they answer ask_user", async () => {
		const seen: string[] = [];
		const { events } = await runLoop(Array.from({ length: 8 }, (_, i) => cycle(i)).flat(), failing(), {
			answerQuestion: async (q) => { seen.push(q); return "Proceed with your best judgment."; },
		});
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatch(/^I'm stuck: `mvn test` has failed 6 times/);
		expect(events.some((e) => e.type === "run.status" && e.status === "paused" && (e as { reason?: string }).reason === "question")).toBe(false);
		expect(events.some((e) => e.type === "user.input" && (e as { text: string }).text === "Proceed with your best judgment.")).toBe(true);
	});

	it("contractFacts survives the runner deps-forwarding path", async () => {
		const { runHarness } = await import("../../src/harness/core/runner");
		const log = new MemoryEventLog(() => 1);
		let probed = 0;
		await runHarness(
			{
				runId: "r1", log, model: scriptedModel([...cycle(0), ...cycle(1)]), tools: failing(), writable: true, workspaceRoot: "/ws",
				contractFacts: async () => { probed++; return CONTRACT; },
				emit: () => {},
			} as never,
			"make ExcelReader stream rows",
		).catch(() => undefined);
		expect(probed).toBe(1);
	});
});

// The r2 reader, trimmed to the shapes that matter: a dead private helper calling library methods,
// an overridden callback, the static utility misuse, and a library constructor.
const R2_READER = `package com.threadestimator;

import org.apache.poi.ss.usermodel.*;
import org.apache.poi.ss.util.CellReference;
import org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler;

public class ExcelReader {
    private static String getCellString(Cell cell) {
        if (cell == null) return "";
        return cell.getStringCellValue().trim();
    }

    public void read() throws Exception {
        XSSFSheetXMLHandler h = new XSSFSheetXMLHandler(null, null, new SheetHandler(), false);
    }

    private static class SheetHandler implements XSSFSheetXMLHandler.SheetContentsHandler {
        @Override
        public void cell(String cellRef, String formattedValue, XSSFComment comment) {
            int colIndex = CellReference.convertColStringToIndex(cellRef);
        }
    }
}
`;
const INDEX = {
	classes: new Map([
		["org.apache.poi.ss.usermodel.Cell", "/m2/poi.jar"],
		["org.apache.poi.ss.util.CellReference", "/m2/poi.jar"],
		["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler", "/m2/poi-ooxml.jar"],
		["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler.SheetContentsHandler", "/m2/poi-ooxml.jar"],
	]),
	bySimple: new Map([["Cell", ["org.apache.poi.ss.usermodel.Cell"]], ["CellReference", ["org.apache.poi.ss.util.CellReference"]], ["XSSFSheetXMLHandler", ["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler"]]]),
};

describe("contract facts — library calls in the run's own code", () => {
	it("finds static calls, overrides and constructors; skips calls inside private helpers nothing calls", () => {
		expect(deadPrivateMethodRanges(R2_READER)).toEqual([[8, 11]]);
		const sites = contractSites("src/main/java/com/threadestimator/ExcelReader.java", R2_READER, INDEX);
		expect(sites.map((s) => `${s.kind} ${s.fqcn.split(".").pop()}#${s.member}@${s.line}`)).toEqual([
			"static CellReference#convertColStringToIndex@20",
			"override SheetContentsHandler#cell@19",
			"constructor XSSFSheetXMLHandler#XSSFSheetXMLHandler@14",
		]);
		// getCellString's Cell calls are dead code: not where the behaviour comes from.
		expect(sites.some((s) => s.fqcn.endsWith(".Cell"))).toBe(false);
	});

	it("renders each site with its line, source parameter names and the documented contract", () => {
		const sites = contractSites("src/main/java/com/threadestimator/ExcelReader.java", R2_READER, INDEX);
		const docs = {
			"org.apache.poi.ss.util.CellReference": parseJavadocs(`package x; public class CellReference {
				/** takes in a column reference portion of a CellRef and converts it from ALPHA-26 number format to 0-based base 10. 'A' -&gt; 0 */
				public static int convertColStringToIndex(String ref) { return 0; } }`, ["CellReference"]),
			"org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler.SheetContentsHandler": parseJavadocs(`package x; public class XSSFSheetXMLHandler {
				public interface SheetContentsHandler {
					/** A cell, with the given formatted value (may be null), and possibly a comment (may be null), was encountered. */
					void cell(String cellReference, String formattedValue, XSSFComment comment);
				} }`, ["XSSFSheetXMLHandler", "SheetContentsHandler"]),
		} as Record<string, ReturnType<typeof parseJavadocs>>;
		const text = renderContractFacts(sites, (fq) => (docs[fq] ? { ...docs[fq]!, source: "s.jar" } : undefined))!;
		expect(text.split("\n")).toEqual([
			"- ExcelReader.java:20 CellReference.convertColStringToIndex(String ref) — takes in a column reference portion of a CellRef and converts it from ALPHA-26 number format to 0-based base 10. 'A' -> 0",
			"- ExcelReader.java:19 (your override) XSSFSheetXMLHandler.SheetContentsHandler.cell(String cellReference, String formattedValue, XSSFComment comment) — A cell, with the given formatted value (may be null), and possibly a comment (may be null), was encountered.",
		]);
	});
});
