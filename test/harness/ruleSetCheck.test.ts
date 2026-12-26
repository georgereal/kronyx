import { describe, expect, it } from "vitest";
import { parseRuleSet, ruleSetHash } from "../../src/harness/rules/ruleSet";
import { compareRuleSets } from "../../eval/ruleSetCheck";

const set = (version: number, extra: Record<string, unknown> = {}) => parseRuleSet({ id: "default", version, overrides: [], behaviorProfiles: [], ...extra });

describe("rule-set currency (docs/rule-sets.md)", () => {
	const local = set(10);
	const hash = ruleSetHash(local);
	it("current when version and hash match the published set", () => {
		expect(compareRuleSets(local, { version: 10, hash }).ok).toBe(true);
	});
	it("names the unpublished case", () => {
		const v = compareRuleSets(local, undefined);
		expect(v.ok).toBe(false);
		expect(v.problems[0]).toContain("no rule set");
	});
	it("flags a content change without a version bump", () => {
		const changed = set(10, { overrides: [{ ruleId: "x", mode: "off", reason: "test" }] });
		const v = compareRuleSets(changed, { version: 10, hash });
		expect(v.ok).toBe(false);
		expect(v.problems[0]).toContain("without a version bump");
	});
	it("flags a file behind the published set", () => {
		const v = compareRuleSets(set(9), { version: 10, hash });
		expect(v.problems[0]).toContain("the file is behind");
	});
	it("flags a bumped file that was not published", () => {
		const v = compareRuleSets(local, { version: 9, hash: "x" });
		expect(v.problems[0]).toContain("only v9 is published");
	});
});
