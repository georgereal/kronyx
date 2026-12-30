import { describe, expect, it } from "vitest";
import { CAPABILITY_TABLE, UNIX_COMMANDS } from "../../src/harness/tools/capabilities";
import { isVerificationCommand } from "../../src/harness/tools/verification";

describe("capability table agrees with the verification classifier", () => {
	for (const entry of CAPABILITY_TABLE) {
		it(`${entry.executable} ${entry.goal} is ${entry.validates ? "validation" : "not validation"}`, () => {
			expect(isVerificationCommand(`${entry.executable} ${entry.goal}`)).toBe(entry.validates);
		});
	}
	it("the table covers the tools of every language", () => {
		const exes = new Set(CAPABILITY_TABLE.map((e) => e.executable));
		expect([...exes].sort()).toEqual(["gradle", "javac", "mvn", "node", "npm", "python", "python3"]);
	});
});

describe("unix commands are never verification", () => {
	for (const cmd of UNIX_COMMANDS) {
		it(`${cmd.name} is not verification`, () => {
			expect(isVerificationCommand(`${cmd.name} target`)).toBe(false);
		});
	}
});

describe("unix roles come from the table, not the rule set", () => {
	it("a rule set without unix role entries still reads cat, greps and echoes", async () => {
		const { analyzeShell, configureShellPatterns } = await import("../../src/harness/tools/shellPlan");
		configureShellPatterns([{ id: "role.program-run", kind: "command-role", pattern: "^(java)$", role: "run", reason: "test" }]);
		try {
			expect(analyzeShell("cat a.txt", "/w").roles[0]?.role).toBe("read");
			expect(analyzeShell("grep -r x src", "/w").roles[0]?.role).toBe("search");
			expect(analyzeShell("echo hi", "/w").roles[0]?.role).toBe("echo");
		} finally {
			configureShellPatterns(undefined);
		}
	});
});

describe("command audit flags", () => {
	it("flags a build goal the table has never classified, and an unknown verify tool", async () => {
		const { verifySegmentFlags } = await import("../../src/harness/report/commandRuns");
		expect(verifySegmentFlags("mvn -q test")).toEqual([]);
		expect(verifySegmentFlags("mvn -q dependency:build-classpath")).toEqual([]);
		expect(verifySegmentFlags("mvn -q jacoco:report")).toEqual(["goal-not-in-table:mvn jacoco:report"]);
		expect(verifySegmentFlags("npm run lint")).toEqual([]);
		expect(verifySegmentFlags("npm run deploy-docs")).toEqual(["goal-not-in-table:npm run deploy-docs"]);
		expect(verifySegmentFlags("cargo test")).toEqual(["other-verify-tool:cargo"]);
	});
});

describe("javac and git are audited, not guessed", () => {
	it("javac is a table entry, so its invocations are not reported as unknown verify tools", async () => {
		const { verifySegmentFlags } = await import("../../src/harness/report/commandRuns");
		expect(verifySegmentFlags("javac -d /tmp/out Probe.java")).toEqual([]);
	});
	it("git read subcommands are reads", async () => {
		const { analyzeShell } = await import("../../src/harness/tools/shellPlan");
		expect(analyzeShell("cd /ws && git status 2>&1 | head -20").roles.map((r) => r.role)).toEqual(["other", "read", "read"]);
	});
});
