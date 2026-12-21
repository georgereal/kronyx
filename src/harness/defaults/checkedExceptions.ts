/**
 * Compile-error note for unreported checked exceptions (vscode-free).
 *
 * javac reports `unreported exception X; must be caught or declared to be thrown` only after the type
 * errors in the same compilation are fixed, so a model that fixes one error per build meets these one
 * layer at a time (csv-solar-v8-r1: 13 failing builds, ~20 single-line edits to one test file). The
 * note lists every such site in the build output at once, so the next edit can cover the whole batch.
 */
import type { HookRule } from "../core/contracts";
import type { HookDecision } from "../core/contracts/ports";
import { SHELL_TOOL_NAMES } from "../tools/readOnly";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";

const UNREPORTED = /^\[ERROR\]\s+(\S+\.java):\[(\d+),\d+\]\s+unreported exception\s+(\S+?);\s+must be caught/;
const MAX_SITES = 6;
const MAX_NOTES = 4;

export interface UncaughtSite {
	file: string;
	line: number;
	exception: string;
}

/** Every unreported checked exception in one build output, first occurrence per file+line. */
export function uncaughtCheckedSites(output: string): UncaughtSite[] {
	const seen = new Set<string>();
	const sites: UncaughtSite[] = [];
	for (const raw of output.split(/\r?\n/)) {
		const m = UNREPORTED.exec(raw.trim());
		if (!m) continue;
		const file = m[1]!;
		const line = Number(m[2]);
		const key = `${file}:${line}`;
		if (seen.has(key)) continue;
		seen.add(key);
		sites.push({ file: file.replace(/^.*\/src\//, "src/"), line, exception: m[3]! });
	}
	return sites;
}

export function uncaughtCheckedNote(output: string): string | undefined {
	const sites = uncaughtCheckedSites(output);
	if (sites.length === 0) return undefined;
	const shown = sites.slice(0, MAX_SITES).map((s) => `${s.file}:${s.line} (${s.exception})`).join("; ");
	const more = sites.length > MAX_SITES ? ` and ${sites.length - MAX_SITES} more` : "";
	return (
		`Compile errors: ${sites.length} call site(s) throw a checked exception the enclosing code does not declare or catch: ${shown}${more}. ` +
		"Fix them together in one edit per file: add the exception to the enclosing method's throws clause, or catch it there. " +
		"javac reports these only after the type errors are fixed, so more may appear on the next build."
	);
}

/** afterTool rule: a failed verification whose output names unreported checked exceptions gets one batched note. */
export function checkedExceptionRule(): HookRule<{ call: { name: string; input?: unknown }; ok: boolean; output?: string }> {
	let notes = 0;
	return {
		id: "implementation.checked-exceptions",
		point: "afterTool",
		order: 12,
		decide: ({ call, ok, output }): HookDecision => {
			if (ok || notes >= MAX_NOTES || !output) return { kind: "allow" };
			if (!SHELL_TOOL_NAMES.has(call.name)) return { kind: "allow" };
			const command = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
			if (!isVerificationCommand(command) || verificationExitCanBeMasked(command, output)) return { kind: "allow" };
			const text = uncaughtCheckedNote(output);
			if (!text) return { kind: "allow" };
			notes++;
			return { kind: "note", text };
		},
	};
}
