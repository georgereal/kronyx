/**
 * Every rule that can put a note in front of the model is classified as fact, error or steer
 * (src/context/ingest/noteKinds.ts). A new rule without a classification fails here, so the harness
 * and the evals always agree on what counts as a fact.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { ERROR_RULE_IDS, FACT_RULE_IDS, noteKind, STEER_RULE_IDS } from "../../src/context/ingest/noteKinds";

const ROOT = path.resolve(__dirname, "../..");

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) return sourceFiles(full);
		return name.endsWith(".ts") ? [full] : [];
	});
}

/** Rule ids as they appear in the source: `rule: "x.y"` on a note, and `id: "x.y"` on a steering rule. */
function emittedRuleIds(): Set<string> {
	const ids = new Set<string>();
	const dirs = [path.join(ROOT, "src/harness"), path.join(ROOT, "src/context")];
	for (const file of dirs.flatMap(sourceFiles)) {
		const text = readFileSync(file, "utf8");
		for (const m of text.matchAll(/\brule: "([a-z][\w-]*(?:\.[\w-]+)+)"/g)) ids.add(m[1]!);
		if (file.includes(`${path.sep}defaults${path.sep}`) || file.includes(`${path.sep}behaviors${path.sep}`)) {
			for (const m of text.matchAll(/\bid: "([a-z][\w-]*(?:\.[\w-]+)+)"/g)) ids.add(m[1]!);
		}
	}
	return ids;
}

describe("note classification", () => {
	it("classifies every emitted rule as fact, error or steer", () => {
		// The scan must see the real rule set; an empty scan would pass for the wrong reason.
		expect(emittedRuleIds().size).toBeGreaterThan(60);
		const unclassified = [...emittedRuleIds()].filter((id) => !FACT_RULE_IDS.has(id) && !ERROR_RULE_IDS.has(id) && !STEER_RULE_IDS.has(id));
		expect(unclassified).toEqual([]);
	});

	it("keeps the three kinds disjoint", () => {
		const overlap = [...FACT_RULE_IDS].filter((id) => ERROR_RULE_IDS.has(id) || STEER_RULE_IDS.has(id));
		expect(overlap).toEqual([]);
	});

	it("reads a rule's kind from its classification", () => {
		expect(noteKind("implementation.test-conflict")).toBe("fact");
		expect(noteKind("implementation.build")).toBe("error");
		expect(noteKind("board.status")).toBe("steer");
		expect(noteKind(undefined)).toBe("steer");
	});
});
