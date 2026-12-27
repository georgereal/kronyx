/**
 * nemotron adv-pkg-r40 audit, edit side: new_text that repeats the line just outside its range is refused with that
 * line named (the bracket check let it through), and a range the new_text would leave unchanged is never suggested.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileTools } from "../../src/tools/fileTools";
import { rangeFor } from "../../src/tools/matching";

const ctx = { agentId: "test", iteration: 1 } as AgentToolContext;
let root: string;
let tools: Map<string, AgentTool<any, string>>;
const run = (name: string, input: unknown) => Promise.resolve(tools.get(name)!.execute(input, ctx));
const disk = (rel: string) => readFileSync(path.join(root, rel), "utf8");
// Shaped like the r40 method: the loop header sits just above the range the model edited.
const BODY = [
	"    List<RowData> rows = new ArrayList<>();",
	"    for (String file : files) {",
	"      rows.addAll(readFile(file));",
	"    }",
	"    return rows;",
	"",
].join("\n");

beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "kronyx-r40-"));
	tools = new Map(createFileTools({ root }).map((t) => [t.name, t]));
	writeFileSync(path.join(root, "T.java"), BODY);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("r40: replace_lines never writes the line just outside its range a second time", () => {
	it("a new_text starting with the line just above the range", async () => {
		await run("read_file", { path: "T.java" });
		await run("replace_lines", { path: "T.java", start_line: 3, end_line: 3, new_text: "    for (String file : files) {\n      check(file);\n      rows.addAll(readFile(file));" });
		expect(disk("T.java")).toBe(BODY.replace("      rows.addAll", "      check(file);\n      rows.addAll"));
	});

	it("a new_text ending with the line just below the range", async () => {
		await run("read_file", { path: "T.java" });
		const said = await run("replace_lines", { path: "T.java", start_line: 3, end_line: 4, new_text: "      rows.addAll(readFile(file)); // skip\n    }\n    return rows;" });
		expect(said).toMatch(/The harness corrected the range: the last line of your new_text is line 5 already/);
		expect(disk("T.java")).toBe(BODY.replace("(file));", "(file)); // skip"));
	});

	it("a short line like a closing brace is not treated as a copy", async () => {
		await run("read_file", { path: "T.java" });
		await run("replace_lines", { path: "T.java", start_line: 4, end_line: 4, new_text: "    }\n    log(rows);" });
		expect(disk("T.java")).toContain("log(rows);");
	});
});

describe("r40: a range suggestion never leaves the code unchanged", () => {
	it("rangeFor does not return the range the new_text already has", () => {
		const lines = BODY.split("\n");
		const sameText = "    for (String file : files) {\n      rows.addAll(readFile(file));\n    }";
		const suggested = rangeFor(lines, sameText, 2, 4);
		if (suggested) expect(lines.slice(suggested.s - 1, suggested.e).join("\n")).not.toBe(sameText);
	});
});
