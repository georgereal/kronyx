import type { CompletionCheck, LiteralSource } from "../core/contracts/tasks";

type Run = Extract<CompletionCheck, { kind: "run" }>;

/** Only repair a trailing annotation on a known file invocation. Quoted text, explicit
 * examples, shell expressions and programs accepting free-form operands stay intact. */
export function fileInvocation(command: string, executable: string, inputs: readonly string[], request: string): string {
	const at = command.lastIndexOf(executable);
	if (!executable || at < 0 || (at && !/\s/.test(command[at - 1]!))) return command;
	const tail = command.slice(at + executable.length);
	const note = /\s+(?:with no (?:options|flags|arguments)|without (?:options|flags|arguments)|\(no (?:options|flags|arguments|--[\w-]+|[\w-]+(?:\/[\w-]+)+)\))\s*$/i.exec(tail);
	if (!note || request.includes(tail.trim())) return command;
	const operands = tail.slice(0, note.index);
	if (!/^\s+[\w./-]+(?:\s+[\w./-]+)*$/.test(operands)) return command;
	if (!operands.trim().split(/\s+/).every((f) => inputs.includes(f))) return command;
	return command.slice(0, at + executable.length + note.index);
}

/** A literal appearing in the request is a citation, not proof of the entire check.
 * Keep sources per assertion so one grounded value cannot certify unrelated guesses. */
export function literalSources(check: Run, request: string, derived: readonly string[]): LiteralSource[] {
	// Checks with exact lines or rows were worked out by the harness, and so were any of the texts of a message.
	const computed = !!(check.lines?.length || check.rows?.length || check.any);
	// "A message naming the file": the file is the one the command is given.
	const named = /\b(?:nam(?:e|es|ing)|say(?:s|ing)?|report(?:s|ing)?|mention(?:s|ing)?|show(?:s|ing)?)\b[^.;\n]*\b(?:file|path|input)\b/i.test(request);
	const given = named ? check.command.split(/[\s'"=]+/).filter((w) => /\.\w+$/.test(w)).flatMap((w) => [w, w.split("/").pop()!]) : [];
	return check.expect.map((value) => computed || given.includes(value) || check.message?.has.includes(value) || derived.some((line) => line.includes(value)) ? "derived"
		: request.includes(value) ? "request" : "proposal");
}

/** A failure exit that only the plan expects: the request speaks of no error, or not of that code. */
export function exitGuess(check: Run, request: string): boolean {
	if (check.any || check.lines?.length || check.message) return false;
	if (check.exitCode) return !new RegExp(`\\b${check.exitCode}\\b`).test(request);
	return check.exit === "nonzero" && !/\bexit|non-?zero|status|fail|error|reject|refus|invalid|abort/i.test(request);
}

/** Arguments nobody but the plan knows of: no file of the project, no word of the request, no option or number. Whether the
 *  program should take them is not certain (kimi excel-qwen-kimi-r1: `ThreadEstimator -q test -Dtest=…`, 16 turns). */
export function argumentGuess(check: Run, args: readonly string[], request: string, files: readonly string[]): boolean {
	if (check.exit === "nonzero" || check.lines?.length || check.any || check.message) return false;
	return args.some((a) => !/^--\w|^-?\d|\.\w+$|[=/"'$*]/.test(a) && a.length > 1 && !files.includes(a) && !new RegExp(`(?<![\\w-])${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(request));
}

export function auditFailure(check: Run, missing: readonly string[]): string | undefined {
	const unsupported = check.expect.filter((value, i) => missing.includes(value) && (check.sources?.[i] ?? "proposal") === "proposal");
	if (!unsupported.length) return undefined;
	return `The expected text ${JSON.stringify(unsupported[0]).slice(0, 160)} is unconfirmed. Check the invocation and derive the expected value from the requirement or an independent example before changing code. If the check is wrong, correct it with evidence and rerun it.`;
}

/** Distinguish failures before an assertion from an actual difference in values.
 * Only escalate after an intervening edit and a new run with the same symptom. */
export function testDiagnosis(digest: string, previous: string): string | undefined {
	const symptom = (s: string) => s.split("\n").find((line) => /missing fixture|NoSuchFileException|FileNotFoundError|ENOENT|process ended before|terminated without properly saying goodbye/i.test(line))?.trim();
	const line = symptom(digest);
	if (!line || line !== symptom(previous)) return undefined;
	if (/process ended before|terminated without properly saying goodbye/i.test(line)) {
		return "The test process stopped again before reporting results. Isolate the first test and capture its exit status. Check whether it invokes a process exit in the test runner.";
	}
	return "The same input is still missing. Compare the absolute path the test opens with the path its setup creates, including the working directory. Check that setup runs before the first read.";
}

/** Align proposal-only literals with the host contract before execution. This
 * is deliberately exact: even a different set of flags is a different case. */
export function groundedCheck(check: Run, requirement: string, host?: import("./independent").IndependentHost): Run {
	if (!check.sources || !check.sources.includes("proposal") || check.any) return check;
	const contracts = host?.checks.filter(c => c.requirement === requirement && c.invocation?.command === check.command);
	if (contracts?.length !== 1) return check;
	const contract = contracts[0]!.invocation!;
	if (!contract.expectedOutput.length || (check.exitCode ?? (check.exit !== "nonzero" ? 0 : undefined)) !== contract.exitCode) return check;
	const retained = check.expect.filter((_, i) => check.sources![i] !== "proposal");
	const expect = [...new Set([...retained, ...contract.expectedOutput])];
	return { ...check, expect, sources: expect.map(value => contract.expectedOutput.includes(value) ? "derived" : check.sources![check.expect.indexOf(value)]!) };
}
