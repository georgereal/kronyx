import { describe, expect, it } from "vitest";
import { builtinRules } from "../../src/harness/defaults/steering";
import { solarSteeringPolicy } from "../../src/harness/behaviors/solarSteering";

// Solar pacing: after landed source edits the next step is the build; the note names the batch of
// changes since the last build. Notes only — nothing here refuses a call.

const ledger = { order: [], tasks: {}, verified: [] };
const find = (rules: ReturnType<typeof builtinRules>, id: string) => rules.find((r) => r.rule.id === id)!.rule as {
	decide: (c: unknown) => unknown;
};
const write = (id: string, path: string) => ({ callId: id, name: "edit_file", input: { path, edits: [{ old_text: "a", new_text: "b" }] } });

describe("build pacing (solar)", () => {
	it("is absent from the shared defaults, present for the solar policy", () => {
		expect(builtinRules({ writable: true }).some((r) => r.rule.id === "implementation.build-next-step")).toBe(false);
		const solar = solarSteeringPolicy({ writable: true, runId: "r" } as never);
		expect(solar.some((r) => r.rule.id === "implementation.build-next-step")).toBe(true);
	});

	it("after a landed source edit, the next step is named as the build", () => {
		const rules = builtinRules({ writable: true, buildPacing: true });
		const after = find(rules, "implementation.build-next-step");
		const out = after.decide({ call: write("w1", "src/main/java/A.java"), ok: true, output: "Edited", ledger, turn: 1 }) as { kind: string; text: string };
		expect(out.kind).toBe("note");
		expect(out.text).toMatch(/Next step: build/);
		expect(out.text).toContain("src/main/java/A.java");
	});

	it("several edits before one build are a batch: each note names every changed file", () => {
		const rules = builtinRules({ writable: true, buildPacing: true });
		const after = find(rules, "implementation.build-next-step");
		after.decide({ call: write("w1", "src/main/java/A.java"), ok: true, output: "Edited", ledger, turn: 1 });
		const second = after.decide({ call: write("w2", "src/main/java/A.java"), ok: true, output: "Edited", ledger, turn: 2 }) as { kind: string; text: string };
		expect(second.kind).toBe("note");
		const third = after.decide({ call: write("w3", "src/main/java/Other.java"), ok: true, output: "Edited", ledger, turn: 3 }) as { text: string };
		expect(third.text).toContain("src/main/java/A.java, src/main/java/Other.java");
		expect(rules.some((r) => r.rule.id === "implementation.one-edit-per-build")).toBe(false);
	});

	it("running the build clears the batch", () => {
		const rules = builtinRules({ writable: true, buildPacing: true });
		const after = find(rules, "implementation.build-next-step");
		after.decide({ call: write("w1", "src/main/java/A.java"), ok: true, output: "Edited", ledger, turn: 1 });
		after.decide({ call: { callId: "b", name: "run_command", input: { command: "mvn -q compile" } }, ok: true, output: "ok", ledger, turn: 2 });
		const next = after.decide({ call: write("w2", "src/main/java/Other.java"), ok: true, output: "Edited", ledger, turn: 3 }) as { text: string };
		expect(next.text).toContain("Changed since the last build: src/main/java/Other.java.");
	});
});
