/** Edits the recorded runs sent that left a file broken or with a block twice (replay-score, 66 of 2189 edits). */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { initialState, reduce } from "../../src/harness/core/projections";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { createFileTools } from "../../src/tools/fileTools";
import { parserOf } from "../../src/languages";
import { javaSyntax } from "../../src/languages/java/javaSyntax";
import { copiedBlock, settleEdit } from "../../src/tools/settleEdit";

const SRC = `class T {
    void run(java.util.List<String> args) {
        for (String arg : args) {
            if (arg.startsWith("--")) {
                System.err.println("Unknown option: " + arg);
                continue;
            }
            System.out.println("file " + arg);
        }
    }
}
`;
function workspace(src = SRC) {
	const root = mkdtempSync(path.join(tmpdir(), "settle-"));
	writeFileSync(path.join(root, "T.java"), src);
	const tools = new Map(createFileTools({ root, syntax: parserOf }).map((t) => [t.name, t as unknown as { execute(i: unknown, c: unknown): Promise<unknown> }]));
	const call = async (name: string, input: object) => {
		try { return { ok: true, out: String(await tools.get(name)!.execute({ path: "T.java", ...input }, {})) }; } catch (e) { return { ok: false, out: (e as Error).message }; }
	};
	return { root, call, text: () => readFileSync(path.join(root, "T.java"), "utf8") };
}
const edit = (old_text: string, new_text: string) => ({ edits: [{ old_text, new_text }] });

describe("the parser", () => {
	it("counts errors per text and names the first", async () => {
		const [good, bad] = (await javaSyntax([SRC, SRC.replace("continue;", "continue")]))!;
		expect(good).toEqual({ count: 0 });
		expect(bad).toMatchObject({ count: 1, line: 6, error: "';' expected" });
	});
});

describe("a copy of the neighbouring lines is dropped", () => {
	it("several lines written again just above themselves", async () => {
		const w = workspace();
		const block = SRC.split("\n").slice(3, 7).join("\n");
		const r = await w.call("edit_file", edit("        for (String arg : args) {\n", `        for (String arg : args) {\n            String name = arg.trim();\n${block}\n`));
		expect(r.out).toContain("the harness kept one copy");
		expect(w.text().split("Unknown option").length).toBe(2);
		expect(w.text()).toContain("String name = arg.trim();");
	});
	it("every copy one edit script leaves (adv-nemotron-v10-plan-r32 left two)", async () => {
		const w = workspace();
		const twice = (l: string) => ({ old_text: l, new_text: `${l}\n            ${l}` });
		const r = await w.call("edit_file", { edits: [twice('System.out.println("file " + arg);'), twice('System.err.println("Unknown option: " + arg);'), { old_text: "class T {", new_text: "final class T {" }] });
		expect(r.out.split("the harness kept one copy").length).toBe(3);
		expect(w.text()).toBe(SRC.replace("class T", "final class T"));
	});
	it("two equal statements that are both the model's own words stay", () => {
		expect(copiedBlock(["class T {", "}"], ["class T {", "    int first = next();", "    builder.append(x);", "    builder.append(x);", "    int last = next();", "}"])).toBeUndefined();
	});
	it("an edit that only repeats what is there writes nothing, and says so", async () => {
		const w = workspace();
		const r = await w.call("insert_lines", { line: 9, content: '            System.out.println("file " + arg);' });
		expect(r).toMatchObject({ ok: false });
		expect(r.out).toContain("already in T.java");
		expect(w.text()).toBe(SRC);
	});
});

describe("a regex escape Java does not have is corrected", () => {
	it("in a regex call", async () => {
		const w = workspace();
		const r = await w.call("edit_file", edit('System.out.println("file " + arg);', 'System.out.println(arg.replaceAll("\\[x\\]", ""));'));
		expect(r).toMatchObject({ ok: true });
		expect(w.text()).toContain('replaceAll("\\\\[x\\\\]", "")');
		expect(r.out).toContain("the harness wrote it as");
	});
	it("elsewhere the edit is written and the line named: two readings are possible", async () => {
		const w = workspace();
		const r = await w.call("edit_file", edit('"file " + arg', '"\\[file\\] " + arg'));
		expect(r.out).toContain("illegal escape character");
		expect(r.out).toContain("undo_edit");
		expect(w.text()).toContain('"\\[file\\] " + arg');
	});
});

describe("an edit that stops the file from parsing is written, and the model corrects it or takes it back", () => {
	const BAD = edit("continue;", "continue 5 now;");
	it("names the line and the two ways on", async () => {
		const w = workspace();
		const r = await w.call("edit_file", BAD);
		expect(r.ok).toBe(true);
		expect(r.out).toMatch(/The edit is written, and T\.java no longer parses \(it did before it\)\. Line 6 is `continue 5 now;`: .*Correct it with another edit, or take this edit back with undo_edit \(path "T\.java"\)/);
		expect(w.text()).toContain("continue 5 now;");
		expect((await w.call("undo_edit", {})).ok).toBe(true);
		expect(w.text()).toBe(SRC);
	});
	it("a file that is already broken takes any edit", async () => {
		const w = workspace(SRC.replace("continue;", "continue 5 now;"));
		expect((await w.call("edit_file", edit('"file " + arg', '"file " arg +'))).ok).toBe(true);
	});
	it("without a JDK, and for other languages, the edit is written as sent", async () => {
		const after = SRC.replace("continue;", "continue");
		expect(await settleEdit("T.java", SRC, after, async () => undefined)).toEqual({ text: after, notes: [] });
		expect(await settleEdit("t.py", "a = 1", "a = = 1", javaSyntax)).toEqual({ text: "a = = 1", notes: [] });
	});
	it("Next names the line and offers both, until the file changes", async () => {
		const w = workspace();
		const output = (await w.call("edit_file", BAD)).out;
		const call = (seq: number, callId: string, name: string, input: object, out: string) => [{ type: "model.response", runId: "r", at: 1, seq, turn: seq, text: "", toolCalls: [{ callId, name, input }] }, { type: "tool.finished", runId: "r", at: 1, seq: seq + 1, callId, name, ok: true, output: out }];
		const next = (...events: object[]) => { const st = ([{ type: "run.facts", runId: "r", at: 1, seq: 1, text: "Project facts\nT.java", files: [] }, ...events] as SessionEvent[]).reduce(reduce, initialState()); return nextMoveLine(st, toolInputsByCallId(st)) ?? ""; };
		const broken = call(2, "e", "edit_file", { path: "T.java", ...BAD }, output);
		expect(next(...broken)).toMatch(/^Next: your last edit of T\.java is written, and T\.java no longer parses.*`continue 5 now;`.*Correct that with another edit\.\nOr take your last edit of T\.java back with undo_edit \(path "T\.java"\)/);
		expect(next(...broken, ...call(4, "u", "undo_edit", { path: "T.java" }, "Undone"))).not.toContain("undo_edit");
	});

});
