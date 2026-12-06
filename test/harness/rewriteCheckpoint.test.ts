import { describe, expect, it } from "vitest";
import { SteeringRegistry } from "../../src/harness/defaults/steering";
import { builtinRules } from "../../src/harness/defaults/steering";
import { rewriteCheckpointRules } from "../../src/harness/defaults/rewriteCheckpoint";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";

const emptyLedger = { order: [], tasks: {}, verified: [] } as never;
const beforeTool = (name: string, input: unknown) => ({ call: { callId: "c", name, input }, ledger: emptyLedger, outcomes: {} }) as never;
const afterTool = (name: string, input: unknown, ok = true, output = "") => ({ call: { callId: "c", name, input }, ok, output, ledger: emptyLedger }) as never;
const registryOf = (rules: ReturnType<typeof rewriteCheckpointRules>) => {
	const reg = new SteeringRegistry();
	for (const r of rules) reg.add(r.point, r.rule);
	return reg;
};

describe("shared rewrite-checkpoint rules (notes level)", () => {
	it("is registered for every model through builtinRules", () => {
		const ids = builtinRules({ writable: true, runId: "r" }).map((r) => r.rule.id);
		expect(ids).toContain("rewrite.checkpoint.state");
		expect(ids).toContain("rewrite.checkpoint");
		expect(ids).toContain("rewrite.shrinking-overwrite");
		const gpt = resolveBehaviorProfile({ providerId: "openrouter", modelId: "openai/gpt-5-nano" });
		const gptIds = gpt.steering.rules({ writable: true, runId: "r" }).map((r) => r.rule.id);
		expect(gptIds).toContain("rewrite.checkpoint");
	});

	it("notes — never denies — the first whole-file overwrite of a read file", async () => {
		const reg = registryOf(rewriteCheckpointRules({ enforce: false }));
		await reg.run("afterTool", afterTool("read_file", { path: "src/A.java" }));
		const write = { path: "src/A.java", content: "class A {}" };
		const first = await reg.run("beforeTool", beforeTool("write_file", write));
		expect(first.verdict.kind).toBe("allow");
		expect(first.notes.map((n) => n.rule)).toContain("rewrite.checkpoint");
		// The note is one-shot per path; the reissue is silent.
		const second = await reg.run("beforeTool", beforeTool("write_file", write));
		expect(second.notes).toEqual([]);
	});

	it("notes a shrinking overwrite of a substantial file", async () => {
		const reg = registryOf(rewriteCheckpointRules({ enforce: false }));
		await reg.run("afterTool", afterTool("read_file", { path: "src/B.java" }, true, "src/B.java (lines 1-100 of 100).\n1|class B {}"));
		const res = await reg.run("beforeTool", beforeTool("write_file", { path: "src/B.java", content: "// tiny\nclass B {}" }));
		expect(res.verdict.kind).toBe("allow");
		expect(res.notes.map((n) => n.rule)).toContain("rewrite.shrinking-overwrite");
	});

	it("solar keeps the enforced solar.-prefixed ids and drops the shared ones", () => {
		const solar = resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" });
		const ids = solar.steering.rules({ writable: true, runId: "r" }).map((r) => r.rule.id);
		expect(ids).toContain("solar.rewrite.checkpoint");
		expect(ids).toContain("solar.rewrite.shrinking-overwrite");
		expect(ids).not.toContain("rewrite.checkpoint");
		expect(ids).not.toContain("rewrite.shrinking-overwrite");
	});
});
