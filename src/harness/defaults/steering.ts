/**
 * Steering layer (vscode-free): ordered rules at the lifecycle points. The loop
 * asks the registry; no policy lives in the loop itself.
 *
 * Precedence across rules at one point: deny > ask > allow. Notes from every
 * rule are kept (they become durable steer.note events). A rule that throws
 * fails the step with its id in the reason.
 */

import type { HookPoint, HookRule, ToolCall } from "../core/contracts";
import type { SteeringPolicy } from "../core/policies/steering";
import { isReadOnlyCommand } from "../tools/shellReadOnly";
import { openTasks, TASK_TOOL_NAMES, TASK_TOOL_SET, type Ledger } from "../core/taskLedger";

export interface SteerContext {
	/** `readOnly[i]` marks call i as provably read-only — a read tool, or a shell
	 *  call (`run_command`/`start_process`) whose command classifies read-only.
	 *  Shell reads can't hide behind run_command this way. */
	beforeModel: { turn: number; ledger: Ledger; recentTurns: ReadonlyArray<{ calls: readonly string[]; readOnly?: readonly boolean[]; text?: string }> };
	beforeTool: { call: ToolCall; ledger: Ledger; outcomes: Readonly<Record<string, boolean>>; attachments?: readonly string[]; callShapes?: Readonly<Record<string, "write" | "command">> };
	afterTool: { call: ToolCall; ok: boolean; ledger: Ledger };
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

/** Read-only tools whose calls can be batched into one turn (mirrors the parallel-read set; kept local so this module stays dependency-free). */
const READ_TOOL_NAMES = new Set([
	"read_file",
	"read_files",
	"list_files",
	"search_files",
	"recall_context",
	"get_diagnostics",
	"search_symbols",
	"get_file_structure",
	"get_symbol_context",
	"get_call_hierarchy",
	"get_selection_context",
	"list_plans",
	"read_plan",
]);

/** Tools that gather context without changing anything — a turn made only of
 *  these is "exploration" for the wandering detector. */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([...READ_TOOL_NAMES, "explore_codebase", "log_slice"]);

/** Shell tools whose `command` input is classified read-only by isReadOnlyCommand. */
const SHELL_TOOLS = new Set(["run_command", "start_process"]);

/** True when a tool call is provably read-only: a read tool, or a shell call whose command classifies read-only. */
export const callIsReadOnly = (name: string, input: unknown): boolean =>
	READ_ONLY_TOOL_NAMES.has(name) || (SHELL_TOOLS.has(name) && isReadOnlyCommand(String((input as { command?: unknown })?.command ?? "")));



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


export function builtinRules(opts: { writable?: boolean; runId?: string } = {}): RegisteredRule[] {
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

	return [
		{ point: "onStop", rule: finishOpenWork as HookRule<unknown> },
		{ point: "beforeTool", rule: stepGrounding as HookRule<unknown> },
		{ point: "beforeTool", rule: listRepeat() as HookRule<unknown> },
		{ point: "beforeTool", rule: planDiscipline() as HookRule<unknown> },
	];
}

/** Today's built-in rules as the default SteeringPolicy. */
export const defaultSteeringPolicy: SteeringPolicy = {
	rules: (opts) => builtinRules(opts),
};
