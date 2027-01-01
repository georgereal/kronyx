import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backslashDifference, createFileTools } from "../../src/tools/fileTools";

const ctx = { agentId: "test", iteration: 1 } as AgentToolContext;

let root: string;
let tools: Map<string, AgentTool<any, string>>;
const run = (name: string, input: unknown) => Promise.resolve(tools.get(name)!.execute(input, ctx));
const fail = async (name: string, input: unknown): Promise<string> => {
	try {
		await run(name, input);
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	throw new Error(`${name} was expected to fail`);
};
const disk = (rel: string) => readFileSync(path.join(root, rel), "utf8");
const FIVE = "one\ntwo\nthree\nfour\nfive\n";

beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "kronyx-replace-"));
	tools = new Map(createFileTools({ root }).map((t) => [t.name, t]));
	writeFileSync(path.join(root, "f.txt"), FIVE);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("replace_lines", () => {
	it("replaces lines the model was shown and echoes the result", async () => {
		await run("read_file", { path: "f.txt" });
		const out = await run("replace_lines", { path: "f.txt", start_line: 2, end_line: 3, new_text: "TWO\nTHREE\nextra" });
		expect(disk("f.txt")).toBe("one\nTWO\nTHREE\nextra\nfour\nfive\n");
		expect(out).toContain("Replaced lines 2-3 of f.txt with 3 line(s).");
		expect(out).toContain("Current content of f.txt (lines 1-6 of 6)");
	});

	it("deletes lines when new_text is empty", async () => {
		await run("read_file", { path: "f.txt" });
		await run("replace_lines", { path: "f.txt", start_line: 2, end_line: 4, new_text: "" });
		expect(disk("f.txt")).toBe("one\nfive\n");
	});

	it("takes the numbers as they are in a file the model was never shown", async () => {
		await run("replace_lines", { path: "f.txt", start_line: 2, end_line: 2, new_text: "X" });
		expect(disk("f.txt")).toBe("one\nX\nthree\nfour\nfive\n");
	});

	it("a range past the end of the file ends with the file", async () => {
		expect(await run("replace_lines", { path: "f.txt", start_line: 4, end_line: 9, new_text: "X" })).toContain("The file has 5 lines, so everything from line 4 to its end was replaced");
		expect(disk("f.txt")).toBe("one\ntwo\nthree\nX\n");
	});

	it("finds the lines when the file changed on disk since the model's view", async () => {
		await run("read_file", { path: "f.txt" });
		writeFileSync(path.join(root, "f.txt"), "zero\none\ntwo\nthree\nfour\nfive\n");
		expect(await run("replace_lines", { path: "f.txt", start_line: 2, end_line: 2, new_text: "X" })).toContain("the ones you numbered 2-2 are now 3-3");
		expect(disk("f.txt")).toBe("zero\none\nX\nthree\nfour\nfive\n");
	});

	it("writes nothing when the lines themselves changed since: there is no place left that is meant", async () => {
		await run("read_file", { path: "f.txt" });
		writeFileSync(path.join(root, "f.txt"), "one\nother\nthree\nfour\nfive\n");
		const refused = await fail("replace_lines", { path: "f.txt", start_line: 2, end_line: 2, new_text: "X" });
		expect(refused).toContain("themselves changed since you were last shown them");
		expect(refused).toContain("2| other");
	});

	it("after an edit, a line above the change keeps its number, and one below it is found where it is now", async () => {
		const big = Array.from({ length: 600 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
		writeFileSync(path.join(root, "big.txt"), big);
		await run("read_file", { path: "big.txt", start_line: 1, end_line: 600 });
		// Inserting two lines at 300 shifts everything after it; the echo shows only the region around it.
		await run("replace_lines", { path: "big.txt", start_line: 300, end_line: 300, new_text: "a\nb\nc" });
		await run("replace_lines", { path: "big.txt", start_line: 10, end_line: 10, new_text: "TEN" });
		expect(disk("big.txt").split("\n")[9]).toBe("TEN");
		expect(await run("replace_lines", { path: "big.txt", start_line: 500, end_line: 500, new_text: "X" })).toContain("are now 502-502");
		expect(disk("big.txt").split("\n").slice(500, 503)).toEqual(["line 499", "X", "line 501"]);
		// The model that moved the number itself means the line it names.
		await run("replace_lines", { path: "big.txt", start_line: 552, end_line: 552, new_text: "the line 550" });
		expect(disk("big.txt").split("\n")[551]).toBe("the line 550");
	});

	it("knows every line of a file the model wrote itself", async () => {
		await run("write_file", { path: "new.txt", content: "a\nb\nc\n" });
		await run("replace_lines", { path: "new.txt", start_line: 3, end_line: 3, new_text: "C" });
		expect(disk("new.txt")).toBe("a\nb\nC\n");
	});

	it("strips read prefixes only when every line carries one", async () => {
		await run("read_file", { path: "f.txt" });
		await run("replace_lines", { path: "f.txt", start_line: 1, end_line: 2, new_text: "1| ONE\n2| TWO" });
		expect(disk("f.txt")).toBe("ONE\nTWO\nthree\nfour\nfive\n");
		await run("replace_lines", { path: "f.txt", start_line: 3, end_line: 3, new_text: "kept\n4| literal" });
		expect(disk("f.txt")).toBe("ONE\nTWO\nkept\n4| literal\nfour\nfive\n");
	});

	it("rejects ranges past the end or reversed", async () => {
		await run("read_file", { path: "f.txt" });
		expect(await fail("replace_lines", { path: "f.txt", start_line: 6, end_line: 9, new_text: "X" })).toMatch(/has 5 lines; start_line 6 is past the end/);
		expect(await fail("replace_lines", { path: "f.txt", start_line: 3, end_line: 2, new_text: "X" })).toMatch(/1 <= start_line <= end_line/);
	});
});

describe("edit_file escaping message", () => {
	it("names a backslash-only difference in plain words, quoting the file line raw", async () => {
		writeFileSync(path.join(root, "R.java"), 'class R {\n  String s = x.replaceAll("[A-Za-z\\\\s]", "");\n  int n = 1;\n}\n');
		// The recorded shape: several lines, one backslash where the file has two, indentation dropped. The
		// escaped-backslashes strategy is an exact substring search, so the dropped indent on line 2 defeats it.
		const msg = await fail("edit_file", { path: "R.java", edits: [{ old_text: 'String s = x.replaceAll("[A-Za-z\\s]", "");\nint n = 1;', new_text: "String s = x;" }] });
		expect(msg).toMatch(/differ only in backslashes: before `s` the file has 2 backslashes and your old_text has 1/);
		expect(msg).toContain('String s = x.replaceAll("[A-Za-z\\\\s]", "");');
		expect(msg).toMatch(/use replace_lines with line 2/);
	});

	it("also names a later line that differs in content", async () => {
		writeFileSync(path.join(root, "R.java"), 'class R {\n  String s = x.replaceAll("[A-Za-z\\\\s]", "");\n  int n = 1;\n}\n');
		const msg = await fail("edit_file", { path: "R.java", edits: [{ old_text: 'String s = x.replaceAll("[A-Za-z\\s]", "");\nint n = 2;', new_text: "x" }] });
		expect(msg).toMatch(/differ only in backslashes/);
		expect(msg).toMatch(/old_text line 2 also differs from line 3 of the file/);
	});

	it("backslashDifference ignores lines that differ in anything else", () => {
		expect(backslashDifference("a\\s", "a\\\\s")).toEqual({ old: 1, file: 2, next: "s" });
		expect(backslashDifference("a\\s;", "a\\\\s")).toBeUndefined();
		expect(backslashDifference("same", "same")).toBeUndefined();
	});
});
