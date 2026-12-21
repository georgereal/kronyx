import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { builtinRules } from "../../src/harness/defaults/steering";
import { minimalPair, scriptTargets, SCRIPT_LARGE_CHARS } from "../../src/harness/defaults/scriptEditNotes";

// Script edits: the content checks run after the script, on the diff. Notes only, never refusals.

const ledger = { order: [], tasks: {}, verified: [] };
type Rule = { id: string; decide: (c: unknown) => { kind: string; text?: string } };
const rules = (root: string) => builtinRules({ writable: true, workspaceRoot: root }).map((r) => r.rule as unknown as Rule);
const find = (rs: Rule[], id: string) => rs.find((r) => r.id === id)!;

function setup(initial: string) {
	const root = mkdtempSync(path.join(tmpdir(), "scriptedit-"));
	mkdirSync(path.join(root, "src/main/java/app"), { recursive: true });
	const rel = "src/main/java/app/Main.java";
	writeFileSync(path.join(root, rel), initial);
	return { root, rel };
}

describe("script edit content notes", () => {
	it("minimalPair keeps only the changed middle", () => {
		expect(minimalPair("a b c", "a X c")).toEqual({ old_text: "b", new_text: "X" });
		expect(minimalPair("same", "same")).toBeUndefined();
	});

	it("scriptTargets: primary, listed files and files the command writes, without duplicates", () => {
		expect(scriptTargets({ path: "./a.java", files: ["b.java", "a.java"], script: "perl -pi -e 's/x/y/' c.java" })).toEqual(["a.java", "b.java", "c.java"]);
	});

	it("a script that adds a large block gets a split-it-next-time note after it lands", () => {
		const { root, rel } = setup("class Main {}\n");
		const rs = rules(root);
		const call = { callId: "s1", name: "edit_file", input: { path: rel, script: `perl -pi -e 's/class Main \\{\\}/class Main { \\/\\/ x/' ${rel}` } };
		find(rs, "edit.script-snapshot").decide({ call, ledger, turn: 1 } as never);
		writeFileSync(path.join(root, rel), "class Main {\n" + "  int x = 1;\n".repeat(Math.ceil(SCRIPT_LARGE_CHARS / 12) + 10) + "}\n");
		const out = find(rs, "edit.script-content").decide({ call, ok: true, ledger, turn: 1 } as never);
		expect(out.kind).toBe("note");
		expect(out.text).toMatch(/changed \d+ characters in src\/main\/java\/app\/Main\.java in one step/);
	});

	it("a script change that uses an undeclared symbol gets a confirm-it note", () => {
		const { root, rel } = setup("class Main {\n  void run() {}\n}\n");
		const rs = rules(root);
		const call = { callId: "s2", name: "edit_file", input: { path: rel, script: `python3 -c "open('${rel}','w').write(open('${rel}').read().replace('run() {}', 'run() { new Widget(); }'))"` } };
		find(rs, "edit.script-snapshot").decide({ call, ledger, turn: 1 } as never);
		writeFileSync(path.join(root, rel), "class Main {\n  void run() { new Widget(); }\n}\n");
		const out = find(rs, "edit.script-content").decide({ call, ok: true, ledger, turn: 1 } as never);
		expect(out.kind).toBe("note");
		expect(out.text).toMatch(/uses Widget, which the file does not declare/);
	});

	it("a failed script gets no note, and a normal edit_file call is untouched", () => {
		const { root, rel } = setup("x\n");
		const rs = rules(root);
		const failed = { callId: "s3", name: "edit_file", input: { path: rel, script: "false" } };
		find(rs, "edit.script-snapshot").decide({ call: failed, ledger, turn: 1 } as never);
		expect(find(rs, "edit.script-content").decide({ call: failed, ok: false, ledger, turn: 1 } as never).kind).toBe("allow");
		const normal = { callId: "e1", name: "edit_file", input: { path: rel, edits: [{ old_text: "x", new_text: "y" }] } };
		find(rs, "edit.script-snapshot").decide({ call: normal, ledger, turn: 1 } as never);
		expect(find(rs, "edit.script-content").decide({ call: normal, ok: true, ledger, turn: 1 } as never).kind).toBe("allow");
		expect(readFileSync(path.join(root, rel), "utf8")).toBe("x\n");
	});
});
