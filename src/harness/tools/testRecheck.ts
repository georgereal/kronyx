import type { SessionEvent, ToolCall } from "../core/contracts";

// Replay a test invocation, never an arbitrary shell script containing a test.
// Models habitually wrap the invocation in `cd … &&`, `2>&1` and `| tail -N`;
// those are display/location wrappers around the same command, not part of the
// test selection. Strip exactly that shape before matching, execute the bare
// invocation in the workspace root, and keep the original timeout.
const TEST = /^(?:mvnw? test(?: -Dtest=[\w.$#,*-]+)?|\.\/mvnw test(?: -Dtest=[\w.$#,*-]+)?|(?:\.\/)?gradlew? test(?: --tests [\w.*]+)?|(?:npm|pnpm|yarn|bun|cargo|dotnet) test|go test(?: \.\/\.\.\.)?|pytest(?: [\w./:-]+)?)$/;
const COMPILE = /^(?:(?:\.\/)?mvnw? (?:-q )?compile|(?:\.\/)?gradlew? (?:compileJava|assemble)|(?:npm|pnpm|yarn) (?:run )?(?:build|typecheck)|(?:cargo|dotnet) build|go build(?: \.\/\.\.\.)?|tsc(?: --noEmit)?)$/;

const invocationCore = (command: string): string =>
	command.trim()
		.replace(/^cd\s+(?:\S+|"[^"]+"|'[^']+')\s*&&\s*/, "")
		.replace(/\s*\|\s*tail\s+-n?\s*\d+\s*$/, "")
		.replace(/\s+2>&1\s*$/, "")
		.trim();

export function testRecheckCommand(command: string): string | undefined {
	const core = invocationCore(command);
	return TEST.test(core) ? core : undefined;
}

export function greenCompileCandidate(call: ToolCall): boolean {
	const command = (call.input as { command?: unknown } | undefined)?.command;
	return call.name === "run_command" && typeof command === "string" && COMPILE.test(invocationCore(command));
}

/** Rebuild from the run log, not a resettable turn counter. A later write
 * invalidates a green compile; an exact test rerun supersedes earlier evidence. */
export function dueTestRecheck(events: readonly SessionEvent[], runId: string, mutates: (call: ToolCall) => boolean) {
	const calls = new Map<string, ToolCall>();
	const outstanding = new Map<string, { call: ToolCall; failedSeq: number; lastAttempt: number }>();
	let writeSeq = 0, compileSeq = 0;
	const key = (cmd: string) => testRecheckCommand(cmd) ?? invocationCore(cmd);
	for (const e of events) {
		if (e.runId !== runId) continue;
		if (e.type === "tool.requested") calls.set(e.callId, e);
		if (e.type === "test.rechecked" || (e.type === "verifier.result" && e.command)) {
			const k = key(e.command!);
			if (e.ok) outstanding.delete(k);
			else if (outstanding.has(k)) outstanding.get(k)!.lastAttempt = e.seq;
			if (e.type === "verifier.result" && !e.ok && greenCompileCandidate({ name: "run_command", input: { command: e.command }, callId: "" })) compileSeq = 0;
		}
		if (e.type !== "tool.finished") continue;
		const c = calls.get(e.callId);
		if (!c) continue;
		if (e.ok && mutates(c)) writeSeq = e.seq;
		if (greenCompileCandidate(c)) compileSeq = e.ok ? e.seq : 0;
		const cmd = (c.input as { command?: unknown } | undefined)?.command;
		if (c.name !== "run_command" || typeof cmd !== "string" || !testRecheckCommand(cmd)) continue;
		const k = key(cmd);
		if (e.ok || e.output.startsWith("exit 1\nREQUIREMENT NOT MET")) outstanding.delete(k);
		else if (!e.refused && /^(?:tool error:\s*)?exit [1-9]\d*\b/.test(e.output)) outstanding.set(k, { call: c, failedSeq: e.seq, lastAttempt: e.seq });
	}
	if (compileSeq <= writeSeq || !writeSeq) return;
	const due = [...outstanding.values()].sort((a, b) => b.failedSeq - a.failedSeq)[0];
	if (due && writeSeq > due.lastAttempt) return { ...due, writeSeq };
}
