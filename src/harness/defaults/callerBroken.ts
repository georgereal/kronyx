/**
 * Caller-broken steering rules (vscode-free, in builtinRules — default for
 * every model). Measured failure: a model changes a constructor/method
 * signature, compilation fails inside a caller file the run never touched,
 * and the model repairs the caller instead of restoring the API its callers
 * depend on. The rule names the broken caller, states the callers-define-the-
 * API invariant, and quotes the file's original public declarations — the
 * spec the edit must preserve — from the read the model already did.
 */

import type { ToolCall } from "../core/contracts";
import type { HookRule } from "../core/contracts/ports";
import type { RegisteredRule, SteerContext } from "./steering";
import { WRITE_ISH } from "../core/taskLedger";
import { isProductionPath } from "../tools/finishGates";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";

const SHELL_TOOLS = new Set(["run_command", "start_process"]);
const READ_TOOLS = new Set(["read_file", "read_files", "open_file"]);
const MAX_FIRST_READ = 200_000;
const MAX_NOTES = 3;

const normalize = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
const basename = (p: string): string => normalize(p).split("/").pop() ?? normalize(p);
const stem = (p: string): string => basename(p).replace(/\.[^.]+$/, "");

const pathsOf = (call: ToolCall): string[] => {
	const input = (call.input ?? {}) as { path?: unknown; paths?: unknown };
	const out: string[] = [];
	if (typeof input.path === "string" && input.path) out.push(normalize(input.path));
	if (Array.isArray(input.paths)) for (const p of input.paths) if (typeof p === "string" && p) out.push(normalize(p));
	return out;
};

const shellCommandOf = (call: ToolCall): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");

const harnessRefusal = (output: string | undefined): boolean => /^(Refused by|Blocked:)/.test(output ?? "");

/** Signature/call-shape mismatches — the error that says "a caller no longer
 *  compiles against the API you changed" across the common toolchains. */
const SIGNATURE_MISMATCH =
	/cannot be applied to given types|no suitable (?:constructor|method) found|constructor .* in class .* cannot be applied|method .* in class .* cannot be applied|has private access|Expected \d+ arguments?, but got|is not assignable to parameter|has no exported member|takes \d+ positional arguments? but|missing \d+ required positional argument|not enough arguments in call|too many arguments in call|this function takes \d+ arguments?/i;

/** A checked exception the edited API now throws that an untouched caller doesn't handle (javac).
 *  Audit F9 (2m-r3, 2m-r5): `read()` originally declared only `throws IOException` — what the spec test's
 *  helper catches — and the streaming rewrite let POI's checked exceptions escape it; the model then
 *  worked on the caller instead of handling them inside the reader. */
const UNREPORTED_EXCEPTION = /unreported exception ([\w.$]+);\s*must be caught or declared to be thrown/;

/** Error lines carrying a source location, per toolchain. */
const ERROR_LOCATIONS: RegExp[] = [
	/([A-Za-z0-9_/.\\-]+\.java):\[\d+,\d+\]/, // javac: File.java:[25,39]
	/([A-Za-z0-9_/.\\-]+\.[jt]sx?)\(\d+,\d+\)/, // tsc: file.ts(25,39)
	/([A-Za-z0-9_/.\\-]+\.[jt]sx?):\d+:\d+/, // tsc alt: file.ts:25:39
	/File "([^"]+\.py)", line \d+/, // python traceback
	/([A-Za-z0-9_/.\\-]+\.go):\d+:\d+/, // go
	/--> ([A-Za-z0-9_/.\\-]+\.rs):\d+:\d+/, // rustc
];

const callerAt = (line: string): string | undefined => {
	for (const re of ERROR_LOCATIONS) {
		const m = re.exec(line);
		if (m?.[1]) return basename(m[1]);
	}
	return undefined;
};

/** Public declarations from the model's first read of the edited file —
 *  line-number prefixes (read_file's `  12| ` gutter) stripped first. */
const declarationLines = (content: string): string[] =>
	content
		.split(/\r?\n/)
		.map((line) => line.replace(/^\s*\d+\s*\|\s?/, ""))
		.filter((line) => /^\s*(public|protected|export|def |async def |func |pub |class |interface )/.test(line));

/** Declared names from a file's public surface — the identifier just before
 *  `(`/`{`/`=`/end on each declaration line. Used by rewrite.shrinking-overwrite
 *  to refuse a rewrite that silently drops API callers depend on. */
export const declarationNames = (content: string): string[] => {
	const names: string[] = [];
	for (const line of declarationLines(content)) {
		const head = line.replace(/[{=(].*$/, "");
		const ids = head.match(/[A-Za-z_][A-Za-z_0-9]*/g) ?? [];
		const name = [...ids].reverse().find((id) => !/^(public|protected|private|export|static|final|abstract|synchronized|native|default|async|def|func|pub|class|interface|enum|struct|record|const|let|var|return|new|extends|implements|void|throws)$/.test(id));
		if (name) names.push(name);
	}
	return names;
};

const publicDeclarations = (content: string): string => {
	const decls = declarationLines(content).slice(0, 15);
	return decls.join("\n") || "(none captured — the file was edited without a recorded read)";
};

export function callerBrokenRules(): RegisteredRule[] {
	/** First successful read content per path — the pre-edit API surface. */
	const firstReads = new Map<string, string>();
	/** Production paths this run wrote, in write order (plus basenames: javac
	 *  reports bare filenames, not workspace-relative paths). */
	const wrote = new Set<string>();
	const wroteBase = new Set<string>();
	const writeOrder: string[] = [];
	const fired = new Set<string>();
	let notes = 0;

	const state: HookRule<SteerContext["afterTool"]> = {
		id: "implementation.caller-broken.state",
		point: "afterTool",
		order: 8,
		decide: ({ call, ok, output }) => {
			if (!ok) return { kind: "allow" };
			if (READ_TOOLS.has(call.name)) {
				for (const p of pathsOf(call)) {
					if (!firstReads.has(p) && typeof output === "string") firstReads.set(p, output.slice(0, MAX_FIRST_READ));
				}
				return { kind: "allow" };
			}
			if (WRITE_ISH.has(call.name)) {
				for (const p of pathsOf(call)) {
					if (isProductionPath(p) && !wrote.has(p)) {
						wrote.add(p);
						wroteBase.add(basename(p));
						writeOrder.push(p);
					}
				}
			}
			return { kind: "allow" };
		},
	};

	const callerBroken: HookRule<SteerContext["afterTool"]> = {
		id: "implementation.caller-broken",
		point: "afterTool",
		order: 16,
		decide: ({ call, ok, output }) => {
			if (ok || notes >= MAX_NOTES || harnessRefusal(output)) return { kind: "allow" };
			const command = shellCommandOf(call);
			if (!SHELL_TOOLS.has(call.name) || !isVerificationCommand(command) || verificationExitCanBeMasked(command, output)) return { kind: "allow" };
			// Armed only when the run modified a file that existed before it —
			// an untouched-caller break means an existing API changed under it.
			const preExisting = writeOrder.filter((p) => firstReads.has(p));
			if (!preExisting.length) return { kind: "allow" };
			const lines = (output ?? "").split(/\r?\n/);
			for (const line of lines) {
				const thrown = UNREPORTED_EXCEPTION.exec(line)?.[1];
				if (!thrown && !SIGNATURE_MISMATCH.test(line)) continue;
				const caller = callerAt(line);
				if (!caller || wroteBase.has(caller)) continue;
				// The caller the run did not write broke — blame the edited file
				// whose stem the error names, else the most recent pre-existing edit.
				const edited = preExisting.find((p) => line.includes(stem(p))) ?? preExisting[preExisting.length - 1];
				const key = `${caller}|${edited}`;
				if (fired.has(key)) continue;
				fired.add(key);
				notes++;
				const decls = publicDeclarations(firstReads.get(edited) ?? "");
				if (thrown) {
					const simple = thrown.split(".").pop()!;
					return {
						kind: "note",
						text: `Your edit to ${edited} made a public method throw ${simple}, and ${caller} — code you did not change — does not handle it: ${line.trim()}. Callers define the public API, including its checked exceptions: handle ${simple} inside ${basename(edited)} (catch it there, or wrap it in an exception the callers already handle) rather than editing ${caller}, unless the request asks for an API change. Original public declarations of ${edited}: ${decls}`,
					};
				}
				return {
					kind: "note",
					text: `Your edit to ${edited} broke existing code you did not change: ${caller} — ${line.trim()}. Callers define the public API: restore the original signature instead of changing callers, unless the request explicitly asks for an API change. Original public declarations of ${edited}: ${decls}`,
				};
			}
			return { kind: "allow" };
		},
	};

	return [
		{ point: "afterTool", rule: state as HookRule<unknown> },
		{ point: "afterTool", rule: callerBroken as HookRule<unknown> },
	];
}
