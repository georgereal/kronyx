/**
 * Shell commands the harness refused in recorded real runs (results/ide-matrix), kept as regression
 * cases. Each entry snapshots how the shell parser classifies the command today (segment roles and
 * whether it is a check). A change here is a deliberate classification change: update the fixture
 * with the reason, do not regenerate it blindly. Source: the commands refused by
 * implementation.verify-before-reconstruction, implementation.verify-starvation and implementation.start.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { analyzeShell, isCheckCommand } from "../../src/harness/tools/shellPlan";

type Case = { command: string; refusedBy: string[]; runs: number; expect: { verify: boolean; roles: string[] } };
const CASES: Case[] = JSON.parse(readFileSync(path.join(__dirname, "..", "fixtures", "real-shell-commands.json"), "utf8"));
const ROOT = "/workspace";

describe("real-run shell commands (refused in recorded runs)", () => {
	it("the fixture is non-empty and every case names the rule that refused it", () => {
		expect(CASES.length).toBeGreaterThan(100);
		for (const c of CASES) expect(c.refusedBy.length).toBeGreaterThan(0);
	});

	it.each(CASES.map((c) => [c.command.slice(0, 90), c] as const))("classifies %s as recorded", (_name, c) => {
		expect(isCheckCommand(c.command, ROOT)).toBe(c.expect.verify);
		expect(analyzeShell(c.command, ROOT).roles.map((r) => r.role)).toEqual(c.expect.roles);
	});

	it("a bare build or test invocation is a check, with or without a cd prefix", () => {
		for (const cmd of ["mvn -q compile", "mvn test", "npm test", "cd /w && mvn -q test 2>&1", "mvn -q compile 2>&1 | tail -40"]) {
			expect(isCheckCommand(cmd, ROOT), cmd).toBe(true);
		}
	});

	it("a program run is not a check and not a write", () => {
		const plan = analyzeShell("java -cp target/classes com.x.Main repos.csv", ROOT);
		expect(isCheckCommand("java -cp target/classes com.x.Main repos.csv", ROOT)).toBe(false);
		expect(plan.roles.some((r) => r.role === "write")).toBe(false);
	});
});
