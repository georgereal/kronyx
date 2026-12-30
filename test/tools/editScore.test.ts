import { describe, expect, it } from "vitest";
import { scoreEdits } from "../../eval/editScore";
import { EDIT_CASES } from "../../eval/faults/edits";
import { salvageJson } from "../../src/agent/jsonSalvage";
import { elidedMessage, inToolForm } from "../../src/tools/callForm";

describe("an edit call written another way than the tool asks (eval/faults/edits.ts)", () => {
	it("is made as meant, or refused with what to send where more than one reading is possible", async () => {
		const all = await scoreEdits();
		expect(all.filter((r) => r.verdict === "wrong" || r.verdict === "unclear").map((r) => `${r.name}: ${r.out}`)).toEqual([]);
		expect(all.filter((r) => r.verdict === "refused" && !EDIT_CASES[r.name]!.mayRefuse).map((r) => r.name)).toEqual([]);
	});
});

describe("what is left alone", () => {
	const files = { root: "/w", files: ["src/A.java", "test/A.java"], read: (f: string) => (f === "src/A.java" ? "a\nb\n" : undefined) };
	it("a call in the tool's own form, and a name two files have", () => {
		expect(inToolForm("edit_file", { path: "src/A.java", edits: [{ old_text: "a", new_text: "c" }] }, files)).toBeUndefined();
		expect(inToolForm("read_file", { file_path: "A.java" }, files)).toBeUndefined();
		expect(inToolForm("write_file", { path: "docs/A.md", content: "```js\nx\n```" }, files)).toBeUndefined();
		expect(inToolForm("edit_file", { path: "A.java", edits: [{ old_text: "a", new_text: "c" }] }, files)?.input.path ?? "A.java").toBe("A.java");
	});
	it("a comment about code left out, when no code is lost, and Python's own `...`", () => {
		expect(elidedMessage("new_text", "a();\n// ... existing code ...\nb();", "a();")).toBeUndefined();
		expect(elidedMessage("content", "def f():\n    ...\n", "def f():\n    return 1\nx = 1\n")).toBeUndefined();
		expect(elidedMessage("content", "a();\n// ... existing code ...\n", "a();\nb();\nc();")).toMatch(/would be deleted/);
	});
	it("valid JSON", () => {
		expect(salvageJson('{"a":"x\\ny","b":[1]}')).toEqual({ a: "x\ny", b: [1] });
	});
});
