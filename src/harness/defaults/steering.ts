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
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";
import { VERIFICATION_RULES } from "../tools/verificationRules";
import { classifyCallShape } from "../core/projections";
import { callIsReadOnly, LANGUAGE_INTEL_TOOLS, READ_ONLY_TOOL_NAMES, SHELL_TOOL_NAMES } from "../tools/readOnly";
import { activePlanId, openTasks, TASK_TOOL_NAMES, TASK_TOOL_SET, WRITE_ISH, type Ledger } from "../core/taskLedger";
import { callServesPlan, divergenceCount, isDivergenceCandidate } from "../core/divergence";
import { rewriteCheckpointRules } from "./rewriteCheckpoint";
import { checkpointRecoveryRules } from "./checkpointRecovery";
import { callerBrokenRules } from "./callerBroken";
import { doneCriteriaRules } from "./doneCriteria";
import type { ReferenceProbe } from "../core/policies/references";
import { symbolGroundingRules } from "./symbolGrounding";

export interface SteerContext {
	/** `readOnly[i]` marks call i as provably read-only — a read tool, or a shell
	 *  call (`run_command`/`start_process`) whose command classifies read-only.
	 *  Shell reads can't hide behind run_command this way. */
	beforeModel: { turn: number; ledger: Ledger; recentTurns: ReadonlyArray<{ calls: readonly string[]; readOnly?: readonly boolean[]; text?: string }> };
	beforeTool: { call: ToolCall; ledger: Ledger; outcomes: Readonly<Record<string, boolean>>; attachments?: readonly string[]; callShapes?: Readonly<Record<string, "write" | "command">>; turn?: number };
	afterTool: { call: ToolCall; ok: boolean; output?: string; ledger: Ledger; turn?: number; firstUserInput?: string };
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

/** The failure output being repaired, distilled to its error lines — shared
 *  with replanEvidence (the "last build failed" detail in the denial reason). */
export const failureSpecFrom = (output: string | undefined): string => {
	const lines = (output ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 8 && /error|fail|cannot find symbol|expected|ERR!|Tests run/i.test(line))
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


export function builtinRules(opts: { writable?: boolean; runId?: string; referenceProbe?: ReferenceProbe; workingFiles?: boolean } = {}): RegisteredRule[] {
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
			return { kind: "deny", reason: `Open work remains: ${open.join(", ")}.${detail} Finish it — if a task cannot be done in this run (e.g. it needs a write this mode forbids), say so plainly so the harness can mark it blocked.` };
		},
	};
	const stepGrounding: HookRule<SteerContext["beforeTool"]> = {
		id: "step.grounding",
		point: "beforeTool",
		order: 10,
		decide: ({ call, ledger, callShapes }) => {
			if (call.name !== TASK_TOOL_NAMES.stepUpdate) return { kind: "allow" };
			const input = (call.input ?? {}) as { taskId?: unknown; stepId?: unknown; status?: unknown; callIds?: unknown };
			if (input.status !== "done") return { kind: "allow" };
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
				if (/^(write_file|edit_file|append_file|insert_lines|file_editor)$/.test(signal0) || (!signal0 && verbs0.test(text0))) {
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
			const WRITE_TOOLS = /^(write_file|edit_file|append_file|insert_lines|file_editor)$/;
			const text = (step as { text?: string }).text ?? "";
			const implementationVerbs = /\b(implement|add|create|write|fix|build|modify|refactor|wire|scaffold|extend|introduce)\b/i;
			const needsWrite = WRITE_TOOLS.test(signalTool);
			const needsCommand = signalTool === "run_command" || signalTool === "start_process";
			const needsMutation = !signalTool && implementationVerbs.test(text);
			if (!needsWrite && !needsCommand && !needsMutation) return { kind: "allow" };
			const shapes = ids.map((id) => callShapes?.[id]).filter(Boolean);
			const hasWrite = shapes.includes("write");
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
	const verificationStarvation = (): RegisteredRule[] => {
		const STARVE_AT = 30;
		let ops = 0;
		let seenVerified = 0;
		const isShell = (call: ToolCall): boolean => SHELL_TOOLS.has(call.name);
		const shellCommand = (call: ToolCall): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");
		const mutating = (call: ToolCall): boolean =>
			classifyCallShape(call.name, call.input) === "write" || (isShell(call) && !callIsReadOnly(call.name, call.input));
		const starvingTasks = (ledger: Ledger): string[] =>
			openTasks(ledger).filter((id) => {
				const task = ledger.tasks[id];
				return !!task && task.origin !== "divergence" && task.acceptance.kind === "command" && !ledger.verified.includes(id);
			});
		const before: HookRule<SteerContext["beforeTool"]> = {
			id: "implementation.verify-starvation",
			point: "beforeTool",
			order: 13,
			decide: ({ call, ledger }) => {
				if (TASK_TOOL_SET.has(call.name) || !mutating(call)) return { kind: "allow" };
				const starving = starvingTasks(ledger);
				if (!starving.length || ops < STARVE_AT) return { kind: "allow" };
				// Verification commands stay open — they feed the repair loop; the
				// gate targets mutation, not measurement.
				if (isShell(call) && isVerificationCommand(shellCommand(call)) && !verificationExitCanBeMasked(shellCommand(call))) return { kind: "allow" };
				return {
					kind: "deny",
					reason: `${ops} changes have run while ${starving.join(", ")} still has no harness acceptance check — commands you run yourself do not count; only closing the task runs the real verifier. Close the task's open steps with their proving calls, then task_update it to done: the harness runs the acceptance command and reports the verdict. If it fails, repair from that output — do not keep mutating unverified.`,
				};
			},
		};
		const after: HookRule<SteerContext["afterTool"]> = {
			id: "implementation.verify-starvation.state",
			point: "afterTool",
			order: 13,
			decide: ({ call, ok, output, ledger }) => {
				const starving = starvingTasks(ledger);
				// Ops only accumulate while a command-acceptance task starves —
				// work under self-verifying (acceptance-none) tasks isn't starving.
				if (!starving.length) {
					ops = 0;
				} else {
					// A task landing in ledger.verified is real proof — reset.
					if (ledger.verified.length > seenVerified) ops = 0;
					seenVerified = ledger.verified.length;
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
	const divergenceCap: RegisteredRule | undefined = opts.runId
		? {
				point: "beforeTool",
				rule: {
					id: "board.divergence-cap",
					point: "beforeTool",
					order: 14,
					decide: ({ call, ledger }: SteerContext["beforeTool"]): HookDecision => {
						if (!isDivergenceCandidate(call)) return { kind: "allow" };
						const runId = opts.runId!;
						const episodes = divergenceCount(ledger, runId, activePlanId(ledger, runId));
						if (episodes < DIVERGENCE_CAP) return { kind: "allow" };
						if (callServesPlan(ledger, runId, call)) return { kind: "allow" };
						return {
							kind: "deny",
							reason: `This plan already has ${episodes} divergence episodes — the board has stopped describing the work being done. Replan with task_replace so the board covers what the run actually did (including the off-plan work), then continue. Calls that serve the current plan still run.`,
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
	const implementationVerification = (): RegisteredRule[] => {
		let owedSinceTurn: number | undefined;
		let failureRepairNotes = 0;
		let repairSinceTurn: number | undefined;
		// Bounded re-reads per failed-verification cycle: one was the measured cornering
		// failure (a weak model cannot extract a structural API repair from a single
		// re-read — refusals cornered it into board churn); unbounded is the v2 read
		// collapse. Three targeted reads per failure, reset when verification reruns.
		const MAX_REPAIR_READS = 3;
		let repairReads = 0;
		/** The failure output being repaired, distilled to its error lines. Behavioral
		 *  test failures are not self-localizing the way compile errors are — the edit
		 *  spec is the whole failure list, and once compression elides it the model
		 *  cannot see what it is repairing. Carrying the spec inside the refusals
		 *  themselves breaks the deadlock: the model is never more than one action
		 *  away from the spec, so re-reading the world is never necessary (measured
		 *  v8 endgame: 3 reads spent, edit refused blind, verification rerun refused
		 *  without an edit — a perfect standoff while the failure detail sat elided). */
		let lastFailureSpec = "";
		const shellCommand = (call: ToolCall): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");
		const isShell = (call: ToolCall): boolean => SHELL_TOOLS.has(call.name);
		const sourcePath = (call: ToolCall): string => String(((call.input ?? {}) as { path?: unknown }).path ?? "");
		const implementationFile = (path: string): boolean => VERIFICATION_RULES.implementationSourceExtensions.includes(path.split(".").pop()?.toLowerCase() ?? "");
		const harnessRefusal = (output: string | undefined): boolean => /^(Refused by|Blocked:)/.test(output ?? "");
		const normalizeTarget = (path: string): string => path.replace(/\\/g, "/").replace(/^\.\//, "");
		const targetMatches = (signalPath: string, actualPath: string): boolean => {
			const wanted = normalizeTarget(signalPath);
			const actual = normalizeTarget(actualPath);
			return actual === wanted || actual.endsWith(`/${wanted}`) || (!wanted.includes("/") && actual.split("/").pop() === wanted);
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
		const before: HookRule<SteerContext["beforeTool"]> = {
			id: "implementation.verify-before-reconstruction",
			point: "beforeTool",
			order: 11,
			decide: ({ call, turn, ledger }) => {
				const command = shellCommand(call);
				const verification = isShell(call) && isVerificationCommand(command);
				if (verification && verificationExitCanBeMasked(command)) {
					return { kind: "deny", reason: `This verification command can hide failure behind later shell control flow. Run compile/test as one failure-closed command (for example \`mvn test\` or \`npm test\`); use \`&&\` if a follow-up truly must run, or inspect output in a separate call.` };
				}
				// Language-intel tools are exempt from both vbr gates — their
				// output carries language-server facts the failure spec cannot
				// provide (Run 24b13b52: get_symbol_context was refused while
				// symbol-grounding notes told the model to call exactly that).
				if (LANGUAGE_INTEL_TOOLS.has(call.name)) return { kind: "allow" };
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
						return { kind: "deny", reason: `The current implementation compiles, so further helper-only polishing is not progress. Advance the board instead: next write-signaled step ${target.taskId}/${target.stepId}${aim} — "${target.text}". Make the smallest edit in that target now. If compilation broke, run the failing verification first and repair that error.` };
					}
				}
				if (owedSinceTurn !== undefined && isShell(call) && !verification && (turn ?? 0) !== owedSinceTurn) {
					return { kind: "deny", reason: `Source code has changed but has not been compiled or tested yet. Do not use shell mutation/inspection commands to bypass that feedback loop: run a failure-closed compile/test command now, then use its output as the next edit specification.${verifyHint(ledger)}` };
				}
				const reconstruction = callIsReadOnly(call.name, call.input) || call.name === "recall_context";
				if (verification && repairSinceTurn !== undefined && (turn ?? 0) !== repairSinceTurn) {
					const spec = lastFailureSpec ? ` The failure you are repairing: ${lastFailureSpec}` : "";
					return { kind: "deny", reason: `This verification already failed and no successful edit has landed since. Do not rerun it unchanged: make the smallest edit against the first compiler/test error first, then rerun the same command.${spec}` };
				}
				if (!verification && repairSinceTurn !== undefined && reconstruction && (turn ?? 0) !== repairSinceTurn && repairReads >= MAX_REPAIR_READS) {
					const spec = lastFailureSpec ? ` The failure you are repairing: ${lastFailureSpec}` : "";
					return { kind: "deny", reason: `The failed compile/test output is the edit specification, and you have already re-read context ${MAX_REPAIR_READS} times since it failed. Make the smallest edit against the first named error now — often one import, symbol, or brace — then rerun the same verification. Do not restart broad file reconstruction.${spec}` };
				}
				if (owedSinceTurn === undefined || verification) return { kind: "allow" };
				if (TASK_TOOL_SET.has(call.name) || classifyCallShape(call.name, call.input) === "write") return { kind: "allow" };
				if (!reconstruction) return { kind: "allow" };
				// Calls in the same response batch as the write were planned before
				// the harness could steer; enforcement starts on the next model turn.
				if ((turn ?? 0) === owedSinceTurn) return { kind: "allow" };
				return { kind: "deny", reason: `Source code has changed but has not been compiled or tested yet. Stop reconstructing context and run a failure-closed verification command for this project now.${verifyHint(ledger)} Treat its errors as the next edit specification; then reads are legitimate again.` };
			},
		};
		const after: HookRule<SteerContext["afterTool"]> = {
			id: "implementation.verify-before-reconstruction.state",
			point: "afterTool",
			order: 11,
			decide: ({ call, ok, turn, output, ledger }) => {
				if (ok && classifyCallShape(call.name, call.input) === "write" && implementationFile(sourcePath(call))) {
					owedSinceTurn = turn ?? 0;
					repairSinceTurn = undefined;
					repairReads = 0;
					lastFailureSpec = "";
					const written = normalizeTarget(sourcePath(call));
					implementationWritePaths.add(written);
					if (!integrationStarted && openWriteTargets(ledger).some((target) => target.path && targetMatches(target.path, written))) integrationStarted = true;
					return { kind: "allow" };
				}
				const command = shellCommand(call);
				const verifying = isShell(call) && isVerificationCommand(command) && !verificationExitCanBeMasked(command);
				if (verifying && !harnessRefusal(output)) {
					owedSinceTurn = undefined;
					if (!ok) {
						repairSinceTurn = turn ?? 0;
						repairReads = 0;
						lastFailureSpec = failureSpecFrom(output);
					} else {
						repairSinceTurn = undefined;
						repairReads = 0;
						lastFailureSpec = "";
					}
					requireBoardTarget = ok && !integrationStarted && implementationWritePaths.size > 0 && openWriteTargets(ledger).some((target) => target.path);
					return { kind: "allow" };
				}
				const reconstruction = callIsReadOnly(call.name, call.input) || call.name === "recall_context";
				if (ok && repairSinceTurn !== undefined && reconstruction && !LANGUAGE_INTEL_TOOLS.has(call.name) && (turn ?? 0) !== repairSinceTurn) repairReads++;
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
				if (!isShell(call) || !isVerificationCommand(command) || verificationExitCanBeMasked(command)) return { kind: "allow" };
				failureRepairNotes++;
				const first = (output ?? "")
					.split(/\r?\n/)
					.map((line) => line.trim())
					.find((line) => line.length > 0 && /\berror\b|\bfailed\b|cannot find symbol|expected|ERR!/i.test(line));
				const detail = first ? ` First error: ${first.slice(0, 240)}` : "";
				return {
					kind: "note",
					text: `Verification failed. Do not redesign or rewrite the whole implementation. Treat the compiler/test output as the edit specification: repair only the first named error with the smallest edit — often deleting or fixing the exact lines it names — then rerun the same verification. One error at a time.${detail}`,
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
				if (!isShell(call) || !isVerificationCommand(command) || verificationExitCanBeMasked(command) || harnessRefusal(output)) return { kind: "allow" };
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
				if (!ok || !isShell(call) || !isVerificationCommand(command) || verificationExitCanBeMasked(command)) return { kind: "allow" };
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
		return [
			{ point: "beforeTool", rule: before as HookRule<unknown> },
			{ point: "afterTool", rule: after as HookRule<unknown> },
			{ point: "afterTool", rule: failureRepair as HookRule<unknown> },
			{ point: "afterTool", rule: errorTrend as HookRule<unknown> },
			{ point: "afterTool", rule: verifySuccessNextStep as HookRule<unknown> },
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

	return [
		{ point: "onStop", rule: finishOpenWork as HookRule<unknown> },
		{ point: "beforeTool", rule: stepGrounding as HookRule<unknown> },
		{ point: "beforeTool", rule: binaryPlaceholder as HookRule<unknown> },
		...implementationVerification(),
		...symbolGroundingRules(),
		...verificationStarvation(),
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
