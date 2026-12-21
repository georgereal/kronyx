import { describe, expect, it } from "vitest";
import { findMatches } from "../src/tools/matching";

// Regression: eval csv-nemotron r15 — a copy that differs only in blank lines failed every matcher pass.
describe("ignore-blank-lines matching", () => {
	const file = "package a;\n\nimport b;\n\npublic class T {\n    int x;\n}\n";

	it("matches when the copy adds a blank line the file does not have", () => {
		const m = findMatches(file, "public class T {\n\n    int x;\n}");
		expect(m).toHaveLength(1);
		expect(m[0]!.strategy).toBe("ignore-blank-lines");
	});

	it("matches when the copy drops a blank line the file has", () => {
		const m = findMatches(file, "package a;\nimport b;\n\npublic class T {\n    int x;\n}");
		expect(m).toHaveLength(1);
		expect(m[0]!.strategy).toBe("ignore-blank-lines");
	});

	it("still refuses when a real line differs", () => {
		expect(findMatches(file, "public class T {\n\n    int y;\n}")).toEqual([]);
	});

	it("keeps the earlier strategies for matches they already find", () => {
		expect(findMatches(file, "int x;\n  }")[0]!.strategy).toBe("trimmed-lines");
	});
});
