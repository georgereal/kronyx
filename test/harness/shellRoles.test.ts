import { describe, expect, it } from "vitest";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import type { ModelPort, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { analyzeShell, classifySegment, configureShellPatterns, isCheckCommand, parseShellPatterns, splitShell } from "../../src/harness/tools/shellPlan";

const WS = "/work/project";

describe("heredoc bodies stay with the segment that opened them", () => {
	it("does not split a heredoc body on its newlines", () => {
		const cmd = "cat > /tmp/P.java <<'EOF'\nimport a.B;\npublic class P {}\nEOF\njavac -d /tmp /tmp/P.java";
		const segs = splitShell(cmd);
		expect(segs).toHaveLength(2);
		expect(segs[0]!.text.startsWith("cat > /tmp/P.java <<'EOF'")).toBe(true);
		expect(segs[0]!.text).toContain("public class P {}");
	});

	it("a heredoc body containing a redirect-like token is not a write", () => {
		const plan = analyzeShell("cat > notes.txt <<EOF\nsee -> output > here\nEOF", WS);
		expect(plan.roles.map((r) => r.role)).toEqual(["write"]);
	});
});

describe("segment roles", () => {
	it("a compile to /tmp plus a run of the scratch program is a probe, not a check (csv-solar v17 seq 197, 455)", () => {
		const cmd = `cd ${WS} && cat > /tmp/probe.java <<'EOF'\nimport com.x.CsvReader;\npublic class Probe {}\nEOF\njavac -cp target/classes -d /tmp /tmp/probe.java && java -cp target/classes:/tmp Probe`;
		expect(isCheckCommand(cmd, WS)).toBe(false);
		const roles = analyzeShell(cmd, WS).roles.map((r) => r.role);
		expect(roles).toContain("scratch");
		expect(roles).toContain("run");
		expect(roles).not.toContain("verify");
	});

	it("a real build or test is still a check, with or without a log written outside the workspace", () => {
		expect(isCheckCommand(`cd ${WS} && mvn test`, WS)).toBe(true);
		expect(isCheckCommand(`cd ${WS} && mvn test > /tmp/mvn_test.log 2>&1; echo "EXIT=$?"`, WS)).toBe(true);
	});

	it("a write to a file inside the workspace is a write, not a scratch write", () => {
		const info = classifySegment("cat > src/A.java", WS);
		expect(info.role).toBe("write");
		expect(info.writes).toEqual(["src/A.java"]);
		expect(info.scratch).toEqual([]);
	});

	it("an absolute write outside the workspace is scratch", () => {
		const info = classifySegment("cat > /tmp/x.txt", WS);
		expect(info.role).toBe("scratch");
		expect(info.scratch).toEqual(["/tmp/x.txt"]);
	});

	it("the command-role library names what common commands are for", () => {
		const roles = (cmd: string) => analyzeShell(cmd, WS).roles.map((r) => r.role);
		expect(roles("java -cp target/classes Main repos.csv")).toEqual(["run"]);
		expect(roles("cat pom.xml")).toEqual(["read"]);
		expect(roles("grep -rn parse src")).toEqual(["search"]);
		expect(roles('echo "done"')).toEqual(["echo"]);
		expect(roles("make everything")).toEqual(["other"]);
	});

	it("roles are per segment, in order, across operators", () => {
		const plan = analyzeShell(`cd ${WS} && grep -n x src/A.java; mvn -q compile`, WS);
		expect(plan.roles.map((r) => r.role)).toEqual(["other", "search", "verify"]);
	});
});

describe("command-role patterns are data", () => {
	it("a command-role pattern must name a role", () => {
		expect(() => parseShellPatterns([{ id: "x", kind: "command-role", pattern: "^make$", reason: "r" }])).toThrow(/needs a role/);
		expect(() => parseShellPatterns([{ id: "x", kind: "command-role", pattern: "^make$", role: "build", reason: "r" }])).toThrow(/needs a role/);
		expect(parseShellPatterns([{ id: "x", kind: "command-role", pattern: "^make$", role: "run", reason: "r" }])[0]!.role).toBe("run");
	});

	it("a rule set published before the command-role library keeps the built-in roles", () => {
		configureShellPatterns(parseShellPatterns([{ id: "redirect.file", kind: "redirect-token", pattern: "^(?:[12]|&)?(>>?)(&?)(.*)$", reason: "old set" }]));
		try {
			expect(analyzeShell("java -cp target/classes Main", WS).roles.map((r) => r.role)).toEqual(["run"]);
		} finally {
			configureShellPatterns(undefined);
		}
	});

	it("a rule set can teach the library a new command without code", () => {
		configureShellPatterns(parseShellPatterns([{ id: "role.make", kind: "command-role", pattern: "^make$", role: "run", reason: "make runs a target" }]));
		try {
			expect(analyzeShell("make everything", WS).roles.map((r) => r.role)).toEqual(["run"]);
		} finally {
			configureShellPatterns(undefined);
		}
	});
});


describe("shell.plan is recorded for every shell call", () => {
	it("emits one shell.plan per run_command, with the roles and the call id", async () => {
		const log = new MemoryEventLog(() => 1);
		const turns: Array<{ text: string; calls: ToolCall[] }> = [
			{ text: "", calls: [{ callId: "c1", name: "run_command", input: { command: `cd ${WS} && grep -n x src/A.java; mvn -q compile` } }] },
			{ text: "done", calls: [] },
		];
		const model: ModelPort = {
			async complete() {
				const next = turns.shift() ?? { text: "done", calls: [] };
				return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools: ToolPort = {
			specs: () => [{ name: "run_command", description: "", inputSchema: {} }] as never,
			execute: async () => ({ ok: true, output: "BUILD SUCCESS" }),
		};
		const loop = new HarnessLoop({ runId: "r1", log, model, tools, writable: true, workspaceRoot: WS } as never);
		await loop.run("compile").catch(() => undefined);
		const plans = (await log.read()).filter((e) => e.type === "shell.plan") as Array<{ callId: string; roles: Array<{ role: string }> }>;
		expect(plans).toHaveLength(1);
		expect(plans[0]!.callId).toBe("c1");
		expect(plans[0]!.roles.map((r) => r.role)).toEqual(["other", "search", "verify"]);
	});
});

describe("one write detector: roles and shellWriteTargets agree", () => {
	it("a scripted python heredoc write is a write role and a write target", async () => {
		const { analyzeShell, shellWritePaths } = await import("../../src/harness/tools/shellPlan");
		const { shellWriteTargets } = await import("../../src/harness/core/canonical");
		const cmd = "python3 - <<'EOF'\nopen('src/main/B.java', 'w').write('x')\nEOF";
		expect(shellWritePaths(cmd)).toEqual(["src/main/B.java"]);
		expect(shellWriteTargets(cmd)).toEqual(["src/main/B.java"]);
		expect(analyzeShell(cmd, "/ws").roles[0]?.role).toBe("write");
	});
	it("cp to an absolute path is scratch in the roles and dropped from write targets", async () => {
		const { analyzeShell } = await import("../../src/harness/tools/shellPlan");
		const { shellWriteTargets } = await import("../../src/harness/core/canonical");
		expect(shellWriteTargets("cp src/A.java /tmp/a.java")).toEqual([]);
		expect(analyzeShell("cp src/A.java /ws/out/a.java", "/ws").roles[0]?.role).toBe("write");
	});
});

describe("masked exit: an exit echo reports the status, so it does not hide it", () => {
	it("a check followed by an exit echo is not masked", async () => {
		const { verificationExitCanBeMasked } = await import("../../src/harness/tools/verification");
		expect(verificationExitCanBeMasked(`cd /w && mvn -q clean test > /tmp/mvn.log 2>&1; echo "MVN_EXIT=$?"`)).toBe(false);
		expect(verificationExitCanBeMasked(`mvn -q test; echo $?`)).toBe(false);
	});
	it("a check followed by any other command is still masked", async () => {
		const { verificationExitCanBeMasked } = await import("../../src/harness/tools/verification");
		expect(verificationExitCanBeMasked(`mvn -q test; echo done`)).toBe(true);
		expect(verificationExitCanBeMasked(`mvn -q test; rm -rf target; echo "EXIT=$?"`)).toBe(true);
	});
});
