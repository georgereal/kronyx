import { buildHints } from "../../languages";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as nodePath from "node:path";
import { isTestPath } from "../tools/requirementCheck";
import { changesRun } from "../tools/requirements";
/** Past this many lines, edits echo only the edited region — the file is readable only by reading. */
const LARGE_FILE_LINES = 400;
import { classpathFactsRule } from "./classpathFacts";
/**
 * Steering layer (vscode-free): ordered rules at the lifecycle points. The loop
 * asks the registry; no policy lives in the loop itself.
 *
 * Precedence across rules at one point: deny > ask > allow. Notes from every
 * rule are kept (they become durable steer.note events). A rule that throws
 * fails the step with its id in the reason.
 */

import type { HookPoint, HookRule, ToolCall } from "../core/contracts";
import type { HookDecision } from "../core/contracts/ports";
import type { SteeringPolicy } from "../core/policies/steering";
import { verificationExitCanBeMasked } from "../tools/verification";
import { isBehaviorFailure } from "../tools/failureKind";
import { VERIFICATION_RULES } from "../tools/verificationRules";
import { classifyCallShape } from "../core/projections";
import { shellWriteTargets } from "../core/canonical";
import { analyzeShell, isCheckCommand } from "../tools/shellPlan";
import { callIsReadOnly, LANGUAGE_INTEL_TOOLS, READ_ONLY_TOOL_NAMES, SHELL_TOOL_NAMES } from "../tools/readOnly";
import { activePlanId, describeOpenWork, openTasks, tasksOfRun, TASK_TOOL_NAMES, TASK_TOOL_SET, WRITE_ISH, type Ledger } from "../core/taskLedger";
import { callServesPlan, divergenceCount, isDivergenceCandidate } from "../core/divergence";
import { rewriteCheckpointRules } from "./rewriteCheckpoint";
import { checkpointRecoveryRules } from "./checkpointRecovery";
import { callerBrokenRules } from "./callerBroken";
import { doneCriteriaRules } from "./doneCriteria";
import type { ReferenceProbe } from "../core/policies/references";
import { symbolGroundingRules } from "./symbolGrounding";
import { scriptEditRules } from "./scriptEditNotes";
import { failureDigest } from "../../context/ingest/failureDigest";
import { classifyCompileErrors } from "../tools/compileErrorKind";
import { checkedExceptionRule } from "./checkedExceptions";
import { fixtureMappingRule } from "./fixtureMapping";

export interface SteerContext {
	/** `readOnly[i]` marks call i as provably read-only — a read tool, or a shell
	 *  call (`run_command`/`start_process`) whose command classifies read-only.
	 *  Shell reads can't hide behind run_command this way. */
	beforeModel: { turn: number; ledger: Ledger; recentTurns: ReadonlyArray<{ calls: readonly string[]; readOnly?: readonly boolean[]; text?: string }> };
	beforeTool: { call: ToolCall; ledger: Ledger; outcomes: Readonly<Record<string, boolean>>; /** The workspace observer's content hash for a path (disk, editor buffers, watcher events): null = missing, undefined = not observed. */ observedHash?: (path: string) => string | null | undefined; attachments?: readonly string[]; callShapes?: Readonly<Record<string, "write" | "command">>; /** Calls observed (workspace.changed) to have written files, whatever tool they were. */ observedWriteCalls?: ReadonlySet<string>; turn?: number; available?: ReadonlySet<string>; task?: string };
	/** `available`: tool names offered to the model this run (deferred tools excluded) — notes name only these. */
	afterTool: { call: ToolCall; ok: boolean; output?: string; ledger: Ledger; observedHash?: (path: string) => string | null | undefined; /** Files the workspace observer saw this call change (any tool, including shell scripts). */ observedWrites?: readonly string[]; turn?: number; firstUserInput?: string; available?: ReadonlySet<string>; /** Where a symbol is declared only in the run's own edits that never landed (it is the model's own code, not a library class). */ unappliedDeclaration?: (symbol: string) => { path: string; seq: number } | undefined };
	onStop: { ledger: Ledger };
	onError: { message: string; ledger: Ledger };
}

export type Verdict = { kind: "allow" } | { kind: "ask"; rule: string; question: string } | { kind: "deny"; rule: string; reason: string };

export interface SteerResult {
	verdict: Verdict;
	notes: Array<{ rule: string; text: string }>;
}

export class SteeringError extends Error {
	constructor(
		public readonly rule: string,
		cause: unknown,
	) {
		super(`steering rule ${rule} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
		this.name = "SteeringError";
	}
}

export interface RegisteredRule {
	point: HookPoint;
	rule: HookRule<unknown>;
}

export class SteeringRegistry {
	private rules: RegisteredRule[] = [];

	add(point: HookPoint, rule: HookRule<unknown>): () => void {
		if (this.rules.some((r) => r.rule.id === rule.id)) throw new Error(`steering rule ${rule.id} already registered`);
		const entry = { point, rule };
		this.rules.push(entry);
		this.rules.sort((a, b) => a.rule.order - b.rule.order || a.rule.id.localeCompare(b.rule.id));
		return () => {
			this.rules = this.rules.filter((r) => r !== entry);
		};
	}

	ids(point: HookPoint): string[] {
		return this.rules.filter((r) => r.point === point).map((r) => r.rule.id);
	}

	async run<P extends HookPoint>(point: P, ctx: SteerContext[P]): Promise<SteerResult> {
		let verdict: Verdict = { kind: "allow" };
		const notes: Array<{ rule: string; text: string }> = [];
		for (const { point: p, rule } of this.rules) {
			if (p !== point) continue;
			let decision;
			try {
				decision = await rule.decide(ctx);
			} catch (err) {
				throw new SteeringError(rule.id, err);
			}
			if (decision.kind === "note") notes.push({ rule: rule.id, text: decision.text });
			else if (decision.kind === "deny" && verdict.kind !== "deny") verdict = { kind: "deny", rule: rule.id, reason: decision.reason };
			else if (decision.kind === "ask" && verdict.kind === "allow") verdict = { kind: "ask", rule: rule.id, question: decision.question };
		}
		return { verdict, notes };
	}
}

/** Read-only call classification lives in tools/readOnly.ts (shared with the
 *  kernel's divergence tracking without a defaults↔core import cycle); these
 *  re-exports keep existing importers (loop.ts, report.ts) working. */
export { callIsReadOnly, READ_ONLY_TOOL_NAMES } from "../tools/readOnly";
const SHELL_TOOLS = SHELL_TOOL_NAMES;
/** Shell-tool exit banners and harness annotations — never a diagnosis. */
const EXIT_BANNER = /^(?:tool error:\s*exit\b|exit\s+-?\d+\s*$|\[harness:)/i;

/** The failure output being repaired, distilled to its error lines — shared
 *  with replanEvidence (the "last build failed" detail in the denial reason). */
export const failureSpecFrom = (output: string | undefined): string => {
	// The digest knows compiler/surefire shapes and never returns exit banners or
	// harness annotations (measured qwen 2m-r5: every repair note quoted "tool error:
	// exit 1" as the first error). The generic filter is the fallback for other tools.
	const digest = failureDigest(output ?? "", 8);
	const lines = digest.lines.length
		? [...digest.lines, ...(digest.totals ? [digest.totals] : [])]
		: (output ?? "")
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.length > 8 && !EXIT_BANNER.test(line) && /error|fail|cannot find symbol|expected|ERR!|Tests run/i.test(line))
				.slice(0, 8);
	const joined = lines.join(" | ");
	return joined.length > 700 ? `${joined.slice(0, 700)}…` : joined;
};

/**
 * list_files is positional: a call with the same path and recursive flag always
 * returns the same listing, and max_entries can't change a flat result — yet
 * models retry it with bigger limits after reading the root. The read cache
 * already dedupes reads silently; this rule additionally denies the repeat so
 * the model gets an explicit corrective instead of another identical listing.
 * A mutating call clears the memory since the filesystem may have changed.
 */
const listRepeat = (): HookRule<SteerContext["beforeTool"]> => {
	const seen = new Set<string>();
	return {
		id: "list.repeat",
		point: "beforeTool",
		order: 12,
		decide: ({ call }) => {
			// A mutating call may have changed the listings — re-listing is legitimate.
			if (!READ_ONLY_TOOL_NAMES.has(call.name) && !TASK_TOOL_SET.has(call.name)) {
				seen.clear();
				return { kind: "allow" };
			}
			if (call.name !== "list_files") return { kind: "allow" };
			const i = (call.input ?? {}) as { path?: unknown; recursive?: unknown };
			const key = `${typeof i.path === "string" && i.path ? i.path : "."}|${i.recursive === true}`;
			if (!seen.has(key)) {
				seen.add(key);
				return { kind: "allow" };
			}
			return {
				kind: "deny",
				reason: "You already listed this folder with these options — the result is unchanged. For more: pass recursive: true for the full tree, or a different path to drill into a folder. Otherwise move on to reading files.",
			};
		},
	};
};







/** Built-in rules, registered by the loop unless the caller supplies its own registry. `writable=false` (ask/plan) relaxes read-streak rules — reads are the whole job there. `runId` scopes board checks to this run's plan. */


/** A verification rerun narrowed to one test (`-Dtest=`, `--tests`, `-k`, `-run`, `--grep`, `-t`). */
function isSingleTestCommand(command: string): boolean {
	return /(?:-Dtest=|--tests[= ]|\s-k\s|\s-run\s|--grep[= ]|\s-t\s)/.test(command);
}

/** A shell read of the build's test reports, or of the files they name — diagnosis, not reconstruction. */
function readsSurefireReport(call: { name: string; input: unknown }): boolean {
	const command = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
	return /surefire-reports|target\/|build\/reports|\.pytest_cache|junit\.xml/.test(command) && !isCheckCommand(command);
}

/** A genuine change is a new file state, not a new tool call: these helpers compute the state an edit would produce. */
const stateHash = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 16);

/** The current text of a workspace file, or undefined when it cannot be read (no root, missing file). */
function readWorkspaceFile(root: string | undefined, rel: string): string | undefined {
	if (!root || !rel) return undefined;
	try {
		return readFileSync(nodePath.join(root, rel), "utf8");
	} catch {
		return undefined;
	}
}

/** Applies exact-match edits in order; undefined unless each old_text occurs exactly once (the tool's own rule). */
function applyExactEdits(text: string, edits: Array<{ old_text?: unknown; new_text?: unknown }>): string | undefined {
	let out = text;
	for (const e of edits) {
		if (typeof e.old_text !== "string" || e.old_text === "") return undefined;
		const parts = out.split(e.old_text);
		if (parts.length !== 2) return undefined;
		out = parts[0]! + (typeof e.new_text === "string" ? e.new_text : "") + parts[1]!;
	}
	return out;
}

/** The text an edit would leave in its file, or undefined when the harness cannot tell. */
function editedText(call: ToolCall, root: string | undefined): string | undefined {
	const input = (call.input ?? {}) as { path?: unknown; content?: unknown; edits?: unknown };
	if (typeof input.path !== "string") return undefined;
	if (call.name === "write_file" && typeof input.content === "string") return input.content;
	if (call.name === "edit_file" && Array.isArray(input.edits)) {
		const current = readWorkspaceFile(root, input.path);
		return current === undefined ? undefined : applyExactEdits(current, input.edits as Array<{ old_text?: unknown; new_text?: unknown }>);
	}
	return undefined;
}

/** The normalised error line that names a failure: digits and paths scrubbed, so the same error is the same signature. */
function failureSignature(output: string): string {
	const line = output.split(/\r?\n/).map((l) => l.trim()).find((l) => /error|failure|exception|expected/i.test(l) && !/^\[INFO\]/.test(l)) ?? output.slice(0, 120);
	return line.replace(/\d+/g, "#").replace(/\/[\w/.-]*\//g, "/").slice(0, 160);
}

/** True when a mutating call's target file (path or edit paths) is named in a failed verification's output. */
function namesRepairTarget(call: ToolCall, failureOutput: string): boolean {
	const input = (call.input ?? {}) as { path?: unknown; edits?: Array<{ path?: unknown }> };
	const paths = [input.path, ...(Array.isArray(input.edits) ? input.edits.map((e) => e?.path) : [])].filter((p): p is string => typeof p === "string" && p !== "");
	return paths.some((p) => failureOutput.includes(p.split("/").pop() ?? p));
}

export function builtinRules(opts: { writable?: boolean; runId?: string; referenceProbe?: ReferenceProbe; maskedVerifyExit?: "enforce" | "notes"; workingFiles?: boolean; scaffold?: boolean; boardControl?: boolean; specFiles?: readonly string[]; classpathFacts?: boolean; workspaceRoot?: string; repairLookupTurns?: number; buildPacing?: boolean } = {}): RegisteredRule[] {
	const finishOpenWork: HookRule<SteerContext["onStop"]> = {
		id: "finish.open-work",
		point: "onStop",
		order: 10,
		decide: ({ ledger }) => {
			// Divergence records are harness-managed — the model can't close them,
			// so they must never gate completion; an open one is honest state, not owed work.
			const open = openTasks(ledger, opts.runId).filter((id) => ledger.tasks[id]?.origin !== "divergence");
			if (!open.length) return { kind: "allow" };
			// Evidence-precise refusal: name the next open step and what closes it.
			// This is the model's own commitment read back with its evidence
			// requirement — bookkeeping, not direction. Small models stall in read
			// loops when the refusal is generic ("finish it" — finish WHAT?).
			const next = open
				.map((id) => ledger.tasks[id])
				.filter((t) => t)
				.flatMap((t) => (t!.steps ?? []).filter((st) => st.status !== "done" && st.status !== "failed" && st.status !== "blocked").map((st) => ({ task: t!, step: st })))[0];
			const detail = next
				? ` Next up: "${next.step.text}" — ${
						next.step.signal
							? `it closes on a ${next.step.signal.tool} call${next.step.signal.path ? ` (${next.step.signal.path})` : ""}${next.step.signal.tool === "run_command" ? "" : "; any matching evidence counts"}`
							: "it is analysis — do it and say so in your reply"
					}.`
				: "";
			return { kind: "deny", reason: `Open work remains:\n${describeOpenWork(ledger, opts.runId).join("\n")}\n${detail} Finish it — if a task cannot be done in this run (e.g. it needs a write this mode forbids), say so plainly so the harness can mark it blocked.` };
		},
	};
	const stepGrounding: HookRule<SteerContext["beforeTool"]> = {
		id: "step.grounding",
		point: "beforeTool",
		order: 10,
		decide: ({ call, ledger, callShapes, observedWriteCalls }) => {
			if (call.name !== TASK_TOOL_NAMES.stepUpdate) return { kind: "allow" };
			const input = (call.input ?? {}) as { taskId?: unknown; stepId?: unknown; status?: unknown; callIds?: unknown };
			if (input.status !== "done") return { kind: "allow" };
			// A step that is already done has its proof on the board; re-closing it is answered by the ledger
			// ("already done"), not by a grounding refusal that says no proof exists (csv-nemotron v17 seq 320–324).
			const doneStep = ledger.tasks[String(input.taskId)]?.steps?.find((s) => s.id === String(input.stepId));
			if (doneStep?.status === "done") return { kind: "allow" };
			const ids = Array.isArray(input.callIds) ? input.callIds.map(String) : [];
			if (!ids.length) {
				// The empty-window denial is where doom spirals are born: a bare
				// "do the work" leaves the model guessing what counts as work —
				// gemini read it as "any tool call" and stormed the board instead
				// of reading one file. Name the proof shape the step expects.
				const task0 = ledger.tasks[String(input.taskId)];
				const step0 = task0?.steps?.find((s) => s.id === String(input.stepId));
				const signal0 = (step0 as { signal?: { tool?: string } } | undefined)?.signal?.tool ?? "";
				const text0 = ((step0 as { text?: string } | undefined)?.text ?? "").slice(0, 80);
				const verbs0 = /\b(implement|add|create|write|fix|build|modify|refactor|wire|scaffold|extend|introduce)\b/i;
				let proof = "investigate first — read the relevant files or search the codebase; the read results are the proof, then mark the step done.";
				if (/^(write_file|edit_file|append_file|insert_lines|replace_lines|file_editor)$/.test(signal0) || (!signal0 && verbs0.test(text0))) {
					proof = "do the implementation — make the actual edits or run the build; write/run evidence is required, then mark the step done.";
				} else if (signal0 === "run_command" || signal0 === "start_process") {
					proof = `run the command this step names — its output is the proof, then mark the step done.`;
				}
				return { kind: "deny", reason: `No successful tool call has proven this step since it went in_progress. To close "${text0 || "this step"}": ${proof} The harness attaches the proving calls itself.` };
			}
			// Evidence-class discipline: reads prove investigation, never implementation.
			// Completion theater is closing implementation-shaped steps on a pile of
			// reads — the board greens while the workspace stays untouched. The step's
			// shape sets the bar: write-signaled needs a write, run-signaled needs an
			// execution, signal-free implementation verbs need mutation of either kind.
			// Analysis steps keep the any-evidence floor — that is what reads are for.
			if (opts.writable === false) return { kind: "allow" };
			const task = ledger.tasks[String(input.taskId)];
			const step = task?.steps?.find((s) => s.id === String(input.stepId));
			if (!step) return { kind: "allow" };
			const signalTool = (step as { signal?: { tool?: string } }).signal?.tool ?? "";
			const WRITE_TOOLS = /^(write_file|edit_file|append_file|insert_lines|replace_lines|file_editor)$/;
			const text = (step as { text?: string }).text ?? "";
			const implementationVerbs = /\b(implement|add|create|write|fix|build|modify|refactor|wire|scaffold|extend|introduce)\b/i;
			const needsWrite = WRITE_TOOLS.test(signalTool);
			const needsCommand = signalTool === "run_command" || signalTool === "start_process";
			// "build/test commands", "test suite", "build system" are noun phrases, not work verbs —
			// a signal-free investigation step like "Confirm build/test commands and POI APIs
			// available" must stay closable on read/API evidence (measured solar l0: inv2/s3 could
			// never close on get_type_api proof, and t1 waited on inv2 forever).
			const NOUN_COMPOUND = /\b(?:build|test)[\w/-]*\s+(?:commands?|system|files?|tools?|scripts?|artifacts?|outputs?|errors?|failures?|config(?:uration)?|pipeline|process|steps?|suite|reports?|results?|logs?)\b/gi;
			const needsMutation = !signalTool && implementationVerbs.test(text.replace(NOUN_COMPOUND, " "));
			if (!needsWrite && !needsCommand && !needsMutation) return { kind: "allow" };
			const shapes = ids.map((id) => callShapes?.[id]).filter(Boolean);
			const hasWrite = shapes.includes("write") || ids.some((id) => observedWriteCalls?.has(id));
			const hasCommand = shapes.includes("command");
			if (needsWrite && !hasWrite) {
				return { kind: "deny", reason: `This step closes on write evidence but its proof window is all reads — nothing was written. Do the edit, then close the step.` };
			}
			if (needsCommand && !hasCommand) {
				return { kind: "deny", reason: `This step closes on execution evidence but its proof window is all reads — nothing ran. Run the command, then close the step.` };
			}
			if (needsMutation && !hasWrite && !hasCommand) {
				return { kind: "deny", reason: `"${text.slice(0, 80)}" is implementation work but its proof window is all reads — nothing was written or executed. Reads prove investigation, never implementation. Do the work, then close the step. If the step is genuinely analysis, reword it so the evidence expectation matches.` };
			}
			return { kind: "allow" };
		},
	};

	// The harness is a bookkeeper, not a supervisor: the only rules are gates
	// that enforce the contract (finish what you started, ground what you close)
	// and exact-repeat protection. Nudges that presume to know better than the
	// model — batch scheduling, wander/converge/drift/offstep scoring — were
	// removed: they multiplied into unpredictable behavior and punished
	// legitimate exploration.
	/**
	 * Plan discipline: when the user's message carries attached context (the
	 * @-mention injection), the referenced documents are authoritative — the
	 * model already holds them. Surveying plan-space beyond them is the wild
	 * goose chase small models die in: list_plans shows every document ever
	 * saved, and the model starts reading unrelated history instead of working.
	 * Re-reading the attached file itself is always allowed (it may suspect
	 * staleness); the first governed call earns an advisory note, later ones
	 * are refused — graduated, never a dead end.
	 */
	const planDiscipline = (): HookRule<SteerContext["beforeTool"]> => {
		let warned = false;
		const PLAN_SPACE = new Set(["list_plans", "read_plan"]);
		const targetPath = (call: ToolCall): string => {
			const input = (call.input ?? {}) as { path?: unknown; slug?: unknown; name?: unknown };
			return String(input.path ?? input.slug ?? input.name ?? "");
		};
		const stem = (p: string) => p.split("/").pop()?.replace(/\.md$/, "") ?? p;
		return {
			id: "plan.discipline",
			point: "beforeTool",
			order: 12,
			decide: ({ call, attachments }) => {
				if (!attachments?.length) return { kind: "allow" };
				const isAttached = (target: string) => attachments.some((a) => a === target || (stem(a) !== "" && stem(target) === stem(a)));
				if (PLAN_SPACE.has(call.name)) {
					// read_plan of the attached document itself is redundant but permitted —
					// the model owns its verification choices. Everything else in
					// plan-space is governed while an attachment defines the ask.
					if (call.name === "read_plan" && isAttached(targetPath(call))) return { kind: "allow" };
				} else if (call.name === "read_file") {
					const target = targetPath(call);
					if (isAttached(target)) return { kind: "allow" };
					// Only plan documents are governed — reading ordinary files is work.
					if (!/^\.?\/?plans?\//.test(target.replace(/\\/g, "/")) && !target.startsWith("plans/")) return { kind: "allow" };
				} else {
					return { kind: "allow" };
				}
				if (!warned) {
					warned = true;
					const names = attachments.map((a) => `"${a}"`).join(", ");
					return { kind: "note", text: `The user's message already contains the complete content of ${names} — that is the document this ask refers to. Work from it directly; the other saved plans are unrelated earlier work. Re-read the attached file only if you suspect it changed.` };
				}
				return { kind: "deny", reason: `Off-task: the document this ask refers to is already in the user's message in full. Other plans and plan listings are unrelated earlier work — implement what the attached document describes.` };
			},
		};
	};

	/**
	 * Verification-starvation gate (PLAN-024 6.4): nano's measured failure —
	 * dozens of writes and shell runs, zero verifier.result events in the entire
	 * run. Every "pass" in its narrative was its own ad-hoc mvn call; the harness
	 * verifier never ran because the model never attempted task closure.
	 * Model-run commands don't count as proof — only a task_update→done attempt
	 * that reaches the acceptance check, or a task landing in ledger.verified,
	 * resets the count. Past K mutating ops while a command-acceptance task sits
	 * open and unverified, further mutation is refused until the model engages
	 * closure — the only path that runs the real verifier.
	 */
	const verificationStarvation = (workspaceRoot?: string): RegisteredRule[] => {
		const STARVE_AT = 30;
		let ops = 0;
		/** Files this run has mutated, by workspace-relative path: the candidates a failure can name. */
		const touched = new Set<string>();
		/** Per failure signature, the file states that already failed with it (a return to one is not progress). */
		const failedStates = new Map<string, Set<string>>();
		let failureKey = "";
		/** The output of the last failed verification that has not passed since: its error lines name the files a repair may touch. */
		let unrepairedFailure = "";
		let seenVerified = 0;
		const isShell = (call: ToolCall): boolean => SHELL_TOOLS.has(call.name);
		const shellCommand = (call: ToolCall): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");
		// A shell command is a change only when it writes a workspace file (redirect, tee, sed -i, script
		// writes). A program run, a grep or a masked check changes nothing: counting it as a change blocked
		// a plain `java … repos.csv` run as "30 changes have run" (csv-solar v17 seq 502).
		const mutating = (call: ToolCall): boolean =>
			classifyCallShape(call.name, call.input) === "write" || (isShell(call) && (shellWriteTargets(shellCommand(call)).length > 0 || analyzeShell(shellCommand(call), workspaceRoot).roles.some((r) => r.role === "write")));
		const starvingTasks = (ledger: Ledger): string[] =>
			openTasks(ledger).filter((id) => {
				const task = ledger.tasks[id];
				// Only started tasks: pending tasks have had no work done under them yet (measured
				// 2m-r1: "t1, t2, t3" blamed while t2/t3 were still pending).
				return !!task && task.status === "in_progress" && task.origin !== "divergence" && task.acceptance.kind === "command" && !ledger.verified.includes(id);
			});
		/** Verdicts recorded on starving tasks — a verifier.result (pass OR fail, harness- or
		 *  model-triggered) appends evidence, which is the engagement this gate waits for. */
		const verdictCount = (ledger: Ledger): number =>
			openTasks(ledger).reduce((n, id) => n + (ledger.tasks[id]?.evidence.length ?? 0), 0);
		let seenVerdicts = 0;
		const before: HookRule<SteerContext["beforeTool"]> = {
			id: "implementation.verify-starvation",
			point: "beforeTool",
			order: 13,
			decide: ({ call, ledger, observedHash }) => {
				// A masked verification is not a change, but it is the one call that must reach the refusal that says why it gives no verdict.
				const maskedCheck = isShell(call) && isCheckCommand(shellCommand(call), opts.workspaceRoot) && verificationExitCanBeMasked(shellCommand(call));
				if (TASK_TOOL_SET.has(call.name) || (!mutating(call) && !maskedCheck)) return { kind: "allow" };
				// Repairing the file the failing verification names is not "mutating unverified": the gate
				// refused the very edits that clear a known compile error (csv-solar-v13: seq 299, 312).
				if (unrepairedFailure && namesRepairTarget(call, unrepairedFailure)) {
					// A repair is genuine when it produces a file state the failing verification has not seen.
					// No change, or a return to a state that already failed with this error, is refused.
					const path = String(((call.input ?? {}) as { path?: unknown }).path ?? "");
					const next = editedText(call, workspaceRoot);
					if (next === undefined) return { kind: "allow" };
					const nextHash = stateHash(next);
					// The observer's hash includes unsaved editor buffers; disk is the fallback when it has not seen the file.
					const observed = observedHash?.(path);
					const currentHash = observed !== undefined ? observed ?? undefined : (() => { const t = readWorkspaceFile(workspaceRoot, path); return t === undefined ? undefined : stateHash(t); })();
					if (currentHash !== undefined && currentHash === nextHash) {
						// Say what the change is when the build's error tells it (r14 T14-T15: the same no-op edit twice,
						// while the line had one `)` too many).
						const hint = buildHints(unrepairedFailure, (p) => readWorkspaceFile(workspaceRoot, p)).find((h) => h.path === path || path.endsWith(h.path) || h.path.endsWith(path));
						return { kind: "deny", reason: `This edit leaves ${path} unchanged, so the failing verification would run the same code again. Change the code before rerunning it.${hint ? ` The error: ${hint.fix}` : ""}` };
					}
					if (failedStates.get(failureKey)?.has(nextHash)) {
						return { kind: "deny", reason: `This edit reproduces a state of ${path} that already failed with the same error (${failureKey}). Make a different change: the earlier version failed the same way.` };
					}
					return { kind: "allow" };
				}
				// A verdict landed since the last afterTool (the harness runs acceptance after the
				// call that triggered it) — that is the engagement this gate waits for.
				const verdicts = verdictCount(ledger);
				if (verdicts > seenVerdicts) {
					ops = 0;
					seenVerdicts = verdicts;
				}
				const starving = starvingTasks(ledger);
				if (!starving.length || ops < STARVE_AT) return { kind: "allow" };
				// Verification commands stay open — they feed the repair loop; the
				// gate targets mutation, not measurement.
				if (isShell(call) && isCheckCommand(shellCommand(call), opts.workspaceRoot) && !verificationExitCanBeMasked(shellCommand(call))) return { kind: "allow" };
				const starvingAcceptance = starving.map((id) => ledger.tasks[id]?.acceptance.kind === "command" ? `\`${(ledger.tasks[id]!.acceptance as { command: string }).command}\`` : id).join(", ");
				if (isShell(call) && isCheckCommand(shellCommand(call), opts.workspaceRoot)) {
					// Verification with a masked exit gives no verdict; say why, instead of the generic mutation refusal
					// (csv-solar v17 seq 511 was refused for a pipe while being told to run the acceptance command).
					return { kind: "deny", reason: `This check's exit status is hidden by the pipe or separator in its command, so it cannot show whether the work passes. Run the acceptance command without a pipe: ${starvingAcceptance}.` };
				}
				return {
					kind: "deny",
					reason: `${ops} changes have run while ${starving.join(", ")} still has no acceptance verdict. Run the acceptance command (${starving.map((id) => ledger.tasks[id]?.acceptance.kind === "command" ? `\`${(ledger.tasks[id]!.acceptance as { command: string }).command}\`` : id).join(", ")}) — when it passes the harness verifies and closes the task itself — or close the task with task_update. If it fails, repair from that output — do not keep mutating unverified.`,
				};
			},
		};
		const after: HookRule<SteerContext["afterTool"]> = {
			id: "implementation.verify-starvation.state",
			point: "afterTool",
			order: 13,
			decide: ({ call, ok, output, ledger, observedHash }) => {
				const pathArg = (call.input as { path?: unknown } | undefined)?.path;
				if (mutating(call) && typeof pathArg === "string" && pathArg !== "") touched.add(pathArg);
				if (isShell(call) && isCheckCommand(shellCommand(call), opts.workspaceRoot) && !verificationExitCanBeMasked(shellCommand(call))) {
					unrepairedFailure = ok ? "" : (output ?? "");
					if (ok) {
						failedStates.clear();
						failureKey = "";
					} else {
						// The state that just failed: every touched file the error names, as it is on disk now.
						failureKey = failureSignature(output ?? "");
						const seen = failedStates.get(failureKey) ?? new Set<string>();
						for (const p of touched) {
							if (!(output ?? "").includes(nodePath.basename(p))) continue;
							const observed = observedHash?.(p);
							if (observed) seen.add(observed);
							else if (observed === undefined) {
								const text = readWorkspaceFile(workspaceRoot, p);
								if (text !== undefined) seen.add(stateHash(text));
							}
						}
						failedStates.set(failureKey, seen);
					}
				}
				const starving = starvingTasks(ledger);
				// Ops only accumulate while a command-acceptance task starves —
				// work under self-verifying (acceptance-none) tasks isn't starving.
				if (!starving.length) {
					ops = 0;
				} else {
					// A task landing in ledger.verified is real proof — reset.
					if (ledger.verified.length > seenVerified) ops = 0;
					seenVerified = ledger.verified.length;
					const verdicts = verdictCount(ledger);
					if (verdicts > seenVerdicts) ops = 0;
					seenVerdicts = verdicts;
					// task_update→done that reached the acceptance check is engagement,
					// pass or fail: "Acceptance check failed" means the verifier ran.
					if (call.name === "task_update" && ok === false && /Acceptance check failed/.test(output ?? "")) ops = 0;
					if (ok && !TASK_TOOL_SET.has(call.name) && mutating(call)) ops++;
				}
				return { kind: "allow" };
			},
		};
		return [
			{ point: "beforeTool", rule: before as HookRule<unknown> },
			{ point: "afterTool", rule: after as HookRule<unknown> },
		];
	};

	/**
	 * Divergence cap (PLAN-024 6.5b): nano opened 7 divergence episodes that did
	 * literally all the real work while the plan's steps starved and
	 * cascade-blocked — the board stopped describing reality. Episodes are
	 * tagged with the planId active when they opened, so the cap counts per
	 * plan epoch: an honest task_replace re-licenses tracking. Past the cap,
	 * further off-plan write/run calls are refused until the model replans;
	 * on-plan calls (the same strict test the kernel's trackDivergence uses)
	 * always pass.
	 */
	const DIVERGENCE_CAP = 4;
	const sketchNoted = new Set<string>();
	const cappedNoted = new Set<string>();
	const divergenceCap: RegisteredRule | undefined = opts.runId && opts.scaffold !== false
		? {
				point: "beforeTool",
				rule: {
					id: "board.divergence-cap",
					point: "beforeTool",
					order: 14,
					decide: ({ call, ledger }: SteerContext["beforeTool"]): HookDecision => {
						if (!isDivergenceCandidate(call)) return { kind: "allow" };
						const runId = opts.runId!;
						const planId = activePlanId(ledger, runId);
						// A plan with no implementation (write-signaled) steps — the investigation sketch — cannot
						// describe writes, so writes are not "off-plan" against it. Measured 2026-12-17: the sketch
						// never greened, so no replan prompt came, and the cap refused 16 writes (turns 27-46).
						const implementsAnything = tasksOfRun(ledger, runId).some((id) => {
							const t = ledger.tasks[id];
							return !!t && t.planId === planId && t.origin !== "divergence" && t.status !== "stale" && t.steps.some((st) => !!st.signal && WRITE_ISH.has(st.signal.tool));
						});
						if (!implementsAnything) {
							if (sketchNoted.has(planId ?? "")) return { kind: "allow" };
							sketchNoted.add(planId ?? "");
							// Facts-first runs have no sketch: say what is true (nemotron adv-v8-r1 was told "it is still the investigation sketch").
							const live = tasksOfRun(ledger, runId).map((id) => ledger.tasks[id]).filter((t): t is NonNullable<typeof t> => !!t && t.origin !== "divergence" && t.status !== "stale");
							// A plan of implementation tasks whose steps name no file is the harness's bookkeeping gap, not the
							// model's: say nothing (nemotron adv-v10-plan-r9 was told "it is still the investigation sketch" about a
							// 10-task plan covering every requirement). A plan of reads alone still gets the note.
							if (live.some((t) => !/^inv\d+$/.test(t.id) && ((t.covers?.length ?? 0) > 0 || t.steps.some((st) => !st.signal)))) return { kind: "allow" };
							const anyLive = live.length > 0;
							return { kind: "note", text: anyLive
								? "Your changes are not on the board: it is still the investigation sketch, which has no implementation steps. Replace it with your implementation plan (one task_replace) so the work is tracked."
								: "Your changes are not on the board: there is no plan yet. Write your plan (one task_replace) so the work is tracked." };
						}
						const episodes = divergenceCount(ledger, runId, planId);
						if (episodes < DIVERGENCE_CAP) return { kind: "allow" };
						if (callServesPlan(ledger, runId, call)) return { kind: "allow" };
						// Advisory, never a refusal: the board gives direction, it does not gate the model's
						// own work. One note per plan epoch says the board has drifted; the call proceeds.
						if (cappedNoted.has(planId ?? "")) return { kind: "allow" };
						cappedNoted.add(planId ?? "");
						return {
							kind: "note",
							text: `This plan already has ${episodes} divergence episodes — the board no longer describes the work being done. Consider a task_replace so the board covers what the run actually did, including the off-plan work.`,
						};
					},
				},
			}
		: undefined;

	/**
	 * Implementation writes create a verification obligation. The first response
	 * batch may already contain both the write and its verification, so reads in
	 * that same turn are tolerated; from the next model turn onward, further
	 * reconstruction is refused until a failure-closed compile/test invocation
	 * runs. Even a failed verification clears the obligation — the compiler/test
	 * output is the feedback loop the edit needs.
	 */
	const implementationVerification = (pacing: { buildPacing: boolean } = { buildPacing: false }): RegisteredRule[] => {
		let owedSinceTurn: number | undefined;
		let failureRepairNotes = 0;
		let repairSinceTurn: number | undefined;
		// Bounded re-reads per failed-verification cycle: one was the measured cornering
		// failure (a weak model cannot extract a structural API repair from a single
		// re-read — refusals cornered it into board churn); unbounded is the v2 read
		// collapse. Three targeted reads per failure, reset when verification reruns.
		const MAX_REPAIR_READS = 3;
		// Read guidance is a note, never a refusal: each episode is named once, then reads proceed.
		const readNotes = new Set<string>();
		const readGuidance = (key: string, text: string): HookDecision => {
			if (readNotes.has(key)) return { kind: "allow" };
			readNotes.add(key);
			return { kind: "note", text };
		};
		let repairReads = 0;
		// Post-failure lookup budget, counted in decision turns and CUMULATIVE across the
		// failure streak: the failed output IS the edit spec, so reads/language-intel/recon
		// shell get a short bridge and then the next action must be an edit (or a board/user
		// exit). Measured (inkling l0-supervised): 12 turns of get_type_api/search_symbols/
		// ~/.m2 jar-grepping AFTER the classpath facts were already injected, zero edits, run
		// paused. Solar r4 showed the per-cycle version never bites: ~1 lookup per
		// write→fail cycle stays under any per-failure budget forever, so the same symbols
		// get re-looked-up once per rewrite. The streak ends only on a PASSING verification —
		// writes and new failures keep spending the same budget. Assertion (behavior)
		// failures are exempt — their evidence is runtime values the compiler never prints,
		// so diagnosis reads stay governed by the repairReads budget alone.
		const MAX_REPAIR_LOOKUP_TURNS = opts.repairLookupTurns ?? 5;
		let repairLookupTurns = 0;
		let lastRepairLookupTurn = -1_000;
		/** The failure output being repaired, distilled to its error lines. Behavioral
		 *  test failures are not self-localizing the way compile errors are — the edit
		 *  spec is the whole failure list, and once compression elides it the model
		 *  cannot see what it is repairing. Carrying the spec inside the refusals
		 *  themselves breaks the deadlock: the model is never more than one action
		 *  away from the spec, so re-reading the world is never necessary (measured
		 *  v8 endgame: 3 reads spent, edit refused blind, verification rerun refused
		 *  without an edit — a perfect standoff while the failure detail sat elided). */
		let lastFailureSpec = "";
		/** Line counts per file, from write contents and read/edit headers — large files stay readable. */
		const knownLines = new Map<string, number>();
		const shellCommand = (call: ToolCall): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");
		const isShell = (call: ToolCall): boolean => SHELL_TOOLS.has(call.name);
		const sourcePath = (call: ToolCall): string => String(((call.input ?? {}) as { path?: unknown }).path ?? "");
		const implementationFile = (path: string): boolean => VERIFICATION_RULES.implementationSourceExtensions.includes(path.split(".").pop()?.toLowerCase() ?? "");
		const harnessRefusal = (output: string | undefined): boolean => /^(Refused by|Blocked:)/.test(output ?? "");
		const isExpansionCall = (call: ToolCall): boolean =>
			call.name === "log_slice" || (call.name === "recall_context" && typeof ((call.input ?? {}) as { toolCallId?: unknown }).toolCallId === "string");
		const normalizeTarget = (path: string): string => path.replace(/\\/g, "/").replace(/^\.\//, "");
		// Lookup-shaped calls the repair budget rations — exactly the channels repairReads does
		// NOT cover: language-intel tools (exempt by design) and non-verification shell (recon the
		// strict read-only parser misses, e.g. unzip/jar inspection). Plain reads and read-only
		// shell stay under the repairReads budget; writes, verification, board tools, ask_user and
		// external research (use_tool/fetch_url) stay open as the exits.
		const isRepairLookup = (call: ToolCall): boolean =>
			LANGUAGE_INTEL_TOOLS.has(call.name) || (isShell(call) && !isCheckCommand(shellCommand(call), opts.workspaceRoot));
		const targetMatches = (signalPath: string, actualPath: string): boolean => {
			const wanted = normalizeTarget(signalPath);
			const actual = normalizeTarget(actualPath);
			// Same file name anywhere in the tree also matches — the same rule step signals use. Board paths
			// are often written before investigation and guessed wrong (measured 2026-12-16: the plan said
			// src/main/java/excel/ExcelReader.java, the file is .../com/threadestimator/ExcelReader.java, and
			// 11 edits to the right file were refused as "helper-only polishing").
			return actual === wanted || actual.endsWith(`/${wanted}`) || actual.split("/").pop()?.toLowerCase() === wanted.split("/").pop()?.toLowerCase();
		};
		const openWriteTargets = (ledger: Ledger): Array<{ taskId: string; stepId: string; text: string; path?: string }> => {
			const targets: Array<{ taskId: string; stepId: string; text: string; path?: string }> = [];
			for (const taskId of openTasks(ledger)) {
				const task = ledger.tasks[taskId];
				if (!task || task.origin === "divergence") continue;
				for (const step of task.steps) {
					if (step.status === "done" || step.status === "failed" || step.status === "blocked" || !step.signal || !WRITE_ISH.has(step.signal.tool)) continue;
					targets.push({ taskId, stepId: step.id, text: step.text, ...(step.signal?.path ? { path: step.signal.path } : {}) });
				}
			}
			return targets;
		};
		const nextWriteTarget = (ledger: Ledger): { taskId: string; stepId: string; text: string; path?: string } | undefined => openWriteTargets(ledger)[0];
		// The board's own acceptance command IS the verification spec — naming it
		// in refusals lets a weak model run the exact check the board demands
		// instead of guessing a build command (or stalling on reads).
		const verifyHint = (ledger: Ledger): string => {
			for (const taskId of openTasks(ledger)) {
				const acc = ledger.tasks[taskId]?.acceptance;
				if (acc?.kind === "command" && acc.command.trim()) return ` The board's acceptance command is \`${acc.command.trim()}\` — run it now.`;
			}
			return " Run one failure-closed compile/test command now (for example `mvn test` or `npm test`).";
		};
		// Integration-progress enforcement (eval-driven): a helper file is a legitimate
		// implementation start, but once implementation writes exist AND verification
		// passes, the helper compiles — further writes must land on the board's write
		// targets (the integration/test work) rather than polish the helper forever.
		// The gate never arms before the first write (baseline compiles are not
		// implementation evidence) and disarms permanently once any write has landed
		// on a board write target: integration has started, and post-integration repair
		// must be free to edit anywhere.
		const implementationWritePaths = new Set<string>();
		let integrationStarted = false;
		let requireBoardTarget = false;
		// The last failed verification was an assertion, not a compile error. Its values are not in the
		// compiler output, so the model may rerun one failing test and read the surefire reports to see them.
		let lastFailureBehavior = false;
		const before: HookRule<SteerContext["beforeTool"]> = {
			id: "implementation.verify-before-reconstruction",
			point: "beforeTool",
			order: 11,
			decide: ({ call, turn, ledger }) => {
				const command = shellCommand(call);
				// A check is a verify segment in the command, not the whole string: a probe that compiles and runs
				// a scratch program is not a rerun of the failed build (csv-solar v17 seq 197, 455).
				const verification = isShell(call) && analyzeShell(command, opts.workspaceRoot).roles.some((r) => r.role === "verify");
				if (verification && verificationExitCanBeMasked(command)) {
					// A note by default: the command runs and its masked exit counts as neither pass nor failure. Refusing
					// it gated diagnostic runs after a green build (nemotron adv-v10-plan-r21 T14: running the program on
					// two inputs with `;` between; tools.no-refusal-after-green). `enforce` keeps the refusal for a profile.
					if (opts.maskedVerifyExit !== "enforce") return { kind: "note", text: `This verification command can hide failure behind later shell control flow (${command.slice(0, 120)}). It ran; check its exit status before relying on a pass.` };
					return { kind: "deny", reason: `This verification command can hide failure behind later shell control flow. Run compile/test as one failure-closed command (for example \`mvn test\` or \`npm test\`); use \`&&\` if a follow-up truly must run, or inspect output in a separate call.` };
				}
				// Post-failure lookup budget — sits before the language-intel exemption because
				// get_type_api/search_symbols ARE the measured avoidance channel here (their facts
				// were already injected by classpath.facts/symbol-facts notes).
				if (repairSinceTurn !== undefined && !lastFailureBehavior && isRepairLookup(call)) {
					const t = turn ?? 0;
					if (t !== repairSinceTurn && t !== lastRepairLookupTurn) {
						repairLookupTurns++;
						lastRepairLookupTurn = t;
					}
					if (t !== repairSinceTurn && repairLookupTurns > MAX_REPAIR_LOOKUP_TURNS) {
						const spec = lastFailureSpec ? ` The failure you are repairing: ${lastFailureSpec}` : "";
						const guided = readGuidance(`lookup:${repairSinceTurn}`, `The failed verification output is the edit specification, and this failure streak has had ${MAX_REPAIR_LOOKUP_TURNS} lookup turns. Consider making the smallest edits against the named errors now (several in one edit_file call)${spec}, then rerun the same verification.`);
						if (guided.kind === "note") return guided;
					}
				}
				// Language-intel tools are exempt from both vbr gates — their
				// output carries language-server facts the failure spec cannot
				// provide (Run 24b13b52: get_symbol_context was refused while
				// symbol-grounding notes told the model to call exactly that).
				if (LANGUAGE_INTEL_TOOLS.has(call.name)) return { kind: "allow" };
				// Expansion of a result the model was shown in reduced form is the recovery contract
				// ("full detail is always recoverable"), never reconstruction. Measured (qwen 2m-r2):
				// log_slice of the failing test run refused here while the model said the failure
				// messages were missing from what it had.
				if (isExpansionCall(call)) return { kind: "allow" };
				// Test files are the specification. Reading one to write or fix tests is never
				// "reconstruction" (measured 2026-12-16: qwen refused twice reading ExcelReaderTest
				// while working its own "add formula tests" step).
				if (callIsReadOnly(call.name, call.input) && readPaths(call).some(isTestPath)) return { kind: "allow" };
				// A file grown past whole-file echoes (edits now return only the edited region) is one the
				// model can only see by reading — never refuse that as reconstruction (measured 2026-12-16:
				// ExcelReader.java at 495 lines, 12 refused reads, repair of code the model could not see).
				if (callIsReadOnly(call.name, call.input) && readPaths(call).some((p) => (knownLines.get(normalizeTarget(p)) ?? 0) > LARGE_FILE_LINES)) return { kind: "allow" };
				const input = (call.input ?? {}) as Record<string, unknown>;
				const emptyWholeFile = call.name === "write_file" && typeof input.content === "string" && input.content.trim().length === 0;
				if (emptyWholeFile && implementationFile(sourcePath(call))) {
					return { kind: "deny", reason: `An empty ${sourcePath(call)} source file is not implementation progress. Write the smallest real compiling skeleton or make a targeted edit instead — do not use placeholder files to satisfy the implementation gate.` };
				}
				if (requireBoardTarget && !integrationStarted && classifyCallShape(call.name, call.input) === "write") {
					const targets = openWriteTargets(ledger).filter((target) => target.path);
					const actual = sourcePath(call);
					if (targets.length > 0 && !targets.some((target) => targetMatches(target.path!, actual))) {
						const target = nextWriteTarget(ledger)!;
						const aim = target.path ? ` targets ${target.path}` : "";
						return { kind: "note", text: `This edit is not on the next write-signaled step. Helper-only polishing is not progress: that step is the better use of the change. Next write-signaled step ${target.taskId}/${target.stepId}${aim} — "${target.text}". This edit has not been built: run the verification before relying on it, and repair the first error it reports.` };
					}
				}
				if (owedSinceTurn !== undefined && isShell(call) && !verification && (turn ?? 0) !== owedSinceTurn) {
					return readGuidance(`shell:${owedSinceTurn}`, `Source code has changed but has not been compiled or tested yet. Run a failure-closed compile/test command soon, so its output can guide the next edit.${verifyHint(ledger)}`);
				}
				const reconstruction = callIsReadOnly(call.name, call.input) || call.name === "recall_context";
				if (lastFailureBehavior && isShell(call) && isSingleTestCommand(command) && (turn ?? 0) !== repairSinceTurn) return { kind: "allow" };
				if (lastFailureBehavior && reconstruction && readsSurefireReport(call)) return { kind: "allow" };
				if (verification && repairSinceTurn !== undefined && (turn ?? 0) !== repairSinceTurn) {
					const spec = lastFailureSpec ? ` The failure you are repairing: ${lastFailureSpec}` : "";
					return { kind: "deny", reason: `This verification already failed and no successful edit has landed since. Do not rerun it unchanged: make the smallest edits against the named compiler/test errors first (several in one edit_file call), then rerun the same command.${spec}` };
				}
				if (!verification && repairSinceTurn !== undefined && reconstruction && (turn ?? 0) !== repairSinceTurn && repairReads >= MAX_REPAIR_READS) {
					const spec = lastFailureSpec ? ` The failure you are repairing: ${lastFailureSpec}` : "";
					const guided = readGuidance(`repair:${repairSinceTurn}`, `The failed compile/test output is the edit specification, and you have re-read context ${MAX_REPAIR_READS} times since it failed. Consider making the smallest edits against the named errors now (several in one edit_file call)${spec}, then rerun the same verification.`);
					if (guided.kind === "note") return guided;
				}
				if (owedSinceTurn === undefined || verification) return { kind: "allow" };
				if (TASK_TOOL_SET.has(call.name) || classifyCallShape(call.name, call.input) === "write") return { kind: "allow" };
				if (!reconstruction) return { kind: "allow" };
				// Calls in the same response batch as the write were planned before
				// the harness could steer; enforcement starts on the next model turn.
				if ((turn ?? 0) === owedSinceTurn) return { kind: "allow" };
				return readGuidance(`owed:${owedSinceTurn}`, `Source code has changed but has not been compiled or tested yet. Reads are fine; run a failure-closed verification command soon so its output can guide the next edit.${verifyHint(ledger)}`);
			},
		};
		const after: HookRule<SteerContext["afterTool"]> = {
			id: "implementation.verify-before-reconstruction.state",
			point: "afterTool",
			order: 11,
			decide: ({ call, ok, turn, output, ledger, observedWrites }) => {
				// File sizes from the run's own evidence: write contents and "(lines a-b of N)" headers.
				if (ok) {
					const input = (call.input ?? {}) as { path?: unknown; content?: unknown };
					if (call.name === "write_file" && typeof input.path === "string" && typeof input.content === "string")
						knownLines.set(normalizeTarget(input.path), input.content.split("\n").length);
					for (const m of (output ?? "").matchAll(/(\S+\.\w+) \(lines \d+-\d+ of (\d+)\)/g)) knownLines.set(normalizeTarget(m[1]!), Number(m[2]));
				}
				// Build files change what compiles: editing one is a real change that re-arms verification, the same
				// as a source edit (measured 2026-12-17: pom.xml edits never counted, so every re-run and read was
				// refused as "no successful edit since the failure" — 47 refusals).
				// A write is a write whichever tool made it: a shell script that rewrites a source file (python3 heredoc,
				// sed -i through a variable path) is observed by the workspace observer even when its command text names
				// no file (adv-solar-v1 T44: a python edit landed, and the next five compiles were refused as "no
				// successful edit has landed since").
				const shapedWrite = ok && classifyCallShape(call.name, call.input) === "write" && (implementationFile(sourcePath(call)) || isBuildFile(sourcePath(call)) || changesRun(sourcePath(call)));
				const observedSources = ok ? (observedWrites ?? []).filter((p) => implementationFile(p) || isBuildFile(p) || changesRun(p)) : [];
				if (shapedWrite || observedSources.length > 0) {
					owedSinceTurn = turn ?? 0;
					repairSinceTurn = undefined;
					repairReads = 0;
					// repairLookupTurns deliberately NOT reset: the lookup budget is cumulative
					// across the failure streak (see MAX_REPAIR_LOOKUP_TURNS above).
					lastFailureSpec = "";
					// A build-file edit re-arms verification but is not implementation progress (it must not arm the
					// integration gate or count as the run's implementation writes).
					const writtenPaths = (shapedWrite ? [sourcePath(call)] : observedSources).filter(implementationFile).map(normalizeTarget);
					for (const written of writtenPaths) {
						implementationWritePaths.add(written);
						if (!integrationStarted && openWriteTargets(ledger).some((target) => target.path && targetMatches(target.path, written))) integrationStarted = true;
					}
					return { kind: "allow" };
				}
				const command = shellCommand(call);
				const verifying = isShell(call) && isCheckCommand(command, opts.workspaceRoot) && !verificationExitCanBeMasked(command, output);
				if (verifying && !harnessRefusal(output)) {
					owedSinceTurn = undefined;
					if (!ok) {
						repairSinceTurn = turn ?? 0;
						repairReads = 0;
						// repairLookupTurns deliberately NOT reset: cumulative across the
						// failure streak — only a passing verification (below) re-arms it.
						lastFailureSpec = failureSpecFrom(output);
						lastFailureBehavior = isBehaviorFailure(output ?? "");
					} else {
						repairSinceTurn = undefined;
						repairReads = 0;
						repairLookupTurns = 0;
						lastRepairLookupTurn = -1_000;
						lastFailureSpec = "";
						lastFailureBehavior = false;
					}
					requireBoardTarget = ok && !integrationStarted && implementationWritePaths.size > 0 && openWriteTargets(ledger).some((target) => target.path);
					return { kind: "allow" };
				}
				const reconstruction = callIsReadOnly(call.name, call.input) || call.name === "recall_context";
				if (ok && repairSinceTurn !== undefined && reconstruction && !LANGUAGE_INTEL_TOOLS.has(call.name) && (turn ?? 0) !== repairSinceTurn && !(lastFailureBehavior && readsSurefireReport(call))) repairReads++;
				return { kind: "allow" };
			},
		};
		const failureRepair: HookRule<SteerContext["afterTool"]> = {
			id: "implementation.verify-failure-repair",
			point: "afterTool",
			order: 12,
			decide: ({ call, ok, output }) => {
				if (ok || failureRepairNotes >= 3 || harnessRefusal(output)) return { kind: "allow" };
				const command = shellCommand(call);
				if (!isShell(call) || !isCheckCommand(command, opts.workspaceRoot) || verificationExitCanBeMasked(command, output)) return { kind: "allow" };
				failureRepairNotes++;
				const first =
					failureDigest(output ?? "", 1).lines[0]?.trim() ??
					(output ?? "")
						.split(/\r?\n/)
						.map((line) => line.trim())
						.find((line) => line.length > 0 && !EXIT_BANNER.test(line) && /\berror\b|\bfailed\b|cannot find symbol|expected|ERR!/i.test(line));
				const hint = classifyCompileErrors(output ?? "").find((e) => e.hint)?.hint;
				// The digest line carries the hint too; say it once, whole.
				const firstLine = hint && first ? first.replace(` — ${hint}`, "") : first;
				const detail = (firstLine ? ` First error: ${firstLine.slice(0, 240)}` : "") + (hint ? ` What it means: ${hint}` : "");
				return {
					kind: "note",
					text: `Verification failed. Do not redesign or rewrite the whole implementation. Treat the compiler/test output as the edit specification: repair the errors it names with the smallest edits — often deleting or fixing the exact lines it names; several listed compile errors go in one edit_file call (it takes several edits) — then rerun the same verification.${detail}`,
				};
			},
		};
		// Error-trend-aware escalation (PLAN-024 6.2): failureSpecFrom already distills
		// a failure to its error lines, but neither `after` nor `failureRepair` compare
		// consecutive failures to each other — a recurring identical failure (the repair
		// isn't engaging the cause) and a growing one (the repair made it worse) both
		// read as "just another failed verification." Nemotron's measured catastrophe
		// was exactly this: the same `cannot find symbol` errors recurred across dozens
		// of attempts while the model kept rewriting instead of narrowing in. This rule
		// is independent of `after`'s repair-read bookkeeping — it only compares the
		// failure spec/line-count across consecutive failed verifications.
		let trendPrevSpec = "";
		let trendPrevLineCount = 0;
		let trendStreak = 0;
		let trendNotes = 0;
		const MAX_TREND_NOTES = 4;
		const errorTrend: HookRule<SteerContext["afterTool"]> = {
			id: "implementation.error-trend",
			point: "afterTool",
			order: 12,
			decide: ({ call, ok, output }) => {
				const command = shellCommand(call);
				if (!isShell(call) || !isCheckCommand(command, opts.workspaceRoot) || verificationExitCanBeMasked(command, output) || harnessRefusal(output)) return { kind: "allow" };
				if (ok) {
					trendPrevSpec = "";
					trendPrevLineCount = 0;
					trendStreak = 0;
					return { kind: "allow" };
				}
				const spec = failureSpecFrom(output);
				const lineCount = spec ? spec.split(" | ").length : 0;
				const unchanged = !!spec && spec === trendPrevSpec;
				const priorLineCount = trendPrevLineCount;
				const growing = priorLineCount > 0 && lineCount > priorLineCount;
				trendStreak = unchanged ? trendStreak + 1 : 1;
				trendPrevSpec = spec;
				trendPrevLineCount = lineCount;
				if (trendNotes >= MAX_TREND_NOTES) return { kind: "allow" };
				if (unchanged && trendStreak >= 2) {
					trendNotes++;
					return {
						kind: "note",
						text: `This exact failure has now recurred ${trendStreak} times with no change — the last edit did not engage the actual cause. Stop re-running this command unchanged: make the smallest possible edit against only the first named error, touching nothing else, then rerun.`,
					};
				}
				if (growing) {
					trendNotes++;
					return {
						kind: "note",
						text: `This verification failure is larger than the previous one (${priorLineCount} → ${lineCount} distinct error lines) — the last edit made things worse, not better. Consider reverting the last change and reapplying a smaller, more targeted edit instead of continuing to build on a worsening state.`,
					};
				}
				return { kind: "allow" };
			},
		};
		const verifySuccessNextStep: HookRule<SteerContext["afterTool"]> = {
			id: "implementation.verify-success-next-step",
			point: "afterTool",
			order: 13,
			decide: ({ call, ok, ledger }) => {
				const command = shellCommand(call);
				if (!ok || !isShell(call) || !isCheckCommand(command, opts.workspaceRoot) || verificationExitCanBeMasked(command)) return { kind: "allow" };
				for (const taskId of openTasks(ledger)) {
					const task = ledger.tasks[taskId];
					if (!task || task.origin === "divergence") continue;
					const step = task.steps.find((candidate) => candidate.status !== "done" && candidate.status !== "failed" && candidate.status !== "blocked" && candidate.signal && WRITE_ISH.has(candidate.signal.tool));
					if (!step) continue;
					const target = step.signal?.path ? ` targeting ${step.signal.path}` : "";
					return { kind: "note", text: `Verification passed. Do not keep polishing the current file in isolation: advance the board now. The next write-signaled step is ${taskId}/${step.id}${target}: "${step.text}". Make the smallest integrating edit for that step, then run the tests/acceptance command.` };
				}
				return { kind: "allow" };
			},
		};
		// Continuous mode (self-managed board, capable models): the forced
		// recompile-before-further-reads gate is weak-model scaffolding — it
		// assumes the model cannot be trusted to sequence investigate→edit→verify
		// itself. The advisory notes (failure spec, worsening-error trend, "advance
		// the board" nudge) stay: they are informative, never denials.
		const gate: RegisteredRule[] =
			opts.scaffold === false
				? []
				: [
						{ point: "beforeTool", rule: before as HookRule<unknown> },
						{ point: "afterTool", rule: after as HookRule<unknown> },
					];
		// One change, then the build, then a decision (solar pacing). After a landed source edit the
		// next step is named explicitly: the build. A second edit to that same file before the build
		// is answered with a visible note that the build result is the input to the next decision.
		// Notes only, never refusals: the model still decides, the harness says what the next step is.
		// Files changed since the last build. Several edits, across files or regions, before one build
		// is normal work: the note names the batch and asks for the build when it is ready. Notes only.
		const buildOwed = new Set<string>();
		const normPath = (path: string): string => path.replace(/\\/g, "/").replace(/^\.\//, "");
		const buildPacing: HookRule<SteerContext["afterTool"]> = {
			id: "implementation.build-next-step",
			point: "afterTool",
			order: 15,
			decide: ({ call, ok, ledger }) => {
				const command = shellCommand(call);
				if (isShell(call) && isCheckCommand(command, opts.workspaceRoot)) {
					buildOwed.clear();
					return { kind: "allow" };
				}
				if (!ok || classifyCallShape(call.name, call.input) !== "write" || !implementationFile(sourcePath(call))) return { kind: "allow" };
				buildOwed.add(normPath(sourcePath(call)));
				const batch = [...buildOwed].join(", ");
				return { kind: "note", text: `Next step: build when your changes are ready. Changed since the last build: ${batch}. More edits are fine; build before you rely on any of them.${verifyHint(ledger)} Read the build result before deciding the next change.` };
			},
		};
		return [
			...gate,
			{ point: "afterTool", rule: failureRepair as HookRule<unknown> },
			{ point: "afterTool", rule: errorTrend as HookRule<unknown> },
			{ point: "afterTool", rule: checkedExceptionRule() as HookRule<unknown> },
			...(opts.workspaceRoot ? [{ point: "afterTool" as const, rule: fixtureMappingRule(opts.workspaceRoot) as HookRule<unknown> }] : []),
			{ point: "afterTool", rule: verifySuccessNextStep as HookRule<unknown> },
			// Solar-only pacing (the solar profile sets buildPacing): other models keep the normal flow.
			...(pacing.buildPacing ? [{ point: "afterTool" as const, rule: buildPacing as HookRule<unknown> }] : []),
		];
	};

	const binaryPlaceholder: HookRule<SteerContext["beforeTool"]> = {
		id: "write.binary-placeholder",
		point: "beforeTool",
		order: 98,
		decide: ({ call }) => {
			if (call.name !== "write_file" && call.name !== "append_file") return { kind: "allow" };
			const path = String(((call.input ?? {}) as { path?: unknown }).path ?? "");
			if (!/\.(xlsx|xlsm|xlsb|xls|docx|doc|pptx|pdf|png|jpe?g|gif|bmp|zip|jar|class|war|gz)$/i.test(path)) return { kind: "allow" };
			return {
				kind: "deny",
				reason: `${path} is a binary format and cannot be written as text — a text placeholder is not a valid fixture. Build it in the test itself (e.g. create the workbook programmatically in test setup and write it to a temp file), or use an existing fixture.`,
			};
		},
	};

	// Full-continuous (boardControl: false): the harness has no board control —
	// exclude finish.open-work and step.grounding. The model owns the board
	// entirely; these rules would otherwise block step updates and finish.
	const boardRules = opts.boardControl === false ? [] : [
		{ point: "onStop" as const, rule: finishOpenWork as HookRule<unknown> },
		{ point: "beforeTool" as const, rule: stepGrounding as HookRule<unknown> },
	];
	// Landed edits are facts: an edit that writes back text a landed edit already replaced is either
	// a deliberate revert or the model losing track of the file (R8: turn 84 re-sent the edit turn 83
	// had replaced, after the echo showed the newer text). Note it, never refuse it — the build decides.
	const landedEdits = new Map<string, Array<{ turn: number; oldText: string; newText: string }>>();
	const landedRecord: HookRule<SteerContext["afterTool"]> = {
		id: "edit.landed-record",
		point: "afterTool",
		order: 13,
		decide: ({ call, ok, turn }) => {
			if (!ok || call.name !== "edit_file") return { kind: "allow" };
			const input = (call.input ?? {}) as { path?: unknown; edits?: unknown };
			if (typeof input.path !== "string" || !Array.isArray(input.edits)) return { kind: "allow" };
			const key = input.path.replace(/\\/g, "/").replace(/^\.\//, "");
			const list = landedEdits.get(key) ?? [];
			for (const e of input.edits as Array<{ old_text?: unknown; new_text?: unknown }>) {
				if (typeof e?.old_text === "string" && typeof e?.new_text === "string" && e.old_text !== e.new_text) {
					list.push({ turn: turn ?? 0, oldText: e.old_text, newText: e.new_text });
				}
			}
			landedEdits.set(key, list.slice(-50));
			return { kind: "allow" };
		},
	};
	const revertsLandedEdit: HookRule<SteerContext["beforeTool"]> = {
		id: "edit.reverts-landed",
		point: "beforeTool",
		order: 14,
		decide: ({ call }) => {
			if (call.name !== "edit_file") return { kind: "allow" };
			const input = (call.input ?? {}) as { path?: unknown; edits?: unknown };
			if (typeof input.path !== "string" || !Array.isArray(input.edits)) return { kind: "allow" };
			const list = landedEdits.get(input.path.replace(/\\/g, "/").replace(/^\.\//, "")) ?? [];
			if (!list.length) return { kind: "allow" };
			for (const e of input.edits as Array<{ new_text?: unknown }>) {
				const restore = typeof e?.new_text === "string" ? e.new_text.trim() : "";
				if (restore.length < 20) continue;
				const hit = list.find((r) => r.oldText.trim() === restore);
				if (!hit) continue;
				const first = restore.split("\n").find((l) => l.trim().length > 0)?.trim().slice(0, 160) ?? "";
				return {
					kind: "note",
					text: `This edit writes back text your edit at turn ${hit.turn} replaced: "${first}". The file has your later version since then. If you meant to undo that change, run the build first to see which version compiles; otherwise change the lines the build names.`,
				};
			}
			return { kind: "allow" };
		},
	};
	return [
		...boardRules,
		{ point: "afterTool", rule: landedRecord as HookRule<unknown> },
		{ point: "beforeTool", rule: revertsLandedEdit as HookRule<unknown> },
		{ point: "beforeTool", rule: binaryPlaceholder as HookRule<unknown> },
		...implementationVerification({ buildPacing: opts.buildPacing === true }),
		...symbolGroundingRules({ workspaceRoot: opts.workspaceRoot }),
		// Script edits (edit_file with script): the change is only known after it runs, so these checks read the diff afterwards.
		...scriptEditRules({ workspaceRoot: opts.workspaceRoot }),
		...(opts.scaffold === false ? [] : verificationStarvation(opts.workspaceRoot)),
		...(divergenceCap ? [divergenceCap] : []),
		{ point: "beforeTool", rule: listRepeat() as HookRule<unknown> },
		{ point: "beforeTool", rule: planDiscipline() as HookRule<unknown> },
		// Shared, notes-level by default (PLAN-024 6.3) — originally solar-only
		// enforcement; profiles that measurably need the hard wall (solar) swap
		// in the enforce:true variant instead (see solarSteering.ts).
		...rewriteCheckpointRules({ enforce: false, workingFiles: opts.workingFiles }),
		// Edits that break untouched callers: signature-mismatch errors in files
		// the run never wrote get the callers-define-the-API note with the
		// original declarations. Default for every model.
		...callerBrokenRules(),
		// Green build + a forbidden identifier still in the production path:
		// the request's subtractive done-criterion, probed only when the host
		// can answer it. Default for every model.
		...doneCriteriaRules(opts),
		// Real dependency signatures from the classpath (tier-scoped: the matrix
		// turns this on for small-model tiers only). Needs a workspace to read.
		...(opts.classpathFacts && opts.workspaceRoot ? [{ point: "afterTool" as const, rule: classpathFactsRule(opts.workspaceRoot) as HookRule<unknown> }] : []),
	];
}

/** Today's built-in rules as the default SteeringPolicy. When the host supplies
 *  a CheckpointProvider (eval copies, throwaway checkouts), checkpoint-recovery
 *  rules join the set — opt-in, so production runs without the seam pay nothing. */
export const defaultSteeringPolicy: SteeringPolicy = {
	rules: (opts) => [
		...builtinRules(opts),
		...(opts.checkpoint ? checkpointRecoveryRules(opts.checkpoint) : []),
	],
};

/**
 * Continuous (self-managed board) mode: for models measured to self-sequence
 * reliably without a forced investigate→edit→verify gate (PLAN-025). Drops the
 * three rules that exist specifically to compensate for weak models that
 * won't otherwise stop reconstructing context or opening unbounded off-plan
 * work: `implementation.verify-before-reconstruction` (+ its state rule),
 * `implementation.verify-starvation` (+ its state rule), and
 * `board.divergence-cap`. Every advisory note (failure spec, worsening-error
 * trend, "advance the board" nudge) and every correctness/safety rule
 * (caller-broken, done-criteria, binary-placeholder, step-grounding, rewrite
 * checkpoint, symbol grounding, finish-open-work) stays — those are not
 * weak-model scaffolding, they hold for any model. */
export const continuousSteeringPolicy: SteeringPolicy = {
	rules: (opts) => [
		...builtinRules({ ...opts, scaffold: false }),
		...(opts.checkpoint ? checkpointRecoveryRules(opts.checkpoint) : []),
	],
};

/**
 * Full-continuous mode: the harness has NO board control. Like continuous, it
 * drops the weak-model enforcement gates (verify-before-reconstruction,
 * verify-starvation, divergence-cap), but additionally drops ALL board-management
 * rules: finish.open-work, step.grounding. The model owns the task board
 * entirely — no auto-close, no grounding refusals, no finish gates. Advisory
 * notes (failure spec, error trend, caller-broken, done-criteria, symbol
 * grounding, rewrite checkpoint) and safety rules (binary-placeholder, repeat
 * guard, plan discipline) stay. */
export const fullContinuousSteeringPolicy: SteeringPolicy = {
	rules: (opts) => [
		...builtinRules({ ...opts, scaffold: false, boardControl: false }),
		...(opts.checkpoint ? checkpointRecoveryRules(opts.checkpoint) : []),
	],
};

/** Tier-scoped options: the control matrix decides which optional rules a policy
 *  turns on, so the policy never sees a tier it was not resolved for. */
export function withRuleOptions(policy: SteeringPolicy, extra: Partial<Pick<Parameters<SteeringPolicy["rules"]>[0], "classpathFacts">>): SteeringPolicy {
	return { rules: (opts) => policy.rules({ ...opts, ...extra }) };
}

const BUILD_FILES = /(^|\/)(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|package\.json|tsconfig[\w.-]*\.json|Cargo\.toml|go\.mod|pyproject\.toml|requirements[\w.-]*\.txt|setup\.py|CMakeLists\.txt|Makefile|\.csproj)$/;
/** A build/dependency configuration file — editing it changes what compiles. */
export function isBuildFile(path: string): boolean {
	return BUILD_FILES.test(path.replace(/\\/g, "/"));
}

/** Paths a read call targets (read_file path, read_files files[].path). */
function readPaths(call: { input?: unknown }): string[] {
	const input = (call.input ?? {}) as { path?: unknown; files?: unknown };
	const files = Array.isArray(input.files) ? input.files.map((f) => (f as { path?: unknown })?.path) : [];
	return [input.path, ...files].filter((p): p is string => typeof p === "string");
}

/** The request names this file (by basename, as a whole token) — the user asked for it to change. */
export function requestNamesFile(task: string, file: string): boolean {
	const base = file.replace(/\\/g, "/").split("/").pop() ?? file;
	if (!base) return false;
	const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const mention = new RegExp(`(^|[^\\w./-])(?:[\\w./-]*/)?${escaped}(?![\\w-])`);
	// Only sentences that ask for the change: "do not modify X" names X to protect it.
	return task.split(/(?<=[.!?;])\s+|\n+/).some((sentence) => mention.test(sentence) && !/\b(do not|don't|dont|never|must not|mustn't|should not|shouldn't|without (?:changing|modifying|editing|touching)|leave)\b/i.test(sentence));
}
