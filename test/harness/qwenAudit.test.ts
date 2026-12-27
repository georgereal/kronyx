/**
 * Regressions from the qwen capability audit (docs/reports/qwen-capability-audit-2026-12-17.md).
 * Each case replays an episode from the 2m-r3/r4/r5 logs against the real rule/tool code.
 */
import { describe, expect, it } from "vitest";
import type { HookRule } from "../../src/harness/core/contracts";
import { emptyLedger } from "../../src/harness/core/taskLedger";
import { builtinRules, failureSpecFrom, type SteerContext } from "../../src/harness/defaults/steering";
import { FILTER_HID_OUTCOME_NOTE, verificationExitCanBeMasked, verificationOutcomeHidden } from "../../src/harness/tools/verification";

const hiddenOutcome = `tool error: exit 1\n(${FILTER_HID_OUTCOME_NOTE} — the filter hid the build's own output. Run the build/test command without piping it into grep; the harness distills its errors for you.)`;

describe("F1 — a filter-hidden verification outcome is unknown, never a failure (2m-r5 E12)", () => {
	const rules = () => {
		const registered = builtinRules({ writable: true });
		const get = <T>(id: string) => registered.find((r) => r.rule.id === id)!.rule as HookRule<T>;
		return {
			before: get<SteerContext["beforeTool"]>("implementation.verify-before-reconstruction"),
			after: get<SteerContext["afterTool"]>("implementation.verify-before-reconstruction.state"),
			failureRepair: get<SteerContext["afterTool"]>("implementation.verify-failure-repair"),
			errorTrend: get<SteerContext["afterTool"]>("implementation.error-trend"),
		};
	};
	const before = (name: string, input: unknown, turn: number): SteerContext["beforeTool"] => ({ call: { callId: `${name}-${turn}`, name, input }, ledger: emptyLedger(), outcomes: {}, turn });
	const after = (name: string, input: unknown, ok: boolean, turn: number, output = ""): SteerContext["afterTool"] => ({ call: { callId: `${name}-${turn}`, name, input }, ok, output, ledger: emptyLedger(), turn });
	const grepCompile = { command: "cd /ws && mvn compile 2>&1 | grep -A 3 \"ERROR\"" };
	const compile = { command: "cd /ws && mvn compile 2>&1" };

	it("classifies the marker as masked only for verification commands", () => {
		expect(verificationOutcomeHidden(hiddenOutcome)).toBe(true);
		expect(verificationOutcomeHidden("tool error: exit 1\n[ERROR] x.java:[3,1] cannot find symbol")).toBe(false);
		expect(verificationExitCanBeMasked(grepCompile.command)).toBe(false);
		expect(verificationExitCanBeMasked(grepCompile.command, hiddenOutcome)).toBe(true);
		// A grep that DID match shows the build's real errors — that failure is real.
		expect(verificationExitCanBeMasked(grepCompile.command, "tool error: exit 1\n[ERROR] A.java:[82,61] cannot find symbol")).toBe(false);
	});

	it("allows the unmasked rerun the tool asked for (T72 fail → edits → T77 hidden → T78 rerun)", async () => {
		const { before: b, after: a } = rules();
		await a.decide(after("run_command", compile, false, 72, "tool error: exit 1\n[ERROR] T.java:[30,11] exception InvalidFormatException has already been caught"));
		await a.decide(after("edit_file", { path: "src/main/java/T.java", edits: [] }, true, 75));
		await a.decide(after("run_command", grepCompile, false, 77, hiddenOutcome));
		for (const turn of [78, 79, 80]) expect(await b.decide(before("run_command", compile, turn))).toEqual({ kind: "allow" });
	});

	it("does not quote the hidden-outcome note as 'the failure you are repairing' nor steer repair/trend on it", async () => {
		const { failureRepair, errorTrend } = rules();
		expect(await failureRepair.decide(after("run_command", grepCompile, false, 77, hiddenOutcome))).toEqual({ kind: "allow" });
		expect(await errorTrend.decide(after("run_command", grepCompile, false, 77, hiddenOutcome))).toEqual({ kind: "allow" });
	});
});

describe("F7a — repair notes quote the compiler's first error, not the exit banner (2m-r5 E3)", () => {
	// Real T19 output (paths shortened).
	const t19 = [
		"tool error: exit 1",
		"[harness: removed 2 IDE-compiled class file(s) with baked-in compile errors before building (target/classes/com/threadestimator/ExcelReader.class) — the build below reflects current sources]",
		"[INFO] Scanning for projects...",
		"[INFO] --- compiler:3.13.0:compile (default-compile) @ ThreadEstimator ---",
		"[ERROR] COMPILATION ERROR : ",
		"[ERROR] /ws/src/main/java/com/threadestimator/ExcelReader.java:[80,57] cannot find symbol",
		"  symbol:   method getPart()",
		"  location: interface org.apache.poi.openxml4j.opc.PackageProperties",
		"[ERROR] /ws/src/main/java/com/threadestimator/ExcelReader.java:[83,61] incompatible types: java.lang.String cannot be converted to java.util.regex.Pattern",
		"[INFO] BUILD FAILURE",
	].join("\n");

	it("verify-failure-repair names ExcelReader.java:[80,57]", async () => {
		const rule = builtinRules({ writable: true }).find((r) => r.rule.id === "implementation.verify-failure-repair")!.rule as HookRule<SteerContext["afterTool"]>;
		const note = await rule.decide({ call: { callId: "c", name: "run_command", input: { command: "mvn compile 2>&1" } }, ok: false, output: t19, ledger: emptyLedger(), turn: 19 });
		expect(note.kind).toBe("note");
		const text = note.kind === "note" ? note.text : "";
		expect(text).toContain("ExcelReader.java:[80,57] cannot find symbol");
		expect(text).not.toMatch(/First error: tool error/);
	});

	it("failureSpecFrom leads with the compiler error", () => {
		const spec = failureSpecFrom(t19);
		expect(spec.startsWith("tool error")).toBe(false);
		expect(spec).toContain("[80,57] cannot find symbol");
	});
});

import { failingMembers, memberName, memberSimilarity, rankSignatures, type ClasspathIndex } from "../../src/languages/java/classpathFacts";
import { createTypeApiTool, resolveType, splitTypeAndMember } from "../../src/tools/typeApiTool";

// Real javap -public lines for OPCPackage (poi-ooxml 5.2.5), declaration order, trimmed.
const OPC_LINES = [
	"public static org.apache.poi.openxml4j.opc.OPCPackage open(java.lang.String) throws org.apache.poi.openxml4j.exceptions.InvalidFormatException;",
	"public static org.apache.poi.openxml4j.opc.OPCPackage create(java.io.File);",
	"public void flush();",
	"public void close() throws java.io.IOException;",
	"public void revert();",
	"public org.apache.poi.openxml4j.opc.PackagePart getPart(org.apache.poi.openxml4j.opc.PackagePartName);",
	"public java.util.ArrayList<org.apache.poi.openxml4j.opc.PackagePart> getPartsByContentType(java.lang.String);",
	"public java.util.List<org.apache.poi.openxml4j.opc.PackagePart> getPartsByName(java.util.regex.Pattern);",
];

describe("F4 — classpath facts rank the members near the model's wrong guess (2m-r5 T49)", () => {
	it("extracts the guessed member names from javac errors", () => {
		const out = "[ERROR] /p/ExcelReader.java:[80,57] cannot find symbol\n  symbol:   method getPartsByPath(java.lang.String)\n  location: variable pkg of type org.apache.poi.openxml4j.opc.OPCPackage\n[ERROR] method getItemAt in class SharedStringsTable cannot be applied to given types;";
		expect(failingMembers(out).sort()).toEqual(["getItemAt", "getPartsByPath"]);
	});
	it("names members correctly and scores getParts* above open/create/flush", () => {
		expect(memberName(OPC_LINES[0]!)).toBe("open");
		expect(memberName("public org.apache.poi.xssf.model.SharedStringsTable();")).toBe("SharedStringsTable");
		expect(memberSimilarity("getPartsByName", "getPartsByPath")).toBeGreaterThan(0);
		expect(memberSimilarity("open", "getPartsByPath")).toBe(0);
		expect(memberSimilarity("getCount", "getPartsByPath")).toBe(0); // a lone shared "get" is noise
	});
	it("puts the getPart family inside a cap that declaration order filled with open/create/flush", () => {
		const declOrder = rankSignatures(OPC_LINES, [], 4).map(memberName);
		expect(declOrder).not.toContain("getPartsByName");
		const ranked = rankSignatures(OPC_LINES, ["getPartsByPath"], 4).map(memberName);
		expect(ranked.slice(0, 3).sort()).toEqual(["getPart", "getPartsByContentType", "getPartsByName"]);
	});
});

describe("F8 — get_type_api answers 'what methods does X have' by name (2m-r5 E3–E8)", () => {
	const index: ClasspathIndex = {
		classes: new Map([
			["org.apache.poi.openxml4j.opc.OPCPackage", "/m2/poi-ooxml-5.2.5.jar"],
			["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler", "/m2/poi-ooxml-5.2.5.jar"],
			["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler.SheetContentsHandler", "/m2/poi-ooxml-5.2.5.jar"],
			["org.apache.poi.xssf.binary.XSSFBSheetHandler", "/m2/poi-ooxml-5.2.5.jar"],
			["a.Dup", "/x.jar"],
			["b.Dup", "/y.jar"],
		]),
		binaryNames: new Map([["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler.SheetContentsHandler", "org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler$SheetContentsHandler"]]),
		bySimple: new Map([
			["OPCPackage", ["org.apache.poi.openxml4j.opc.OPCPackage"]],
			["XSSFSheetXMLHandler", ["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler"]],
			["SheetContentsHandler", ["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler.SheetContentsHandler"]],
			["XSSFBSheetHandler", ["org.apache.poi.xssf.binary.XSSFBSheetHandler"]],
			["Dup", ["a.Dup", "b.Dup"]],
		]),
		classpath: "/m2/poi-ooxml-5.2.5.jar",
	};
	const calls: string[] = [];
	const tool = createTypeApiTool("/ws", {
		index: async () => index,
		signatures: async (_cp, fq, opts) => {
			calls.push(fq);
			return fq.endsWith("OPCPackage") ? rankSignatures(OPC_LINES, opts.focus ?? [], opts.limit ?? 14) : ["public void startElement(java.lang.String);"];
		},
	});
	const run = (input: { type: string; member?: string }) => tool.execute(input as never, {} as never) as Promise<string>;

	it("splits Class.member and Class#member", () => {
		expect(splitTypeAndMember("OPCPackage.getPartsByName")).toEqual({ type: "OPCPackage", member: "getPartsByName" });
		expect(splitTypeAndMember("org.x.OPCPackage#open")).toEqual({ type: "org.x.OPCPackage", member: "open" });
		expect(splitTypeAndMember("org.apache.poi.xssf.model.SharedStringsTable")).toEqual({ type: "org.apache.poi.xssf.model.SharedStringsTable" });
	});
	it("a wrong member guess gets 'no member' plus the real neighbors first, with java.lang stripped", async () => {
		const out = await run({ type: "OPCPackage", member: "getPartsByPath" });
		expect(out).toContain("org.apache.poi.openxml4j.opc.OPCPackage (poi-ooxml-5.2.5.jar)");
		expect(out).toContain("No member named getPartsByPath. Closest real members first:");
		const body = out.split("\n").slice(2, 5).join("\n");
		expect(body).toContain("getPartsByName(java.util.regex.Pattern)");
		expect(out).toContain("getPartsByContentType(String)");
	});
	it("an existing member is confirmed", async () => {
		expect(await run({ type: "OPCPackage.getPartsByName" })).toContain("getPartsByName exists — 1 overload(s)");
	});
	it("lists nested types and resolves them to their javap binary name", async () => {
		expect(await run({ type: "XSSFSheetXMLHandler" })).toContain("Nested types: SheetContentsHandler");
		await run({ type: "SheetContentsHandler" });
		expect(calls).toContain("org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler$SheetContentsHandler");
	});
	it("a misremembered class name answers with the nearest real classes", async () => {
		const out = await run({ type: "SheetHandler" });
		expect(out).toContain("No class named SheetHandler");
		expect(out).toContain("org.apache.poi.xssf.binary.XSSFBSheetHandler");
		expect(resolveType(index, "Dup").candidates).toEqual(["a.Dup", "b.Dup"]);
		expect(await run({ type: "Dup" })).toContain("Several classes are named Dup");
	});
	it("non-Maven workspaces are pointed at position-based lookup", async () => {
		const none = createTypeApiTool("/ws", { index: async () => undefined, signatures: async () => [] });
		expect(await none.execute({ type: "X" } as never, {} as never)).toContain("get_symbol_context");
	});
});

import { noSymbolMatchText } from "../../src/tools/ideLabels";

describe("F7 — search_symbols' empty answer never claims a library member is absent (2m-r5 E5)", () => {
	it("member-shaped queries say the index has types only and point at get_type_api", () => {
		const out = noSymbolMatchText(["OPCPackage.getPartsByName"]);
		expect(out).not.toMatch(/may not exist/);
		expect(out).toContain("dependency TYPE names only");
		expect(out).toContain("get_type_api");
		expect(noSymbolMatchText(["getPartsByName"])).toContain("says nothing about whether a library method exists");
	});
	it("type queries still nudge toward real class names; no get_type_api hint when it isn't offered", () => {
		expect(noSymbolMatchText(["SheetHandler"])).toContain("closest real class names");
		expect(noSymbolMatchText(["SheetHandler"], new Set(["read_file"]))).not.toContain("get_type_api");
	});
});

import { readFileSync } from "node:fs";
import { researchFraming, webResearchUseless } from "../../src/harness/core/loop";
import { distillAnswer, focusTermsOf } from "../../src/tools/stackExchange";

describe("F2 — research keeps the evidence that earned relevance (2m-r5 T8/T10, R3 T14)", () => {
	// Recorded Stack Exchange answer qwen's web_search returned at R5 T8 and T10.
	const body = (JSON.parse(readFileSync(new URL("../fixtures/research/so-42285272.json", import.meta.url), "utf8")) as { body: string }).body;
	const query = "Apache POI XSSF event API XSSFReader streaming read formula evaluation example";
	const ctor = /new XSSFSheetXMLHandler\(\s*styles, null, strings, sheetHandler, formatter, false\)/;

	it("document-order distillation lost the constructor at the 900-char snippet cap (the R5 shape)", () => {
		expect(distillAnswer(body, [], 900)).not.toMatch(ctor);
	});
	it("focus-ranked distillation keeps the 6-arg constructor at both caps, and drops the output dump", () => {
		for (const cap of [900, 1400]) {
			const out = distillAnswer(body, [], cap, focusTermsOf(query));
			expect(out.length).toBeLessThanOrEqual(cap);
			expect(out).toMatch(ctor);
			expect(out).not.toContain('"2/28/12","2/28/2012"');
		}
	});
	it("answers that fit the cap are unchanged", () => {
		expect(distillAnswer(body, [], 10_000, focusTermsOf(query))).toBe(distillAnswer(body, [], 10_000));
	});
	it("language-rule and pure-assertion failures are not routed to web research", () => {
		expect(webResearchUseless("[ERROR] /p/A.java:[12,9] unreported exception java.io.IOException; must be caught or declared to be thrown")).toBe(true);
		expect(webResearchUseless("[ERROR] /p/A.java:[40,30] Alternatives in a multi-catch statement cannot be related by subclassing")).toBe(true);
		expect(webResearchUseless("Tests run: 5, Failures: 2\nexpected: <3> but was: <0>")).toBe(true);
		expect(webResearchUseless("Tests run: 5, Errors: 1\njava.lang.NoSuchMethodError: org.apache.poi.X.y()")).toBe(false);
		expect(webResearchUseless("[ERROR] cannot find symbol\n  symbol: method getPartsByPath(String)")).toBe(false);
	});
	it("'trust these facts' framing only when the excerpt names the failing subject", () => {
		expect(researchFraming("Use XSSFReader r = new XSSFReader(pkg);", "org.apache.poi.xssf.eventusermodel.XSSFReader")).toContain("trust these facts");
		expect(researchFraming("XSSFReader reads sheets via XSSFSheetXMLHandler.", "XSSFWorkbookEventReader")).toContain("trust these facts");
		const unrelated = researchFraming("SXSSF is a streaming extension of XSSF for writing very large files.", "getPartsByPath");
		expect(unrelated).not.toContain("trust these facts");
		expect(unrelated).toContain("not ground truth");
	});
});

import { apiFactLines, cleanHoverMarkdown } from "../../src/context/ingest/apiLookupFacts";
import { factsNote, failureFocus, pointerAnswer } from "../../src/context/adapters/harnessProjection";
import type { HarnessState } from "../../src/harness/core/projections";

describe("F3 — language-server answers are facts, not history (2m-r5 T32→T34)", () => {
	// The recorded T32 get_repair_context result, abbreviated (the jdt command URI was ~1.5k chars).
	const t32 = [
		"Hover:",
		"```java",
		"List<PackagePart> org.apache.poi.openxml4j.opc.OPCPackage.getPartsByName(Pattern namePattern)",
		"```",
		"",
		"Retrieve parts by name",
		"Source: *[poi-ooxml-5.2.5.jar](command:java.open.file?%5B%22jdt%253A%252F%252Fcontents%252Fpoi-ooxml-5.2.5.jar%22%5D)*",
		"",
		"Signature:",
		"  getPartsByName(Pattern namePattern) : List<PackagePart>",
		"",
		"Quick fixes:",
		"  0: Extract interface... [refactor.extract.interface]",
	].join("\n");

	it("hover markdown drops editor-internal link targets", () => {
		const clean = cleanHoverMarkdown(t32);
		expect(clean).not.toContain("command:");
		expect(clean).toContain("Source: poi-ooxml-5.2.5.jar");
	});
	it("extracts the declaration and signature lines, never docs or quick fixes", () => {
		expect(apiFactLines("get_repair_context", t32)).toEqual([
			"List<PackagePart> org.apache.poi.openxml4j.opc.OPCPackage.getPartsByName(Pattern namePattern)",
			"getPartsByName(Pattern namePattern) : List<PackagePart>",
		]);
		expect(apiFactLines("read_file", t32)).toEqual([]);
		expect(apiFactLines("get_type_api", "No class named SheetHandler on the project's dependency classpath")).toEqual([]);
	});
	it("the Facts block keeps the hover after its result is compressed", () => {
		const state = { messages: [{ kind: "tool", callId: "c1", name: "get_repair_context", ok: true, output: t32, seq: 255 }] } as unknown as HarnessState;
		expect(factsNote(state)).toContain("OPCPackage.getPartsByName(Pattern namePattern)");
	});
	it("pointers never cut inside an identifier (the '…OPCPackage.getPart…' shape)", () => {
		const answer = "Hover: List<PackagePart> org.apache.poi.openxml4j.opc.OPCPackage.getPartsByName(Pattern namePattern) — Retrieve parts by name, sorted";
		const p = pointerAnswer(answer);
		expect(p).toContain("getPartsByName(Pattern namePattern)");
		const long = `${"word ".repeat(30)}org.apache.poi.openxml4j.opc.OPCPackage.getPartsByName(Pattern namePattern)`;
		expect(pointerAnswer(long)).not.toMatch(/getPart…|\.\w+ …$/);
	});
	it("under the cap, facts about the failing symbol are evicted last", () => {
		const filler = (i: number) => ({ kind: "system", rule: "research.facts", seq: 100 + i, text: `Unrelated fact ${i}: ${"x".repeat(3400)}` });
		const state = { messages: [
			{ kind: "tool", callId: "c1", name: "get_repair_context", ok: true, output: t32, seq: 50 },
			filler(0),
		] } as unknown as HarnessState;
		expect(factsNote(state)).not.toContain("getPartsByName(Pattern namePattern)");
		const focus = failureFocus({ ok: false, output: "[ERROR] /p/ExcelReader.java:[80,57] cannot find symbol\n  symbol:   method getPartsByName(String)\n  location: variable pkg of type OPCPackage" });
		expect(focus.has("getPartsByName")).toBe(true);
		expect(factsNote(state, -1, focus)).toContain("getPartsByName(Pattern namePattern)");
	});
});

import { callerBrokenRules } from "../../src/harness/defaults/callerBroken";

describe("F9 — a checked exception escaping a changed public method is a caller break (2m-r3/r5)", () => {
	const READER = ["   1| package com.te;", "   2| public class ExcelReader {", "   3|     public List<Row> read(Path p) throws IOException {", "   4|         return null; }", "   5| }"].join("\n");
	const decide = async (rules: ReturnType<typeof callerBrokenRules>, ctx: { call: { callId: string; name: string; input: unknown }; ok: boolean; output: string }) => {
		const out: { kind: string; text?: string }[] = [];
		for (const r of rules) out.push(await (r.rule as { decide: (c: unknown) => Promise<{ kind: string; text?: string }> }).decide(ctx));
		return out.find((d) => d.kind === "note");
	};
	it("names the untouched caller and quotes the original throws clause", async () => {
		const rules = callerBrokenRules();
		await decide(rules, { call: { callId: "r", name: "read_file", input: { path: "src/main/java/com/te/ExcelReader.java" } }, ok: true, output: READER });
		await decide(rules, { call: { callId: "w", name: "edit_file", input: { path: "src/main/java/com/te/ExcelReader.java" } }, ok: true, output: "ok" });
		const note = await decide(rules, { call: { callId: "v", name: "run_command", input: { command: "mvn test" } }, ok: false,
			output: "[ERROR] /ws/src/test/java/com/te/ExcelReaderTest.java:[41,27] unreported exception org.apache.poi.openxml4j.exceptions.OpenXML4JException; must be caught or declared to be thrown" });
		expect(note?.text).toContain("throw OpenXML4JException");
		expect(note?.text).toContain("ExcelReaderTest.java");
		expect(note?.text).toContain("handle OpenXML4JException inside ExcelReader.java");
		expect(note?.text).toContain("public List<Row> read(Path p) throws IOException");
	});
	it("stays silent when the unreported exception is inside a file the run wrote", async () => {
		const rules = callerBrokenRules();
		await decide(rules, { call: { callId: "r", name: "read_file", input: { path: "src/main/java/com/te/ExcelReader.java" } }, ok: true, output: READER });
		await decide(rules, { call: { callId: "w", name: "edit_file", input: { path: "src/main/java/com/te/ExcelReader.java" } }, ok: true, output: "ok" });
		expect(await decide(rules, { call: { callId: "v", name: "run_command", input: { command: "mvn compile" } }, ok: false,
			output: "[ERROR] /ws/src/main/java/com/te/ExcelReader.java:[12,9] unreported exception java.io.IOException; must be caught or declared to be thrown" })).toBeUndefined();
	});
});

import { requestNamesFile } from "../../src/harness/defaults/steering";

describe("step-replay finding — spec protection must not refuse a test file the request asks to change (code-multiply)", () => {
	const task = "Add a multiply function to calculator.js, export it, add a test for it in calculator.test.js, and run the test suite to verify.";
	it("a request naming the test file unlocks it; negated or unnamed mentions do not", () => {
		expect(requestNamesFile(task, "calculator.test.js")).toBe(true);
		expect(requestNamesFile(task, "src/calculator.test.js")).toBe(true);
		expect(requestNamesFile(task, "other.test.js")).toBe(false);
		expect(requestNamesFile("Fix the reader. Do not modify ExcelReaderTest.java.", "src/test/java/x/ExcelReaderTest.java")).toBe(false);
		expect(requestNamesFile("Add or update tests covering multi-row input.", "src/test/java/x/ExcelReaderTest.java")).toBe(false);
		expect(requestNamesFile("Update ExcelReaderTest.java to cover formulas.", "src/test/java/x/ExcelReaderTest.java")).toBe(true);
	});
});
