import { expect, it } from "vitest";
import { tmpdir } from "node:os";
import { shellExec } from "../../src/harness/tools/exec";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { parseCompletionCheck, parseSessionEvent, type Task } from "../../src/harness/core/contracts";
import { runCheckOutcome } from "../../src/harness/tools/completionChecks";

it("distinguishes exit codes with identical output for a non-Java program", async () => {
	const check = parseCompletionCheck({ kind: "run", command: "node demo.js", expect: ["bad input"], exitCode: 2 }, "run");
	if (check.kind !== "run") throw new Error("missing run");
	const verifier = new CommandVerifier(shellExec(tmpdir()));
	for (const code of [0, 1, 2]) {
		const command = `node -e "console.log('bad input');process.exit(${code})"`;
		const result = await verifier.check({ acceptance: { kind: "command", command } } as Task);
		expect(result.exitCode).toBe(code);
		expect(runCheckOutcome(check, result.ok, "bad input", result.exitCode).ok).toBe(code === 2);
		const event = parseSessionEvent({ type: "check.result", seq: 1, at: 1, runId: "r", taskId: "t", check: 0, command, detail: "bad input", ok: code === 2, exitCode: code });
		expect(event).toMatchObject({ exitCode: code });
	}
	for (const exitCode of [2, undefined]) expect(runCheckOutcome({ ...check, exitCode }, false, "bad input").ok).toBe(false);
	expect(runCheckOutcome(check, true, "bad input", 2).ok).toBe(false);
});
