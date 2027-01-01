import { describe, expect, it } from "vitest";
import { bracketDamage, lineRangeDamage, type FixTrial } from "../../src/tools/matching";
import { compileErrors, compileFixHints, escapeFix, plausibleLine } from "../../src/languages/java/compileHints";
import { unreadCollections } from "../../src/languages/java/unreadRows";
import { failureDigest } from "../../src/context/ingest/failureDigest";
import { leftoversIn } from "../../src/harness/tools/leftovers";
import { UpstreamPin, openRouterGenerationLookup, pinsUpstream } from "../../src/harness/adapters/openai/upstreamPin";
import { printSiteOf } from "../../src/harness/tools/printSites";
import { chatBody } from "../../src/agent/openaiWire";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { nextMoveLine, noOpEditFix, ownRefusedDeclaration, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";

// Fixes from the nemotron adv-v10-plan-r18 review: cut edits that unbalance the file, corrected lines that do not
// parse, a ternary flagged as computing nothing, and one OpenRouter upstream per run.
const FILE = "src/main/java/x/Main.java";
const before = [
	"class Main {",
	"  static void run(String sort, String top) {",
	'    boolean sortSize = (sort == null || sort.equals("size"));',
	'    if (top != null && !top.equals("")) {',
	"      System.out.println(top);",
	"    }",
	"  }",
	"}",
	"",
].join("\n");

describe("r18 edit fixes", () => {
	it("an edit whose new_text was cut at a quote, leaving the file unbalanced, is refused naming the edit", () => {
		const cutNew = "    if (top != null && !top.equals(";
		const after = before.replace('    if (top != null && !top.equals("")) {\n      System.out.println(top);', cutNew);
		const msg = bracketDamage(FILE, before, after, [{ label: "Edit 3", newText: cutNew }]);
		expect(msg).toBeDefined();
		expect(msg).toContain("Edit 3");
	});

	it("an edit that keeps the file balanced, or a file unbalanced before, or a non-C file, passes", () => {
		const after = before.replace('sort.equals("size")', '"size".equals(sort)');
		expect(bracketDamage(FILE, before, after, [{ label: "Edit 1", newText: '"size".equals(sort)' }])).toBeUndefined();
		const broken = before.replace("  }\n}", "}");
		expect(bracketDamage(FILE, broken, broken + "(", [{ label: "Edit 1", newText: "(" }])).toBeUndefined();
		expect(bracketDamage("notes.md", "a", "a(", [{ label: "Edit 1", newText: "(" }])).toBeUndefined();
	});

	it("a corrected line is shown only when it leaves the file parsing no worse (r18 seq 109)", () => {
		const bad = before.replace('sort.equals("size"));', 'sort.equals("size"));"size");');
		const lines = bad.split("\n");
		expect(plausibleLine(bad, 3, '    boolean sortSize = (sort == null || sort.equals("size"));')).toBe(true);
		// r18's wrong hint: the leftover kept, one `)` dropped.
		expect(plausibleLine(bad, 3, '    boolean sortSize = (sort == null || sort.equals("size"));"size";')).toBe(false);
		expect(lines.length).toBeGreaterThan(3);
	});

	it("the leftover tail after a complete statement gets the line up to its `;`", () => {
		const bad = before.replace('sort.equals("size"));', 'sort.equals("size"));"size");');
		const out = `[ERROR] /w/${FILE}:[3,64] not a statement\n`;
		const hints = compileFixHints(out, (p) => (p.endsWith("Main.java") ? bad : undefined));
		const text = hints.map((h) => h.fix).join("\n");
		expect(text).toContain('sort.equals("size"));`');
		expect(text).not.toContain('"size"));"size";');
	});

	it("a ternary choosing between different strings computes something; identical branches do not", () => {
		const noop = (body: string) => leftoversIn(FILE, `class A {\n  void m(int n, int x) {\n${body}\n  }\n}\n`, "class A {}\n").filter((l) => l.kind === "noop");
		expect(noop('    System.err.println(n + " duplicate" + (n == 1 ? "" : "s") + " dropped.");')).toEqual([]);
		expect(noop("    int y = x == 0 ? 0 : 0;")).toHaveLength(1);
		expect(noop('    String s = n > 1 ? "a" : "a";')).toHaveLength(1);
	});
});

describe("UpstreamPin", () => {
	it("pins the first upstream that answers, and leaves a profile's own routing alone", async () => {
		const pin = new UpstreamPin(true);
		const sent: Array<Record<string, unknown>> = [];
		const post = async (b: Record<string, unknown>) => (sent.push(b), "ok");
		await pin.send({ model: "m" }, post);
		pin.answered("Fireworks");
		pin.answered("DeepInfra");
		await pin.send({ model: "m" }, post);
		await pin.send({ model: "m", provider: { only: ["X"] } }, post);
		expect(sent[0]!.provider).toBeUndefined();
		expect(sent[1]!.provider).toEqual({ order: ["Fireworks"], allow_fallbacks: false });
		expect(sent[2]!.provider).toEqual({ only: ["X"] });
	});

	it("a pinned request that fails is sent once unpinned and the pin is dropped; an abort is not retried", async () => {
		const pin = new UpstreamPin(true);
		pin.answered("Fireworks");
		const sent: Array<Record<string, unknown>> = [];
		const flaky = async (b: Record<string, unknown>) => {
			sent.push(b);
			if (b.provider) throw new Error("503");
			return "ok";
		};
		await expect(pin.send({ model: "m" }, flaky)).resolves.toBe("ok");
		await pin.send({ model: "m" }, flaky);
		expect(sent.map((b) => !!b.provider)).toEqual([true, false, false]);

		const p2 = new UpstreamPin(true);
		p2.answered("Fireworks");
		const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
		let calls = 0;
		await expect(p2.send({}, async () => { calls++; throw abort; })).rejects.toBe(abort);
		expect(calls).toBe(1);
	});

	it("is off unless enabled, and enabled for OpenRouter only", async () => {
		const pin = new UpstreamPin(false);
		pin.answered("Fireworks");
		expect(pin.apply({ model: "m" })).toEqual({ model: "m" });
		expect(pinsUpstream("openrouter", "")).toBe(true);
		expect(pinsUpstream("custom", "https://openrouter.ai/api/v1")).toBe(true);
		expect(pinsUpstream("openai", "https://api.openai.com/v1")).toBe(false);
	});
});

// nemotron adv-v10-plan-r19.

describe("r19 fixes", () => {
	const file = [
		"class T {",
		"  void m(String ext) {",
		'    if (ext.equals("csv")) {',
		"      try {",
		"        read();",
		"      } catch (Exception e) {",
		"        return;",
		"      }",
		'    } else if (".xlsx".equals(ext)) {',
		"      read();",
		"    } else {",
		'      System.err.println("Error: Unknown file extension: " + ext);',
		"    }",
		"  }",
		"}",
		"",
	];
	it("replace_lines over a `}` it does not keep is moved to the line it fits (T15)", () => {
		const nt = '    } else if (ext.equals("xlsx")) {';
		const before = file.join("\n");
		const after = [...file.slice(0, 7), nt, ...file.slice(9)].join("\n");
		const trial: FixTrial = {};
		const msg = lineRangeDamage("src/T.java", before, after, file.slice(7, 9).join("\n"), nt, 8, 9, trial);
		expect(msg).toContain("Lines 8-9 close 1 `{` opened above them; your new_text opens and closes the same number of `{`, so 1 `}` is missing");
		expect(trial.range).toEqual({ s: 9, e: 9 });
		expect(trial.done).toContain("line 8 stayed");
		expect(lineRangeDamage("src/T.java", before, [...file.slice(0, 8), nt, ...file.slice(9)].join("\n"), file[8]!, nt, 9, 9)).toBeUndefined();
	});

	it("a trimmed message matches a literal ending in a space, and an empty value with options passed says so", () => {
		const site = printSiteOf("Error: Unknown file extension:", [{ path: "src/T.java", text: file.join("\n") }], 1024, ["--sort", "--top"], ["--sort=size", "--top=3"]);
		expect(site?.line).toBe(12);
		expect(site?.note).toContain("`--sort=size`, `--top=3`");
	});

	it("the generation lookup reads provider_name, retrying until the record exists", async () => {
		let n = 0;
		const fake = (async () => {
			n++;
			return n < 2 ? new Response("", { status: 404 }) : new Response(JSON.stringify({ data: { provider_name: "Fireworks" } }));
		}) as unknown as typeof fetch;
		const lookup = openRouterGenerationLookup("https://openrouter.ai/api/v1/", "k", fake, [0, 0, 0]);
		expect(await lookup("gen-1")).toBe("Fireworks");
		expect(await lookup("resp_1")).toBeUndefined();
	});

	it("a response naming no upstream pins the looked-up one for later requests", async () => {
		const pin = new UpstreamPin(true);
		pin.answered(undefined, "gen-1", async () => "DeepInfra");
		await new Promise((r) => setTimeout(r, 0));
		expect(pin.current).toBe("DeepInfra");
		expect((pin.apply({ model: "m" }) as Record<string, unknown>).provider).toEqual({ order: ["DeepInfra"], allow_fallbacks: false });
	});
});

describe("r20 fixes", () => {
	it("a complete new_text with uneven brackets is refused with its counts, not blamed on a quote (T11)", () => {
		const before = "class A {\n  void m(String s) {\n    if (!ok(s)) {\n    }\n  }\n}\n";
		const nt = 'if (!ok(Double.parseDouble(s.replaceAll("[A-Za-z]", ""))) {';
		const msg = bracketDamage("A.java", before, before.replace("if (!ok(s)) {", nt), [{ label: "Edit 6", newText: nt }])!;
		expect(msg).toContain("has 4 `(` and 3 `)`");
		expect(msg).not.toContain("ended the string");
	});

	it("edit_file goes out without its script form, strict or not (T4, T5, T7)", () => {
		const tool = { name: "edit_file", description: "Edit a file. Or pass a script to run instead.", inputSchema: { type: "object", properties: { path: { type: "string" }, edits: { type: "array" }, script: { type: "string" }, files: { type: "array" } } } };
		for (const strictTools of [false, true]) {
			const fn = (chatBody({ model: "m", messages: [], tools: [tool], strictTools } as never) as { tools: Array<{ function: { description: string; parameters: { properties: Record<string, unknown> } } }> }).tools[0]!.function;
			expect(Object.keys(fn.parameters.properties)).toEqual(["path", "edits"]);
			expect(fn.description).not.toContain("script");
		}
	});
});

describe("r20 compile hint", () => {
	it("a library class used as `X.MEMBER` without an import gets the import, not 'declare it first'", () => {
		const src = "package x;\n\nimport org.apache.poi.ss.usermodel.Cell;\n\nclass T {\n  boolean s(Cell c) {\n    return c.getCellType() == CellType.STRING;\n  }\n}\n";
		const out = "[ERROR] /w/src/main/java/x/T.java:[7,32] cannot find symbol\n[ERROR]   symbol:   variable CellType\n[ERROR]   location: class x.T\n";
		const library = { bySimple: new Map([["CellType", ["com.microsoft.schemas.office.visio.x2012.main.CellType", "org.apache.poi.ss.usermodel.CellType"]], ["Cell", ["org.apache.poi.ss.usermodel.Cell"]]]), complete: true };
		const [h] = compileFixHints(out, (p) => (p.endsWith("T.java") ? src : undefined), 6, ["src/main/java/x/T.java"], library);
		expect(h!.fix).toContain("add `import org.apache.poi.ss.usermodel.CellType;`");
		expect(h!.fix).not.toContain("declare `CellType` first");
	});
});

describe("r21 fixes", () => {
	it("a run check's output filters come off; other shell forms stay", async () => {
		const { unfilteredCommand } = await import("../../src/harness/tools/commandText");
		expect(unfilteredCommand('mvn -q compile && java -cp "target/classes:$(cat target/cp.txt)" x.T w.csv 2>&1 | tail -1')).toBe('mvn -q compile && java -cp "target/classes:$(cat target/cp.txt)" x.T w.csv 2>&1');
		expect(unfilteredCommand("java -cp x x.T a.csv --format=csv 2>/dev/null | head -1")).toBe("java -cp x x.T a.csv --format=csv 2>&1");
		expect(unfilteredCommand('java -cp "a|b" x.T a.csv 2>&1 | grep -i "not-a-size"')).toBe('java -cp "a|b" x.T a.csv 2>&1');
		expect(unfilteredCommand("java -cp x x.T a.csv || echo failed")).toBe("java -cp x x.T a.csv || echo failed");
	});
});

describe("r22 compile hints", () => {
	const read = (src: string) => (p: string) => (p.endsWith("T.java") ? src : undefined);
	it("a method the file never declares gets its declaration with a return type and where to put it", () => {
		const src = "package x;\n\nclass T {\n  static void run(String s) {\n    if (!isValidFileSize(s)) {\n      return;\n    }\n  }\n}\n";
		const out = "[ERROR] /w/src/main/java/x/T.java:[5,10] cannot find symbol\n[ERROR]   symbol:   method isValidFileSize(java.lang.String)\n[ERROR]   location: class x.T\n";
		const [h] = compileFixHints(out, read(src), 6, ["src/main/java/x/T.java"]);
		expect(h!.fix).toContain("private static boolean isValidFileSize(String");
		expect(h!.fix).toContain("closing `}` at line 9");
	});

	it("a member asked of a String names the variable's real type, not a missing declaration", () => {
		const src = "package x;\n\nimport java.util.List;\n\nclass T {\n  record Row(String name, int lineNumber) {}\n  static void run(List<String> rows) {\n    for (String row : rows) {\n      System.out.println(row.lineNumber);\n    }\n  }\n}\n";
		const out = "[ERROR] /w/src/main/java/x/T.java:[9,29] cannot find symbol\n[ERROR]   symbol:   variable lineNumber\n[ERROR]   location: variable row of type java.lang.String\n";
		const [h] = compileFixHints(out, read(src), 6, ["src/main/java/x/T.java"]);
		expect(h!.fix).toContain("`row` on line 9 is a `String`");
		expect(h!.fix).toContain("`Row` at line 6 declares one");
		expect(h!.fix).not.toContain("declare `lineNumber`");
	});
});

describe("r22 bracket refusals name the edit", () => {
	const file = "class T {\n    void run(String s) {\n        if (!ok(s)) {\n            return;\n        }\n    }\n\n    private static double parse(String text) {\n        return 0;\n    }\n}\n";
	it("a new method missing its last `}` is named, and the new_text comes back completed (T7)", () => {
		const oldT = "private static double parse(String text) {";
		const trial: FixTrial = {};
		const newT = "private static boolean isValid(String text) { try { return true; } catch (RuntimeException e) { return false; }\n\n    private static double parse(String text) {";
		const msg = bracketDamage("T.java", file, file.replace(oldT, newT), [{ label: "Edit 2", newText: newT, oldText: oldT }], trial)!;
		expect(msg).toContain("Edit 2's new_text opens one `{` more than its old_text: its new `isValid` method is never closed");
		expect(trial.text).toContain("return false; } }\n\n    private static double parse(");
		expect(trial.done).toContain("the harness added it after");
	});

	it("when two edits each look one brace off, the one opening a new method is named (T7 as sent)", () => {
		const oldT = "private static double parse(String text) {";
		const newT = "private static boolean isValid(String text) { return true;\n\n    private static double parse(String text) {";
		const msg = bracketDamage("T.java", file, file.replace(oldT, newT), [{ label: "Edit 1", newText: "if (!ok(s)) {", oldText: "if (!ok(s)) {\n            // check\n        }" }, { label: "Edit 2", newText: newT, oldText: oldT }])!;
		expect(msg).toContain("its new `isValid` method is never closed");
	});

	it("a stray `}` is named, with the new_text without it (T6)", () => {
		const oldT = "if (!ok(s)) {";
		const newT = "if (!ok(s)) {\n            // check\n        }";
		const trial: FixTrial = {};
		const msg = bracketDamage("T.java", file, file.replace(oldT, newT), [{ label: "Edit 1", newText: newT, oldText: oldT }], trial)!;
		expect(msg).toContain("Edit 1's new_text closes one `}` more than its old_text");
		expect(trial.text).toBe(file.replace(oldT, "if (!ok(s)) {\n            // check"));
	});
});

describe("r22 next move after a missing method", () => {
	const MAIN = "src/main/java/x/T.java";
	let seq = 0;
	const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
	const call = (callId: string, name: string, input: unknown, output: string, ok = true): SessionEvent[] => [
		ev({ type: "model.response", text: "", toolCalls: [{ callId, name, input }] }),
		ev({ type: "tool.requested", callId, name, input }),
		ev({ type: "tool.finished", callId, name, ok, output }),
	];
	const task = { id: "t1", title: "Write T", acceptance: { kind: "command", command: "mvn -q test" }, dependsOn: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "Edit T.java", status: "pending", callIds: [], signal: { tool: "write_file" } }], runId: "r" };
	const FAIL = `[ERROR] /ws/${MAIN}:[5,14] cannot find symbol\n  symbol:   method isValid(java.lang.String)\n  location: class x.T\n[ERROR] /ws/${MAIN}:[7,9] cannot find symbol\n  symbol:   variable total\n  location: class x.T\n`;
	const HINT = "This file declares no method `isValid`: declare it as `private static boolean isValid(String value) { … }`. Put it before the class's closing `}` at line 12 (replace_lines 12-12 with the method followed by `}`).";
	const build = () => [
		ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q compile", ok: false, output: FAIL }),
	];
	const events = (): SessionEvent[] => {
		seq = 0;
		const head = [ev({ type: "user.input", text: "go" }), ev({ type: "task.created", task }), ...call("w1", "write_file", { path: MAIN, content: "x" }, `Wrote ${MAIN}`)];
		const refused = call("e1", "edit_file", { path: MAIN, edits: [{ old_text: "    private static double parse(String text) {", new_text: "    private static boolean isValid(String text) {\n        return text != null;\n\n    private static double parse(String text) {" }] }, "tool error: These edits would leave T.java with 1 `{` never closed", false);
		const b = build();
		return [...head, ...refused, ...b, ev({ type: "compile.hints", forSeq: b[0]!.seq, hints: [{ path: MAIN, line: 5, error: "cannot find symbol", fix: HINT }, { path: MAIN, line: 7, error: "cannot find symbol", fix: "Nothing in this file declares `total`." }] })];
	};

	it("a refused edit that held only the header is not offered as a method (nemotron adv-focus-r27)", () => {
		for (const text of ["    private static List<String> read(String path) {", "    private static List<String> read(String path) { }"]) {
			seq = 0;
			const st = [ev({ type: "user.input", text: "go" }), ...call("e1", "replace_lines", { path: MAIN, start_line: 3, end_line: 3, new_text: text }, "tool error: refused", false)].reduce(reduce, initialState());
			expect(ownRefusedDeclaration(st, toolInputsByCallId(st), "read")).toBeUndefined();
		}
	});

	it("the model's own refused method comes back completed, with where it goes", () => {
		const st = events().reduce(reduce, initialState());
		const inputs = toolInputsByCallId(st);
		expect(ownRefusedDeclaration(st, inputs, "isValid")?.text).toBe("private static boolean isValid(String text) {\n        return text != null; }");
		const next = nextMoveLine(st, inputs, "r")!;
		expect(next).toContain("the line that calls it is fine");
		expect(next).toContain("before the class's closing `}` at line 12");
		expect(next).toContain("return text != null; }");
	});

	it("an error about something missing that stays through edits never asks to resend its line", () => {
		seq = 0;
		const evs: SessionEvent[] = [ev({ type: "user.input", text: "go" }), ev({ type: "task.created", task }), ...call("w1", "write_file", { path: MAIN, content: "x" }, `Wrote ${MAIN}`)];
		for (let i = 0; i < 3; i++) {
			const b = build();
			evs.push(...b, ev({ type: "compile.hints", forSeq: b[0]!.seq, hints: [{ path: MAIN, line: 5, error: "cannot find symbol", fix: HINT }] }));
			if (i < 2) evs.push(...call(`e${i}`, "replace_lines", { path: MAIN, start_line: 5, end_line: 5, new_text: "if (!isValid(s)) {" }, `Replaced lines 5-5 of ${MAIN}`));
		}
		const st = evs.reduce(reduce, initialState());
		const next = nextMoveLine(st, toolInputsByCallId(st), "r")!;
		expect(next).toContain("has stayed through 2 edits. Sending the line again as it is cannot help");
		expect(next).not.toContain("replace only line 5");
	});

	it("a no-op edit of the calling line is answered with the declaration to add", () => {
		const st = events().reduce(reduce, initialState());
		const fix = noOpEditFix(st, toolInputsByCallId(st), MAIN, 5, 5)!;
		expect(fix).toContain("Line 5 as it is fails the build");
		expect(fix).toContain("private static boolean isValid(String text)");
	});
});

describe("r16-r22 corpus rules", () => {
	it("an escape written once too often loses one backslash; a regex's single one is doubled", () => {
		expect(escapeFix('Pattern.compile("^([0-9.\\\\\\,]+)$");')?.line).toBe('Pattern.compile("^([0-9.\\\\,]+)$");');
		expect(escapeFix('s.split("\\.")')?.line).toBe('s.split("\\\\.")');
		expect(escapeFix('String t = "a\\tb\\\\c";')).toBeUndefined();
	});

	it("`Comparator.naturalOrder().ignoreCase()` becomes String.CASE_INSENSITIVE_ORDER", () => {
		const src = "package x;\n\nimport java.util.*;\n\nclass T {\n  record Row(String name) {}\n  void s(List<Row> rows) {\n    rows.sort(Comparator.comparing((Row r) -> r.name(), Comparator.naturalOrder().ignoreCase()));\n  }\n}\n";
		const out = "[ERROR] /w/src/main/java/x/T.java:[8,83] cannot find symbol\n  symbol:   method ignoreCase()\n  location: interface java.util.Comparator<T>\n";
		const [h] = compileFixHints(out, () => src, 6, ["src/main/java/x/T.java"]);
		expect(h!.fix).toContain("rows.sort(Comparator.comparing((Row r) -> r.name(), String.CASE_INSENSITIVE_ORDER));");
	});
});

describe("r23 input fixes", () => {
	const SRC = [
		"package x;",
		"import java.util.*;",
		"class T {",
		"    public static void main(String[] args) {",
		"        List<String> allRows = new ArrayList<>();",
		"        Set<String> seen = new HashSet<>();",
		"        for (String path : args) {",
		"            read(path, allRows);",
		"            if (!seen.add(path)) continue;",
		"        }",
		"    }",
		"    private static void read(List<String> rows, String csvPath) {",
		"        rows.add(csvPath);",
		"    }",
		"    private static void read(String csvPath, List<String> rows) {",
		"        System.err.println(\"bad in \" + path);",
		"        rows.add(csvPath);",
		"    }",
		"    private static void processOutput(String captured, String path, Set<String> seen, List<String> rows) {",
		"        rows.add(captured);",
		"    }",
		"}",
		"",
	].join("\n");
	const read = () => SRC;

	it("a variable declared only in another method gets the parameter fix and its call", () => {
		const out = "[ERROR] /w/src/main/java/x/T.java:[16,50] cannot find symbol\n  symbol:   variable path\n  location: class x.T\n";
		const [h] = compileFixHints(out, read, 6, ["src/main/java/x/T.java"]);
		expect(h!.fix).toContain("Line 16 is in method `read` (line 15), and `path` is declared only in `main` (line 7)");
		expect(h!.fix).toContain("add a parameter `String path` to `read(String csvPath, List<String> rows)`");
	});

	it("an undeclared method whose arguments fit a near-named one in another order gets the corrected call", () => {
		const src = SRC.replace("            read(path, allRows);", "            parseOutput(path, seen, allRows, path);");
		const out = "[ERROR] /w/src/main/java/x/T.java:[8,13] cannot find symbol\n  symbol:   method parseOutput(java.lang.String,java.util.Set<java.lang.String>,java.util.List<java.lang.String>,java.lang.String)\n  location: class x.T\n";
		const [h] = compileFixHints(out, () => src, 6, ["src/main/java/x/T.java"]);
		expect(h!.fix).toContain("`processOutput(String captured, String path, Set<String> seen, List<String> rows)` at line 19 takes the same arguments in another order");
		expect(h!.fix).toContain("`processOutput(path, path, seen, allRows);`");
	});

	it("Maven's summary repeat with a cut message is the same error, in the hints and the digest", () => {
		const full = "[ERROR] /w/src/main/java/x/T.java:[274,20] variable reponame is already defined in method m(java.lang.String,java.util.List<java.lang.String>)";
		const out = `${full}\n[ERROR] Failed to execute goal … Compilation failure:\n[ERROR] /w/src/main/java/x/T.java:[274,20] variable reponame is already defined in method m(java.lang.String,java..\n`;
		expect(compileErrors(out)).toHaveLength(1);
		expect(failureDigest(out).lines).toHaveLength(1);
	});

	it("a collection main fills and never reads is found; a set read through add's result is not", () => {
		const u = unreadCollections(SRC);
		expect(u.map((x) => x.name)).toEqual(["allRows"]);
		expect(u[0]).toMatchObject({ declared: 5, filled: [8], mainEnd: 11 });
		expect(unreadCollections(SRC.replace("        }\n    }\n    private static void read(List", "        }\n        System.out.println(allRows);\n    }\n    private static void read(List"))).toEqual([]);
	});
});

describe("r24 input fixes", () => {
	const FILE = [
		"package x;",
		"public class R {",
		"    public void run() {",
		"        java.util.List<String> p = parseInputPaths(new String[0]);",
		"    }",
		"    public static class Row {",
		"        public final double size;",
		"        public Row(double size) {",
		"            this.size = size;",
		"        }",
		"    }",
		"}",
	];
	const METHOD = "    private static java.util.List<String> parseInputPaths(String[] args) {\n        java.util.List<String> paths = new java.util.ArrayList<>();\n        for (String arg : args) {\n            if (arg.startsWith(\"--top=\")) continue;\n            paths.add(arg);\n        }\n        return paths;\n    }";
	const before = FILE.join("\n");
	const refusal = (nt: string, s: number, e: number, trial?: FixTrial) => lineRangeDamage("src/R.java", before, [...FILE.slice(0, s - 1), ...nt.split("\n"), ...FILE.slice(e)].join("\n"), FILE.slice(s - 1, e).join("\n"), nt, s, e, trial);

	it("a range that swallows `}` lines names the missing braces only and the range that keeps them (T11–T14)", () => {
		const trial: FixTrial = {};
		const msg = refusal(`${METHOD}\n\n}`, 10, 12, trial)!;
		expect(msg).toContain("Lines 10-12 close 3 `{` opened above them; your new_text closes 1 `{` opened above it, so 2 `}` are missing");
		expect(msg).not.toContain("`(`");
		expect(trial.range).toEqual({ s: 12, e: 12 });
		expect(trial.done).toContain("lines 10-11 stayed (they close the `Row` constructor and class `Row`)");
		expect(refusal(`}\n\n${METHOD}\n\n}`, 10, 12, trial)).toContain("1 `}` is missing");
		expect(trial.range).toEqual({ s: 11, e: 12 });
	});

	it("the model's refused method that goes on to close the class still comes back as the fix", () => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const input = { path: "src/R.java", start_line: 10, end_line: 12, new_text: `}\n\n${METHOD}\n\n}` };
		const st = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "c1", name: "replace_lines", input }] }),
			ev({ type: "tool.requested", callId: "c1", name: "replace_lines", input }),
			ev({ type: "tool.finished", callId: "c1", name: "replace_lines", ok: false, output: "tool error: Lines 10-12 …" }),
		].reduce(reduce, initialState());
		const own = ownRefusedDeclaration(st, toolInputsByCallId(st), "parseInputPaths")!;
		expect(own.text.startsWith("private static java.util.List<String> parseInputPaths(String[] args) {")).toBe(true);
		expect(own.text.endsWith("return paths;\n    }")).toBe(true);
	});

	it("a no-op edit inside a partly applied call gets the hint for the line it carries (r23)", () => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const st = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "harness.check", check: "build", files: ["src/R.java"], command: "mvn -q compile", ok: false, output: "x" }),
			ev({ type: "compile.hints", forSeq: 2, hints: [
				{ path: "src/R.java", line: 9, error: "cannot find symbol", source: "int a = b;", fix: "Hint for line 9." },
				{ path: "src/R.java", line: 4, error: "cannot find symbol", source: "List<String> p = parseInputPaths(args);", fix: "This file declares no method `parseInputPaths`." },
			] }),
		].reduce(reduce, initialState());
		const fix = noOpEditFix(st, toolInputsByCallId(st), "src/R.java", undefined, undefined, ["        List<String> p = parseInputPaths(args);"])!;
		expect(fix).toContain("parseInputPaths");
		expect(fix).not.toContain("Hint for line 9");
	});
});

describe("r24: a class the plan creates later is the next step, not an error", () => {
	const MAIN = "src/main/java/x/Main.java";
	const SRC = "package x;\n\npublic class Main {\n    public static void main(String[] args) {\n        ReportGenerator g = new ReportGenerator(args);\n        g.run();\n    }\n}\n";
	const FAIL = `[ERROR] /ws/${MAIN}:[5,9] cannot find symbol\n  symbol:   class ReportGenerator\n  location: class x.Main\n[ERROR] /ws/${MAIN}:[5,33] cannot find symbol\n  symbol:   class ReportGenerator\n  location: class x.Main\n`;
	const HINT = "No dependency of this build and no file of this project declares a class `ReportGenerator`. If it is a JDK class, import it; otherwise line 5 needs a type that exists.";
	const build = (steps: Array<{ id: string; text: string; signal?: { tool: string; path?: string } }>) => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const task = (id: string, s: (typeof steps)[number]) => ({ id, title: id, acceptance: { kind: "none" }, dependsOn: [], status: "pending", evidence: [], steps: [{ ...s, status: "pending", callIds: [] }], runId: "r" });
		const input = { path: MAIN, content: SRC };
		const evs = [
			ev({ type: "user.input", text: "go" }),
			...steps.map((s, i) => ev({ type: "task.created", task: task(`t${i + 1}`, s) })),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input }] }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }),
		];
		const check = ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q compile", ok: false, output: FAIL });
		evs.push(check, ev({ type: "compile.hints", forSeq: check.seq, hints: [{ path: MAIN, line: 5, error: "cannot find symbol", fix: HINT }] }));
		const st = evs.reduce(reduce, initialState());
		return nextMoveLine(st, toolInputsByCallId(st), "r")!;
	};
	it("names the step that creates it, the file and what the caller uses", () => {
		const next = build([
			{ id: "s1", text: "Rewrite Main.java to delegate to new ReportGenerator class", signal: { tool: "write_file", path: MAIN } },
			{ id: "s1", text: "Create ReportGenerator class with the merge logic" },
		]);
		expect(next).toContain("failed only because `ReportGenerator` does not exist yet, and your plan creates it (t2 s1: Create ReportGenerator class");
		expect(next).toContain("Main.java is fine as it is: do not edit it. Create src/main/java/x/ReportGenerator.java now with write_file (package x)");
		expect(next).toContain("5| ReportGenerator g = new ReportGenerator(args);");
		expect(next).toContain("6| g.run();");
	});
	it("without such a step the error stays an error", () => {
		const next = build([{ id: "s1", text: "Rewrite Main.java", signal: { tool: "write_file", path: MAIN } }]);
		expect(next).not.toContain("your plan creates it");
		expect(next).toContain("needs a type that exists");
		// The error javac reports at both uses on line 5 is listed once.
		expect(next).not.toMatch(/failed with 2 errors/);
	});
});
