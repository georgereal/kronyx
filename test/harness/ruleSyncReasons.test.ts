/** The rule-set pull says why a run got no set (r34: a local eval ran with no rule set and nothing said why). */
import { describe, expect, it } from "vitest";
import { httpRuleSetSource } from "../../src/harness/rules/httpRuleSource";
import { ideRuleSetSource } from "../../src/ui/ruleSync";

describe("rule set pull reports its reason", () => {
	it("reports the HTTP status when the backend refuses or has no set", async () => {
		const reasons: string[] = [];
		const src = httpRuleSetSource("http://x", "k", "default", 1000, (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch, (r) => reasons.push(r));
		expect(await src.load()).toBeUndefined();
		expect(reasons).toEqual(["HTTP 404"]);
	});
	it("says so when there is no database to cache into", async () => {
		const lines: string[] = [];
		const src = ideRuleSetSource(undefined, async () => undefined, Date.now, (l) => lines.push(l));
		expect(await src.load()).toBeUndefined();
		expect(lines.join("\n")).toContain("no workspace database");
	});
});
