import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { missingPathFacts, pathLiterals } from "../../src/harness/tools/pathFacts";

describe("path facts", () => {
	const config = 'public static final String DEFAULT_INPUT = "src/main/resources/tech_debt.xlsx";\nString x = "README.md";';
	it("finds path-like literals in code", () => {
		expect(pathLiterals(config)).toEqual(["src/main/resources/tech_debt.xlsx"]);
	});
	it("states a missing path and where a same-named file is", () => {
		const root = mkdtempSync(path.join(tmpdir(), "pf-"));
		writeFileSync(path.join(root, "tech_debt.xlsx"), "x");
		const facts = missingPathFacts(root, config, "src/main/java/Config.java");
		expect(facts).toHaveLength(1);
		expect(facts[0]).toContain('names "src/main/resources/tech_debt.xlsx", but no file exists');
		expect(facts[0]).toContain("A file with that name is at tech_debt.xlsx");
	});
	it("says nothing when the path resolves", () => {
		const root = mkdtempSync(path.join(tmpdir(), "pf-"));
		mkdirSync(path.join(root, "src/main/resources"), { recursive: true });
		writeFileSync(path.join(root, "src/main/resources/tech_debt.xlsx"), "x");
		expect(missingPathFacts(root, config, "Config.java")).toEqual([]);
	});
});
