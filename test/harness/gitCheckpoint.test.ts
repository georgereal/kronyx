import { describe, expect, it } from "vitest";
import { createGitCheckpointProvider, type ShellExec } from "../../src/harness/tools/gitCheckpoint";

/** Mock shell for an already-initialized repo: the work-tree probe succeeds. */
const inRepo = (handler: (command: string) => { ok: boolean; output: string } | undefined): ShellExec =>
	async (command) => {
		if (command === "git rev-parse --is-inside-work-tree") return { ok: true, output: "true" };
		return handler(command) ?? { ok: false, output: "unexpected" };
	};

describe("createGitCheckpointProvider", () => {
	it("snapshots by staging, committing, and returning the resulting commit hash", async () => {
		const calls: string[] = [];
		const shellExec = inRepo((command) => {
			calls.push(command);
			if (command === "git add -A") return { ok: true, output: "" };
			if (command.startsWith("git -c user.name=")) return { ok: true, output: "[main abc1234] kronyx-checkpoint" };
			if (command === "git rev-parse HEAD") return { ok: true, output: "abc1234def5678\n" };
			return undefined;
		});
		const provider = createGitCheckpointProvider(shellExec);
		const id = await provider.snapshot("verified: mvn test");
		expect(id).toBe("abc1234def5678");
		expect(calls[0]).toBe("git add -A");
		expect(calls[1]).toContain("git -c user.name=kronyx-checkpoint");
		expect(calls[1]).toContain("commit --no-verify -m");
		expect(calls[1]).toContain("kronyx-checkpoint: verified: mvn test");
	});

	it("initializes a plain directory lazily so eval fixtures become checkpointable", async () => {
		const calls: string[] = [];
		const shellExec: ShellExec = async (command) => {
			calls.push(command);
			if (command === "git rev-parse --is-inside-work-tree") return { ok: false, output: "fatal: not a git repository" };
			if (command === "git init -q") return { ok: true, output: "" };
			if (command === "git add -A") return { ok: true, output: "" };
			if (command.startsWith("git -c user.name=")) return { ok: true, output: "[main (root-commit) abc1234] kronyx-checkpoint" };
			if (command === "git rev-parse HEAD") return { ok: true, output: "abc1234def5678\n" };
			return { ok: false, output: "unexpected" };
		};
		const provider = createGitCheckpointProvider(shellExec);
		const id = await provider.snapshot("baseline");
		expect(id).toBe("abc1234def5678");
		expect(calls).toContain("git init -q");
	});

	it("returns undefined when the directory cannot become a repo", async () => {
		const shellExec: ShellExec = async () => ({ ok: false, output: "fatal: not a git repository" });
		const provider = createGitCheckpointProvider(shellExec);
		expect(await provider.snapshot("x")).toBeUndefined();
	});

	it("returns undefined when there is nothing to commit", async () => {
		const shellExec = inRepo((command) => {
			if (command === "git add -A") return { ok: true, output: "" };
			if (command.startsWith("git -c user.name=")) return { ok: false, output: "nothing to commit, working tree clean" };
			return undefined;
		});
		const provider = createGitCheckpointProvider(shellExec);
		expect(await provider.snapshot("x")).toBeUndefined();
	});

	it("safely quotes labels containing shell-special characters", async () => {
		let committedMessage = "";
		const shellExec = inRepo((command) => {
			if (command === "git add -A") return { ok: true, output: "" };
			if (command.startsWith("git -c user.name=")) {
				committedMessage = command;
				return { ok: true, output: "ok" };
			}
			if (command === "git rev-parse HEAD") return { ok: true, output: "deadbeef" };
			return undefined;
		});
		const provider = createGitCheckpointProvider(shellExec);
		await provider.snapshot(`verified: echo 'hi' && $(rm -rf /)`);
		// The dangerous shell metacharacters must be inside the single-quoted
		// argument, not interpreted — single quotes are escaped via '\''.
		expect(committedMessage).toContain("'\\''");
	});

	it("restores via a hard reset to the given commit", async () => {
		const calls: string[] = [];
		const shellExec: ShellExec = async (command) => {
			calls.push(command);
			return { ok: true, output: "" };
		};
		const provider = createGitCheckpointProvider(shellExec);
		expect(await provider.restore("abc1234")).toBe(true);
		expect(calls[0]).toBe("git reset --hard 'abc1234'");
	});

	it("reports a failed restore", async () => {
		const shellExec: ShellExec = async () => ({ ok: false, output: "fatal: bad revision" });
		const provider = createGitCheckpointProvider(shellExec);
		expect(await provider.restore("nonexistent")).toBe(false);
	});
});
