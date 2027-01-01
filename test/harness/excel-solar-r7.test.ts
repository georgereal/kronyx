/** solar excel-solar-r7: stopped at T20 on a file that never compiled, with 65% of its budget left. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import type { ModelPort, ModelRequest, SessionEvent, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { APPROACH_RULE, approachNote, nextApproach } from "../../src/harness/tools/approach";
import { certainEdit } from "../../src/harness/tools/certainEdit";
import { buildErrors, buildHintsIn, parserOf } from "../../src/languages";
import { headerGone, ownTypeHint, typesIn } from "../../src/languages/java/ownTypes";
import { sayFixes, tryFixes } from "../../src/languages/java/tryFixes";
import { createFileTools } from "../../src/tools/fileTools";
import { noteWantedLines } from "../../src/tools/wantedLines";

function workspace(files: Record<string, string>) {
	const root = mkdtempSync(path.join(tmpdir(), "solar7-"));
	for (const [f, t] of Object.entries(files)) writeFileSync(path.join(root, f), t);
	const tools = new Map(createFileTools({ root, syntax: parserOf }).map((t) => [t.name, t as unknown as { execute(i: unknown, c: unknown): Promise<unknown> }]));
	const call = async (name: string, input: object) => { try { return { ok: true, out: String(await tools.get(name)!.execute(input, {})) }; } catch (e) { return { ok: false, out: (e as Error).message }; } };
	return { root, call, text: (f: string) => readFileSync(path.join(root, f), "utf8") };
}
/** The build is about these lines (1-based). */
const about = (w: ReturnType<typeof workspace>, f: string, lines: Array<[number, boolean]>) =>
	noteWantedLines(w.root, new Map([[f, lines.map(([line, fix]) => ({ line, fix, text: w.text(f).split("\n")[line - 1]! }))]]));

const TWO = ["class T {", "    static class Header {", "        private final int url;", "        void set() { }", "    }", "    static class Row {", "        private final int url;", "        void set() { url = 1; }", "    }", "}"].join("\n");

describe("an old_text that stands in the file several times", () => {
	const edits = (o: string, n: string) => ({ path: "T.java", edits: [{ old_text: o, new_text: n }] });
	it("goes where the failed build points, and the result says so", async () => {
		const w = workspace({ "T.java": TWO });
		about(w, "T.java", [[7, true], [8, false]]);
		const r = await w.call("edit_file", edits("private final int url;", "private int url;"));
		expect(r).toMatchObject({ ok: true });
		expect(r.out).toContain("old_text is in the file 2 times; the harness took the place the failed build is about, line 7. Line 3 reads the same and was left as it is.");
		expect(w.text("T.java").split("\n")[2]).toContain("private final int url;");
		expect(w.text("T.java").split("\n")[6]).toContain("private int url;");
	});
	it("a build that points to both, to neither, or to a line that has changed since, decides nothing", async () => {
		for (const lines of [[[3, true], [7, true]], [], [[4, true]]] as Array<Array<[number, boolean]>>) {
			const w = workspace({ "T.java": TWO });
			about(w, "T.java", lines);
			const r = await w.call("edit_file", edits("private final int url;", "private int url;"));
			expect(r.ok).toBe(false);
			expect(w.text("T.java")).toBe(TWO);
		}
		const w = workspace({ "T.java": TWO });
		noteWantedLines(w.root, new Map([["T.java", [{ line: 7, fix: true, text: "int gone;" }]]]));
		expect((await w.call("edit_file", edits("private final int url;", "private int url;"))).ok).toBe(false);
	});
	it("the place is followed through the edits made before it in the same call", async () => {
		const w = workspace({ "T.java": TWO });
		about(w, "T.java", [[7, true]]);
		const r = await w.call("edit_file", { path: "T.java", edits: [{ old_text: "class T {", new_text: "class T {\n    int a;\n    int b;\n    int c;\n    int d;" }, { old_text: "private final int url;", new_text: "private int url;" }] });
		expect(r.ok).toBe(true);
		expect(w.text("T.java").split("\n")[6]).toContain("private final int url;");
		expect(w.text("T.java").split("\n")[10]).toContain("private int url;");
	});
	it("in Python and TypeScript the same", async () => {
		const w = workspace({ "a.py": "def a():\n    total = 0\n    return total\n\ndef b():\n    total = 0\n    return total\n", "a.ts": "function a() {\n  let n = 0;\n  return n;\n}\nfunction b() {\n  let n = 0;\n  return n;\n}\n" });
		about(w, "a.py", [[6, false]]);
		expect((await w.call("edit_file", { path: "a.py", edits: [{ old_text: "    total = 0", new_text: "    total = 1" }] })).out).toContain("line 6");
		about(w, "a.ts", [[2, false]]);
		expect((await w.call("edit_file", { path: "a.ts", edits: [{ old_text: "  let n = 0;", new_text: "  let n = 1;" }] })).out).toContain("line 2");
		expect(w.text("a.py").split("\n")[5]).toBe("    total = 1");
		expect(w.text("a.ts").split("\n")[1]).toBe("  let n = 1;");
	});
});

describe("what an edit leaves twice", () => {
	it("word for word: one is kept, in each language", async () => {
		const py = "def a():\n    return 1\n\n\ndef b():\n    return 2\n";
		const js = "function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n";
		const java = "class T {\n    int a() {\n        return 1;\n    }\n    int b() {\n        return 2;\n    }\n}\n";
		const w = workspace({ "a.py": py, "a.js": js, "T.java": java });
		for (const [f, o, n, once] of [["a.py", "    return 2\n", "    return 2\n\n\ndef a():\n    return 1\n", "def a()"], ["a.js", "  return 2;\n}\n", "  return 2;\n}\nfunction a() {\n  return 1;\n}\n", "function a()"], ["T.java", "        return 2;\n    }\n", "        return 2;\n    }\n    int a() {\n        return 1;\n    }\n", "int a()"]] as const) {
			const r = await w.call("edit_file", { path: f, edits: [{ old_text: o, new_text: n }] });
			expect(r.out).toContain("`a` in the file twice, word for word");
			expect(w.text(f).split(once)).toHaveLength(2);
		}
	});
	it("two that differ stay, and the result names both, also where no compiler would (Python)", async () => {
		const w = workspace({ "a.py": "def a():\n    return 1\n\n\ndef b():\n    return 2\n" });
		const r = await w.call("edit_file", { path: "a.py", edits: [{ old_text: "    return 2\n", new_text: "    return 2\n\n\ndef a():\n    return 3\n" }] });
		expect(r.ok).toBe(true);
		expect(r.out).toContain("`a` is declared twice here: on lines 1-2 and on lines 9-10.");
		expect(r.out).toContain("The one on lines 1-2 was there before your last edit");
		expect(w.text("a.py")).toContain("return 3");
	});
	it("the outermost `}` an edit took along is put back", async () => {
		const w = workspace({ "T.java": "class T {\n    int a() {\n        return 1;\n    }\n}\n" });
		const r = await w.call("replace_lines", { path: "T.java", start_line: 2, end_line: 5, new_text: "    int a() {\n        return 2;\n    }" });
		expect(r.ok).toBe(true);
		expect(w.text("T.java").trimEnd()).toBe("class T {\n    int a() {\n        return 2;\n    }\n}");
	});
});

describe("Java fixes that leave what the program does alone", () => {
	it("`final` off a private field is the harness's to make; off a static or public one it is not", async () => {
		const w = workspace({ "T.java": "public class T {\n    private final int url;\n    T() { url = 0; }\n    void set() { url = 1; }\n}\n", "U.java": "public class U {\n    public static final int LIMIT = 1;\n    void set() { LIMIT = 2; }\n}\n" });
		const fix = (await tryFixes(w.root, ["T.java"], "")).filter((f) => f.line === 4);
		expect(certainEdit(sayFixes(fix) ?? "")).toEqual({ start: 2, end: 2, text: "private int url;" });
		expect(certainEdit(sayFixes((await tryFixes(w.root, ["U.java"], "")).filter((f) => f.line === 3)) ?? "")).toBeUndefined();
	});
	it("a class whose first line is gone: that line goes back above the body, which is not written again", () => {
		const body = ["        private int current;", "        private final List<String> parsed = new ArrayList<>();", "        void start(int row) {", "            current = row;", "            System.out.println(\"row \" + current);", "        }", "        void end(int row) {", "            System.out.println(\"end of \" + row + current);", "        }"];
		const source = ["    static class Scanner extends Base {", ...body, "    }"].join("\n");
		const text = ["class T {", "    void a() { new Scanner(); }", ...body, "    }", "}"].join("\n");
		const [e] = buildErrors("[ERROR] /src/T.java:[2,20] cannot find symbol\n  symbol:   class Scanner\n  location: class T");
		const hint = ownTypeHint(e!, text, [e!], { types: [{ name: "Scanner", path: "src/T.java", source, nested: true }], refused: [] }, () => false);
		expect(hint).toContain("static class Scanner extends Base {");
		expect(hint).toMatch(/line 3\b/);
		expect(hint).not.toContain("System.out.println(\"end of");
	});
});

describe("the file's own class lost its first line (T15)", () => {
	const inner = ["    private static class Scanner {", "        int current;", "    }", "", "    public void read() {", "        open(path);", "    }", "}"];
	const text = ["package x;", "import java.util.List;", "", ...inner].join("\n");
	const past = (source: string[]) => ({ types: typesIn(source.join("\n")).filter((t) => t.name === "Reader").map((t) => ({ ...t, path: "src/Reader.java" })), refused: [] });
	it("the lines that went are named, and where they go; the last `}` is not to be deleted", async () => {
		const p = past(["public class Reader {", "    private final String path;", "", "    public Reader(String path) {", "        this.path = path;", "    }", "", ...inner]);
		const r = headerGone("src/Reader.java", text, p);
		expect(r?.line).toBe(4);
		expect(r?.fix).toContain("put back above line 4:\npublic class Reader {\n    private final String path;\n\n    public Reader(String path) {\n        this.path = path;\n    }");
		expect(certainEdit(r!.fix)).toBeUndefined();
		const hints = await buildHintsIn("/nowhere", "[ERROR] /src/Reader.java:[11,1] class, interface, enum, or record expected\n[ERROR] /src/Reader.java:[8,17] implicitly declared classes are a preview feature and are disabled by default.", () => text, 6, [], [], p);
		expect(hints.map((h) => h.fix)).toEqual([r!.fix]);
	});
	it("a class renamed or moved away on purpose is no such case", () => {
		const p = past(["public class Reader {", ...inner]);
		expect(headerGone("src/Reader.java", ["package x;", "class Other {", ...inner].join("\n"), p)).toBeUndefined();
		expect(headerGone("src/Other.java", text, p)).toBeUndefined();
	});
});

describe("another way instead of a pause", () => {
	it("whole and simpler in turn, then the user; not whole for a file that has just come whole", () => {
		const all = (sent: boolean) => { const g: Array<"whole" | "simpler"> = []; for (let h = nextApproach(g, sent); h; h = nextApproach(g, sent)) g.push(h); return g; };
		expect(all(false)).toEqual(["whole", "simpler", "whole"]);
		expect(all(true)).toEqual(["simpler", "whole", "simpler"]);
	});
	const F = "src/T.java";
	const next = (after: Array<Record<string, unknown>>) => {
		let seq = 0;
		const st = project([
			{ type: "run.status", status: "running" }, { type: "user.input", text: "Sort the rows." },
			{ type: "model.response", text: "", toolCalls: [{ callId: "a", name: "write_file", input: { path: F, content: "class T {\n  int a = b;\n}" } }] },
			{ type: "tool.finished", callId: "a", name: "write_file", ok: true, output: `Created ${F}` },
			{ type: "harness.check", check: "build", files: [F], command: "mvn -q test-compile", ok: false, output: `[ERROR] /${F}:[2,11] cannot find symbol\n  symbol:   variable b\n  location: class T` },
			...after,
		].map((e) => ({ seq: ++seq, at: seq, runId: "r", ...e })) as unknown as SessionEvent[]);
		return nextMoveLine(st, toolInputsByCallId(st), "r") ?? "";
	};
	const note = (how: "whole" | "simpler") => ({ type: "steer.note", rule: APPROACH_RULE, text: approachNote(F, how) });
	it("leads Next until the file is written again, with what the build said", () => {
		expect(next([])).not.toContain("the edits so far have not made");
		const whole = next([note("whole")]);
		expect(whole).toMatch(/^Next: the edits so far have not made T\.java compile\. Send the whole file once with write_file/);
		expect(whole).toContain("T.java line 2: cannot find symbol (variable b)");
		expect(next([note("whole"), note("simpler")])).toContain("in a simpler form");
		// The model is never told what is spent, or that the run may stop.
		expect(whole).not.toMatch(/pause|turns?\b|tokens|budget/i);
		const again = [{ type: "model.response", text: "", toolCalls: [{ callId: "b", name: "write_file", input: { path: F, content: "class T {\n}" } }] }, { type: "tool.finished", callId: "b", name: "write_file", ok: true, output: `Overwrote ${F}` }];
		expect(next([note("whole"), ...again])).not.toContain("the edits so far have not made");
	});
});

describe("in the loop", () => {
	const FILE = "src/main/java/x/T.java";
	it("the run writes on with a new way each time, and is paused only after the last", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "solar7-loop-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		const requests: ModelRequest[] = [];
		const model = { async complete(q: ModelRequest) { requests.push(q); return { text: "", toolCalls: [{ callId: `w${requests.length}`, name: "write_file", input: { path: FILE, content: `class T {\n  int v = gone; // ${requests.length}\n}\n` } }], usage: { inputTokens: 1, outputTokens: 1 } }; } } as unknown as ModelPort;
		const tools: ToolPort = { specs: () => [{ name: "write_file", description: "", inputSchema: {} }], async execute(_n, raw) { const i = raw as { path: string; content: string }; writeFileSync(path.join(root, i.path), i.content); return { ok: true, output: `Overwrote ${i.path}` }; } };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true, limits: { maxTurns: 60 }, verifier: { check: async () => ({ ok: true, detail: "" }) }, postEditCheck: async () => ({ ok: false, command: "mvn -q test-compile", output: `[ERROR] /${FILE}:[2,11] cannot find symbol\n  symbol:   variable gone\n  location: class T` }) } as never).run("fix the build");
		const events = await log.read();
		const ways = events.flatMap((e) => (e.type === "steer.note" && e.rule === APPROACH_RULE ? [e.text] : []));
		expect(ways).toEqual([approachNote(FILE, "simpler"), approachNote(FILE, "whole"), approachNote(FILE, "simpler")]);
		expect(events.some((e) => e.type === "run.status" && e.status === "paused")).toBe(true);
		const last = requests.map((q) => q.messages.map((m) => (m as { text?: string }).text ?? "").join("\n"));
		expect(last.filter((t) => t.includes("Next: the edits so far have not made T.java compile"))).toHaveLength(3);
	});
});
