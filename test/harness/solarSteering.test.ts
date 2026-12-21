import { describe, expect, it } from "vitest";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import { SteeringRegistry } from "../../src/harness/defaults/steering";
import { solarSteeringRules } from "../../src/harness/behaviors/solarSteering";

const emptyLedger = { order: [], tasks: {}, verified: [] } as never;
const beforeTool = (name: string, input: unknown) => ({ call: { callId: "c", name, input }, ledger: emptyLedger, outcomes: {} }) as never;
const afterTool = (name: string, input: unknown, ok = true, output = "") => ({ call: { callId: "c", name, input }, ok, output, ledger: emptyLedger }) as never;
const registryOf = (rules: ReturnType<typeof solarSteeringRules>) => {
	const reg = new SteeringRegistry();
	for (const r of rules) reg.add(r.point, r.rule);
	return reg;
};

describe("solar steering rules", () => {
	it("is not applied to solar-mini: the solar profile was rebuilt from nemotron-3.5 without it", () => {
		const solar = resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" });
		const gpt = resolveBehaviorProfile({ providerId: "openrouter", modelId: "openai/gpt-5-nano" });
		expect(solar.steering.rules({ writable: true, runId: "r" }).map((r) => r.rule.id)).not.toContain("solar.shell-read");
		expect(gpt.steering.rules({ writable: true, runId: "r" }).map((r) => r.rule.id)).not.toContain("solar.shell-read");
	});

	it("notes a shell read of source once, and leaves build commands alone", async () => {
		const reg = registryOf(solarSteeringRules());
		const shell = await reg.run("beforeTool", beforeTool("run_command", { command: "cat -n src/main/java/com/threadestimator/Config.java" }));
		expect(shell.notes.map((n) => n.rule)).toEqual(["solar.shell-read"]);
		const build = await reg.run("beforeTool", beforeTool("run_command", { command: "mvn -q compile" }));
		expect(build.notes).toEqual([]);
	});

	it("notes the fourth write to one file, not the first three", async () => {
		const reg = registryOf(solarSteeringRules());
		const notes: string[] = [];
		for (let i = 0; i < 4; i++) {
			const res = await reg.run("beforeTool", beforeTool("file_editor", { command: "str_replace", path: "src/Config.java" }));
			notes.push(...res.notes.map((n) => n.rule));
		}
		expect(notes).toEqual(["solar.rewrite-churn"]);
	});

	it("does not block ordinary shell reads", async () => {
		const reg = registryOf(solarSteeringRules());
		const res = await reg.run("beforeTool", beforeTool("run_command", { command: "grep -n X src/A.java" }));
		expect(res.verdict.kind).toBe("allow");
	});

	it("checkpoints the first whole-file overwrite of a file already read, then permits a deliberate reissue", async () => {
		const reg = registryOf(solarSteeringRules());
		await reg.run("afterTool", afterTool("read_file", { path: "src/main/java/com/threadestimator/ExcelReader.java" }));
		const write = { path: "src/main/java/com/threadestimator/ExcelReader.java", content: "public class ExcelReader { /* rewritten */ }" };
		const first = await reg.run("beforeTool", beforeTool("write_file", write));
		expect(first.verdict).toMatchObject({ kind: "deny", rule: "solar.rewrite.checkpoint" });
		if (first.verdict.kind === "deny") expect(first.verdict.reason).toContain("edit_file");
		const reissued = await reg.run("beforeTool", beforeTool("write_file", write));
		expect(reissued.verdict.kind).toBe("allow");
	});

	it("refuses a shrinking overwrite of a substantial file — the small-placeholder exploit", async () => {
		const reg = registryOf(solarSteeringRules());
		// The run read ExcelReader.java: 109 lines, the size evidence.
		await reg.run("afterTool", afterTool("read_file", { path: "src/main/java/com/threadestimator/ExcelReader.java" }, true, "src/main/java/com/threadestimator/ExcelReader.java (lines 1-109 of 109).\n1|package com.threadestimator;"));
		// Eval sequence: a full rewrite attempt consumes the one-time checkpoint first.
		const bigRewrite = { path: "src/main/java/com/threadestimator/ExcelReader.java", content: Array.from({ length: 180 }, (_, i) => `// rewrite ${i}`).join("\n") };
		await reg.run("beforeTool", beforeTool("write_file", bigRewrite));
		// Measured eval exploit: large rewrites refused, so the model wrote a 15-line
		// empty placeholder shell — small enough for every size check, destructive in effect.
		const placeholder = "package com.threadestimator;\n\npublic class ExcelReader {\n    public void read() {\n    }\n}\n";
		const write = { path: "src/main/java/com/threadestimator/ExcelReader.java", content: placeholder };
		const res = await reg.run("beforeTool", beforeTool("write_file", write));
		expect(res.verdict).toMatchObject({ kind: "deny", rule: "solar.rewrite.shrinking-overwrite" });
		if (res.verdict.kind === "deny") expect(res.verdict.reason).toContain("edit_file");
		// The refusal is hard: reissuing the same destructive payload stays denied.
		const reissued = await reg.run("beforeTool", beforeTool("write_file", write));
		expect(reissued.verdict.kind).toBe("deny");
	});

	it("permits overwrites that retain most of the file, and files with no size evidence", async () => {
		const reg = registryOf(solarSteeringRules());
		await reg.run("afterTool", afterTool("read_file", { path: "src/A.java" }, true, "src/A.java (lines 1-100 of 100).\n1|class A {}"));
		const retained = { path: "src/A.java", content: Array.from({ length: 60 }, (_, i) => `// line ${i}`).join("\n") };
		// Consume the one-time full-rewrite checkpoint; this assertion is about the shrinking rule.
		await reg.run("beforeTool", beforeTool("write_file", retained));
		expect((await reg.run("beforeTool", beforeTool("write_file", retained))).verdict.kind).toBe("allow");
		const unknown = { path: "src/NeverSeen.java", content: "// tiny" };
		expect((await reg.run("beforeTool", beforeTool("write_file", unknown))).verdict.kind).toBe("allow");
	});

	it("tracks write-reported sizes so in-run growth sets the shrink baseline", async () => {
		const reg = registryOf(solarSteeringRules());
		await reg.run("afterTool", afterTool("write_file", { path: "src/B.java", content: "x" }, true, "Created src/B.java (80 lines)."));
		const tiny = { path: "src/B.java", content: "// empty shell\nclass B {}" };
		expect((await reg.run("beforeTool", beforeTool("write_file", tiny))).verdict).toMatchObject({ kind: "deny", rule: "solar.rewrite.shrinking-overwrite" });
	});

	it("re-arms the rewrite checkpoint once a file reaches verified state — the endgame-catastrophe gate", async () => {
		// Dec-5 v7 eval: a passing implementation was destroyed at turn 68 by a
		// "write the complete file from scratch" overwrite with hallucinated internals.
		// The one-shot checkpoint was already spent, so nothing fired.
		const reg = registryOf(solarSteeringRules());
		const path = "src/main/java/com/threadestimator/ExcelReader.java";
		// Implementation exists and compiles: write landed, verification passed.
		await reg.run("afterTool", afterTool("write_file", { path, content: "// impl" }, true, "Overwrote src/main/java/com/threadestimator/ExcelReader.java (146 lines)."));
		await reg.run("afterTool", afterTool("run_command", { command: "mvn -q test" }, true, "exit 0"));
		// The wholesale overwrite of verified state is refused once, even though this
		// path's one-time checkpoint was never consumed — verified state is its own arm.
		const rewrite = { path, content: Array.from({ length: 140 }, (_, i) => `// rewritten line ${i}`).join("\n") };
		const first = await reg.run("beforeTool", beforeTool("write_file", rewrite));
		expect(first.verdict).toMatchObject({ kind: "deny", rule: "solar.rewrite.checkpoint" });
		if (first.verdict.kind === "deny") expect(first.verdict.reason).toContain("verified working state");
		// A deliberate reissue passes.
		expect((await reg.run("beforeTool", beforeTool("write_file", rewrite))).verdict.kind).toBe("allow");
		// The overwrite lands: the file is unverified again — no checkpoint until re-verified.
		await reg.run("afterTool", afterTool("write_file", rewrite, true, "Overwrote src/main/java/com/threadestimator/ExcelReader.java (90 lines)."));
		expect((await reg.run("beforeTool", beforeTool("write_file", rewrite))).verdict.kind).toBe("allow");
		// Verification passes again: the checkpoint re-arms for the new verified state.
		await reg.run("afterTool", afterTool("run_command", { command: "mvn -q test" }, true, "exit 0"));
		expect((await reg.run("beforeTool", beforeTool("write_file", rewrite))).verdict).toMatchObject({ kind: "deny", rule: "solar.rewrite.checkpoint" });
	});

	it("does not arm the verified-state checkpoint when verification failed or was refused", async () => {
		const reg = registryOf(solarSteeringRules());
		const path = "src/A.java";
		await reg.run("afterTool", afterTool("write_file", { path, content: "// impl" }, true, "Created src/A.java (50 lines)."));
		// Failed verification: nothing verified, overwrite unimpeded.
		await reg.run("afterTool", afterTool("run_command", { command: "mvn -q test" }, false, "exit 1"));
		expect((await reg.run("beforeTool", beforeTool("write_file", { path, content: Array.from({ length: 48 }, (_, i) => `// rw ${i}`).join("\n") }))).verdict.kind).toBe("allow");
		// Harness-refused verification never ran: still unimpeded.
		await reg.run("afterTool", afterTool("run_command", { command: "mvn -q test" }, false, "Refused by implementation.verify-before-reconstruction: no"));
		expect((await reg.run("beforeTool", beforeTool("write_file", { path, content: Array.from({ length: 48 }, (_, i) => `// rw ${i}`).join("\n") }))).verdict.kind).toBe("allow");
	});

	it("does not checkpoint write_file for a file that was not read in this run", async () => {
		const reg = registryOf(solarSteeringRules());
		const res = await reg.run("beforeTool", beforeTool("write_file", { path: "src/New.java", content: "class New {}" }));
		expect(res.verdict.kind).toBe("allow");
	});
	it("refuses oversized one-shot write_file payloads in favor of compiling increments", async () => {
		const reg = registryOf(solarSteeringRules());
		const large = await reg.run("beforeTool", beforeTool("write_file", { path: "src/Streaming.java", content: "x".repeat(13000) }));
		expect(large.verdict).toMatchObject({ kind: "deny", rule: "solar.large-write-increments" });
		if (large.verdict.kind === "deny") expect(large.verdict.reason).toContain("compiling increments");
		const small = await reg.run("beforeTool", beforeTool("write_file", { path: "src/Streaming.java", content: "class Streaming {}" }));
		expect(small.verdict.kind).toBe("allow");
	});

	it("does not let file_editor or append_file bypass the large-mutation increment limit", async () => {
		const reg = registryOf(solarSteeringRules());
		const replacement = await reg.run("beforeTool", beforeTool("file_editor", { command: "str_replace", path: "src/Streaming.java", old_str: "}", new_str: "x".repeat(13000) }));
		expect(replacement.verdict).toMatchObject({ kind: "deny", rule: "solar.large-write-increments" });
		if (replacement.verdict.kind === "deny") expect(replacement.verdict.reason).toContain("different write tool");
		const append = await reg.run("beforeTool", beforeTool("append_file", { path: "src/Streaming.java", content: "x".repeat(13000) }));
		expect(append.verdict).toMatchObject({ kind: "deny", rule: "solar.large-write-increments" });
		const targeted = await reg.run("beforeTool", beforeTool("file_editor", { command: "str_replace", path: "src/Streaming.java", old_str: "import x;", new_str: "import y;" }));
		expect(targeted.verdict.kind).toBe("allow");
	});

	it("allows integration-scale rewrites now that the output reserve makes them reliable", async () => {
		// Regression pin for the Dec-5 cornering failure: the compile-repair loop
		// demanded an integration edit, the only write the model could produce was
		// ~10k chars, and refusing it cornered the run into board churn.
		const reg = registryOf(solarSteeringRules());
		const integrationScale = await reg.run("beforeTool", beforeTool("write_file", { path: "src/ExcelReader.java", content: "x".repeat(10037) }));
		expect(integrationScale.verdict.kind).toBe("allow");
	});

});
