import { describe, expect, it } from "vitest";
import { applyEditsExactly, writeCallIsCopy } from "../../src/context/adapters/harnessProjection";

// The Working-files copy must change exactly as the file did; a copy that drifts from the tool is a wrong
// "current" file in front of the model.
describe("the pinned copy mirrors the edit tool", () => {
	const file = ["class A {", "    /** Doc. */", "    int f() {", "        return 1;", "    }", "}"];

	it("an edit with no new_text is skipped, as the tool refuses it (not a deletion)", () => {
		expect(applyEditsExactly(file, { path: "A.java", edits: [{ old_text: "        return 1;" }] }, "")).toBeUndefined();
	});

	it("an edit the tool repairs (a context line left out) is applied the same way", () => {
		const out = applyEditsExactly(file, { path: "A.java", edits: [{ old_text: "class A {\n    int f() {\n        return 1;", new_text: "class A {\n    int f() {\n        return 2;" }] }, "");
		expect(out).toEqual(["class A {", "    /** Doc. */", "    int f() {", "        return 2;", "    }", "}"]);
	});

	it("an edit found with its backslashes doubled writes new_text doubled too", () => {
		const re = ['    String p = "\\\\s+";'];
		expect(applyEditsExactly(re, { edits: [{ old_text: '    String p = "\\s+";', new_text: '    String p = "\\s*";' }] }, "")).toEqual(['    String p = "\\\\s*";']);
	});
});

describe("a write_file call is the file's copy only when its result agrees", () => {
	it("not when working-out lines were left out", () => {
		expect(writeCallIsCopy("a\nb\n", "Overwrote A.java (2 lines).\n[harness: 1 line of working-out comments were left out of what was written (`// Hmm`).]")).toBe(false);
	});
	it("not when the reported line count differs", () => {
		expect(writeCallIsCopy("a\nb\nc\n", "Overwrote A.java (2 lines).")).toBe(false);
	});
	it("yes for the local and the cloud tool's counts", () => {
		expect(writeCallIsCopy("a\nb\n", "Created A.java (2 lines).")).toBe(true);
		expect(writeCallIsCopy("a\nb\n", "Created A.java (3 lines).")).toBe(true);
		expect(writeCallIsCopy("a\nb", "Wrote A.java")).toBe(true);
	});
});
