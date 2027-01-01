/**
 * Tool conformance: edit_file on the inputs that broke real runs. No model is involved — each case is
 * a fixed file and a fixed call, and the expected result is what a correct tool must do.
 * Cases come from nemotron runs r26–r30 (see the comment on each).
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@cline/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createFileTools, pythonHeredoc } from "../../src/tools/fileTools";

const ctx = { agentId: "conformance", iteration: 1 } as AgentToolContext;
let root: string;
let edit: AgentTool<any, string>;

const JAVA = [
	"package com.threadestimator;",
	"",
	"public class ExcelReader {",
	"    /** Parse a file size cell: support bytes (numeric), KB/MB/GB suffixed strings, or plain numbers. */",
	"    private double parseFileSize(String text) {",
	"        String clean = text.replaceAll(\"[A-Za-z\\\\s]\", \"\");",
	"        switch (text.replaceAll(\"[\\\\s]\", \"\")) {",
	"            case \"KB\": return 1024;",
	"            default: return 1;",
	"        }",
	"    }",
	"}",
	"",
].join("\n");

beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "conform-"));
	mkdirSync(path.join(root, "src"), { recursive: true });
	writeFileSync(path.join(root, "src/ExcelReader.java"), JAVA);
	edit = createFileTools({ root }).find((t) => t.name === "edit_file")!;
});

const run = (input: unknown) => Promise.resolve(edit.execute(input, ctx));
const read = () => readFileSync(path.join(root, "src/ExcelReader.java"), "utf8");

describe("edit_file conformance", () => {
	// r30 T30 and r28 T6: the model copied a Java regex with one backslash where the file has the escaped
	// form, then the edit was rejected and the model rewrote the file. The copy error is the model's;
	// the right tool result is to match the one location the text uniquely names.
	it("matches old_text whose only difference is Java escaping of backslashes", async () => {
		const out = await run({
			path: "src/ExcelReader.java",
			edits: [{ old_text: 'String clean = text.replaceAll("[A-Za-z\\s]", "");', new_text: 'String clean = text.replaceAll("[A-Za-z\\\\s]", " ");' }],
		});
		expect(out).toMatch(/applied 1 of 1/);
		expect(read()).toContain('String clean = text.replaceAll("[A-Za-z\\\\s]", " ");');
	});

	// r28/r30: the first line of old_text came without its indentation; the file has it. Must match.
	it("matches old_text whose first line lacks its indentation", async () => {
		const out = await run({
			path: "src/ExcelReader.java",
			edits: [{ old_text: "private double parseFileSize(String text) {\n        String clean", new_text: "private double parseFileSize(String text) {\n        // parse\n        String clean" }],
		});
		expect(out).toMatch(/applied 1 of 1/);
	});

	// r30 T30: the model passed Python source as the script. bash ran `old_text = """…` and failed with
	// "old_text: command not found". The harness knows the interpreter, so the source runs under python3
	// and the edit lands, instead of a refusal that stops a relevant edit.
	it("runs Python source passed as a script under python3 and applies it", async () => {
		const out = await run({
			path: "src/ExcelReader.java",
			script: [
				"import pathlib",
				'p = pathlib.Path("src/ExcelReader.java")',
				'p.write_text(p.read_text().replace("default: return 1;", "default: return 2;"))',
			].join("\n"),
		});
		expect(out).toMatch(/changed src\/ExcelReader\.java/);
		expect(read()).toContain("default: return 2;");
	});

	it("pythonHeredoc picks a delimiter the script does not contain", () => {
		const wrapped = pythonHeredoc("print('x')\nKRONYX_PY\nprint('y')");
		expect(wrapped.startsWith("python3 -I - <<'KRONYX_PY_X'\n")).toBe(true);
		expect(wrapped.endsWith("\nKRONYX_PY_X")).toBe(true);
	});

	// A non-matching edit must say what the file holds at that spot, so the next try is one edit.
	// When nothing in the batch applies the call errors, carrying the current text, and the file is untouched.
	// r37: the copy was right except one escape on line 2; the error must name that line so the model
	// does not have to compare two blocks by eye.
	it("a non-matching edit names the first line where old_text departs from the file", async () => {
		const message = await run({ path: "src/ExcelReader.java", edits: [{ old_text: "public class ExcelReader {\n  private static final String X = \"[^\\\\\\\"]\";", new_text: "x" }] }).then(() => "no error", (e: unknown) => (e instanceof Error ? e.message : String(e)));
		expect(message).toMatch(/old_text line 1 matches line \d+ of the file, then old_text line 2 differs from line \d+ of the file/);
		expect(message).toMatch(/\(column \d+\): your old_text has /);
		expect(read()).toBe(JAVA);
	});

	it("a non-matching edit errors with the current text and leaves the file untouched", async () => {
		await expect(run({ path: "src/ExcelReader.java", edits: [{ old_text: "no such line here", new_text: "x" }] })).rejects.toThrow(/NOT applied[\s\S]*public class ExcelReader/);
		expect(read()).toBe(JAVA);
	});

	// A successful edit reports the file it changed and the lines it changed, so the model needs no re-read.
	it("a successful edit reports what changed", async () => {
		const out = await run({ path: "src/ExcelReader.java", edits: [{ old_text: "default: return 1;", new_text: "default: return 2;" }] });
		expect(out).toMatch(/applied 1 of 1/);
		expect(read()).toContain("default: return 2;");
	});
});

describe("edit_file reports a broken literal it just wrote", () => {
	// r31 T12: the successful edit wrote a Java string with no closing quote; the echo did not say so.
	// Refused since the r18 review: a cut-off new_text that leaves a balanced file with an open string is not written
	// (nemotron adv-v10-plan-r18 T5 deleted half a line that way); the refusal names the edit and the fix.
	it("writes an edit that leaves a string literal open, naming the edit", async () => {
		const out = await Promise.resolve(run({
			path: "src/ExcelReader.java",
			edits: [{ old_text: 'String clean = text.replaceAll("[A-Za-z\\\\s]", "");', new_text: 'String clean = text.replaceAll("[A-Za-z\\\\s]", "");\n        String csv = "githuburl,reponame,filesize\\n' }],
		})).then(String, (e: Error) => e.message);
		expect(out).toMatch(/string literal left open/);
		expect(out).toMatch(/Edit 1's new_text ends/);
		expect(out).toMatch(/The edit is written, and .*undo_edit/);
	});
});
