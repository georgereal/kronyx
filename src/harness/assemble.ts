/**
 * Shared run assembly — the single home of the decisions that must never
 * diverge between the IDE, the cloud worker, and evals. Production bugs in
 * late 2025 traced to exactly that divergence: evals measured agentEngine's
 * wiring while users ran sessionController's, and the two assemblies made
 * different decisions about output reserves, system prompts, nudge semantics
 * and capability traits. Anything here is policy; anything environmental
 * (approval UX, stores, secrets, memory providers) is an injected seam.
 *
 * Reconciliation principles where the paths historically differed:
 *  - the output reserve is clamped to window/4 with a catalog-aware lookup —
 *    an unclamped reserve zeroes the input budget and 400s every request;
 *  - the system prompt is built one way: tool-conditional rules plus the
 *    harness suffix; memory and repo guides ride the user message (the
 *    retention matrix), never the system prompt;
 *  - conversational tasks never nudge writes and never force a board;
 *  - capability traits measurably adapt the run everywhere, not just the IDE.
 */

import type { ModelPort, ToolPort } from "./core/contracts";
import type { EventLog } from "./core/eventLog";
import type { HarnessBehavior } from "./core/behavior";
import { createModelAdapter, type TransportKind } from "./adapters";
import { compileBehaviorProfile, profileOutputReserve, resolveBehaviorProfile } from "./behaviors";
import { createHarnessToolPort } from "./tools/toolPort";
import { withBatchReads } from "./tools/batchReads";
import { withReadCache } from "./tools/readCache";
import { withExplore } from "./tools/explore";
import { singleEditorHidden } from "./tools/toolSurface";
import { FOCUSED_DEFER, withDeferred } from "./tools/deferredTools";
import { withRecall, type RecallScorer, type RunSearch } from "./tools/recall";
import { CommandVerifier } from "./defaults/verifier";
import { detectProjectCompileCommand } from "./tools/projectTest";
import { runJavaCheck, type JavaFinding } from "../languages/java/javaCheck";
import { classpathIndex } from "../languages/java/classpathFacts";
import { clearJvmClassOutputs, confirmJvmPass, purgeIdeStubClasses } from "../tools/staleBuild";
import { buildSystemPrompt } from "../agent/systemPrompt";
import { isConversationalTask } from "../agent/taskGuard";
import { READ_ONLY_HIDDEN, type ToolSet } from "../agent/toolSet";
import { WRITE_MODES } from "../agent/types";
import { clampOutputTokens } from "../context/budget/allocate";
import { DEFAULT_OUTPUT_RESERVE } from "../context/contracts/model";
import type { AgentMode, ProviderSettings } from "../agent/types";
import type { RunControl } from "./control/types";
import { resolveRuleModes, ruleSetHash, type RuleSetSource } from "./rules/ruleSet";
import { configureShellPatterns } from "./tools/shellPlan";

export interface AssemblySeams {
	/** Approval UX — the IDE prompts with diff cards; evals auto-allow or script decisions. */
	confirm: (name: string, input: unknown, callId?: string) => Promise<boolean>;
	/** Policy check ahead of execution — the pipeline verdict mapped to allow/ask/deny. */
	check: (name: string, input: unknown, callId?: string) => Promise<"allow" | "ask" | "deny">;
	/** Recall scoring + run-history search providers; absent means the tools degrade gracefully. */
	recallScorer?: RecallScorer;
	runSearch?: RunSearch;
	/** Shell execution backing the acceptance verifier. */
	shellExec: (command: string) => Promise<{ ok: boolean; output: string }>;
	/** Catalog lookup for models whose settings lack a window — the IDE resolves from
	 *  the provider profile cache; other hosts may not need it. */
	contextWindowForModel?: (modelId: string) => number | undefined;
	/** Wire-shape storage flags — host configuration, not assembly logic. */
	store: boolean;
	conversations: boolean;
	/** Measured capability traits for this model (board-mirrorer etc.) — empty means unmeasured. */
	traits?: () => Promise<string[]>;
	/** The host's environment descriptor for the system prompt. */
	environment?: Parameters<typeof buildSystemPrompt>[3];
	/** Skills index when the host offers one. */
	skills?: Parameters<typeof buildSystemPrompt>[4];
	/** The steering rule set source (local SQLite cache in the IDE, Mongo in the cloud). Absent = rules as coded. */
	ruleSets?: RuleSetSource;
}

export interface RunAssembly {
	model: ModelPort;
	behavior: HarnessBehavior;
	system: string;
	toolPort: ToolPort;
	verifier: CommandVerifier;
	/** Compile check run after Java edits (undefined when the project has no JVM build file). */
	postEditCheck?: () => Promise<{ ok: boolean; output: string; command?: string; purged?: number } | undefined>;
	javaCheck?: (files: readonly string[]) => Promise<JavaFinding[] | undefined>;
	hidden: Set<string>;
	nudgeWrites: boolean;
	plan: boolean;
	clampedMaxTokens: number | undefined;
	traits: string[];
	offered: Set<string> | undefined;
}

export async function assembleHarnessRun(args: {
	settings: ProviderSettings;
	transport: TransportKind;
	root: string;
	mode: AgentMode;
	task: string;
	log: EventLog;
	assembled: ToolSet;
	seams: AssemblySeams;
	/** Resumed runs don't re-plan — the board already exists. */
	resume?: boolean;
	/** Host/build facts echoed into durable run control (IDE extension build,
	 *  worker release, eval driver metadata). */
	provenance?: Partial<RunControl["provenance"]>;
}): Promise<RunAssembly> {
	const { settings, transport, root, mode, task, log, assembled, seams } = args;

	// Output-reserve clamp with catalog fallback. Settings objects often lack
	// contextWindow entirely — without the lookup the clamp silently never
	// engages, which is exactly how the production 400s survived two earlier fixes.
	// An unknown window clamps against the fallback the budget uses, never not at all.
	const window = settings.contextWindow ?? seams.contextWindowForModel?.(settings.modelId);
	// Always send a cap. With none, providers apply their own output default — gemini's
	// 65k reservation was refused per request (HTTP 402, weight_exceeds_budget) while the
	// same key served 8k requests. The reserve is the one the budget already assumes.
	// The active rule set is loaded first: its behavior profiles decide the run's profile (and its output reserve).
	// A missing or failing source leaves the bundled seed in charge.
	const ruleSet = await seams.ruleSets?.load().catch(() => undefined);
	const behaviorProfiles = ruleSet ? ruleSet.behaviorProfiles.map(compileBehaviorProfile) : undefined;
	// Shell recognisers are data too: the rule set's table, or the built-in one when the set carries none.
	configureShellPatterns(ruleSet?.shellPatterns);
	const profileReserve = profileOutputReserve({ providerId: settings.providerId, modelId: settings.modelId, profile: settings.profile, behaviorProfile: settings.behaviorProfile }, behaviorProfiles);
	const clampedMaxTokens = clampOutputTokens(settings.maxTokens ?? profileReserve ?? DEFAULT_OUTPUT_RESERVE, window);

	const model = createModelAdapter(transport, {
		providerId: settings.providerId,
		baseUrl: settings.baseUrl,
		apiKey: settings.apiKey,
		modelId: settings.modelId,
		maxOutputTokens: clampedMaxTokens,
		store: seams.store,
		conversations: seams.conversations,
		contextWindow: window,
		...(settings.wireCapture ? { captureWire: true } : {}),
	});

	const behavior = resolveBehaviorProfile({
		providerId: settings.providerId,
		modelId: settings.modelId,
		profile: settings.profile,
		...(settings.behaviorProfile ? { behaviorProfile: settings.behaviorProfile } : {}),
		...(behaviorProfiles ? { behaviorProfiles } : {}),
		contextWindow: window,
		contextWindowSource: settings.contextWindow !== undefined ? "settings" : "catalog",
		maxOutputTokens: clampedMaxTokens,
		capabilities: model.capabilities,
		...(settings.autonomy ? { autonomy: settings.autonomy } : {}),
		...(settings.contextScope ? { contextScope: settings.contextScope } : {}),
		...(settings.arm ? { arm: settings.arm } : {}),
		...(settings.autonomySource ? { autonomySource: settings.autonomySource } : {}),
		executionMode: settings.executionMode,
		...(args.provenance ? { provenance: args.provenance } : {}),
	});
	// Externally managed steering rules: the published set, scoped to this run. A missing or failing source leaves every rule as coded.
	if (ruleSet) {
		behavior.ruleSet = {
			id: ruleSet.id,
			version: ruleSet.version,
			hash: ruleSetHash(ruleSet),
			modes: resolveRuleModes(ruleSet, { profile: settings.profile, autonomy: behavior.control?.autonomy, model: settings.modelId }),
		};
	}
	// User-level enforcement override beats the profile default: negative-evidence
	// enforcement is a grey area (blocking investigation can be wrong), so the
	// user — not just the profile — gets a say. off/notes/enforce.
	const neLevel = (settings as { negativeEvidence?: string }).negativeEvidence;
	if (neLevel === "off" || neLevel === "notes" || neLevel === "enforce") behavior.negativeEvidenceLevel = neLevel;

	// update_progress is hidden on every harness run: the task board is the
	// progress display, so a parallel narrative channel is invention-prone by
	// construction. Plan/ask modes hide write tools on top.
	const hidden = new Set([
		"update_progress",
		...(mode === "plan" || mode === "ask" ? [...READ_ONLY_HIDDEN] : []),
		...singleEditorHidden(behavior.control?.toolAdaptation.singleEditor === true, [...assembled.available, ...assembled.tools.map((t) => t.name)]),
	]);

	const basePort = createHarnessToolPort({
		tools: assembled.tools,
		hidden,
		check: seams.check,
		confirm: seams.confirm,
	});
	const fullPort = withRecall(withExplore(withReadCache(withBatchReads(basePort)), model), log, seams.recallScorer, seams.runSearch);
	// Scaffolded tiers: rarely-used schemas stay out of every request but remain callable by name.
	const toolPort = behavior.control?.toolAdaptation.deferUnusedTools ? withDeferred(fullPort, FOCUSED_DEFER) : fullPort;

	// The prompt's tool-conditional rules must reflect what the harness actually
	// offers — the assembled set predates mode-hiding and harness-only exclusions.
	const offered = assembled.available ? new Set([...assembled.available].filter((n) => !hidden.has(n))) : undefined;
	const autonomyNote = behavior.control?.autonomy === "l3-autonomous"
		? "No task board is seeded for you: you own planning and board maintenance entirely. Create or replace the board yourself if a board helps; harness safety, permissions and audit bookkeeping still apply."
		: behavior.control?.autonomy === "l2-guided"
			? "You own the plan from the start: replace the bootstrap board with your informed plan as you learn, while the harness keeps bookkeeping and finish evidence honest."
			: "a task checklist is tracked for you — focus on the work.";
	const system =
		buildSystemPrompt(root, mode, "", seams.environment, seams.skills, offered) +
		`\n\nHarness notes: ${autonomyNote} Elided tool results are recovered with log_slice or recall_context; ` +
		"recall_context with scope 'runs' searches earlier runs in this and previous sessions.";

	// Acceptance commands need approval before they run — same gate as writes.
	const verifier = new CommandVerifier(async (command) =>
		(await seams.confirm("run_command", { command })) ? seams.shellExec(command) : { ok: false, output: "Acceptance command was not approved." },
	);

	// The compile check is the harness's own fact, not a model-chosen command: it runs the project's compile-only
	// target directly (no approval prompt, no verifier.result), and the loop reports only failures.
	const compileCommand = detectProjectCompileCommand(root);
	// The Java language server writes stub class files for sources with errors into target/; Maven then reports
	// "Nothing to compile" and passes. run_command purges those stubs before a build, so this check must too
	// (adv-nemotron-v2: the four writes whose compiles failed all left such a stub, and no build note followed).
	const postEditCheck = compileCommand
		? async () => {
				const purged = purgeIdeStubClasses(root).length;
				// Full rebuild: an incremental compile can report "up to date" on stale stubs (see clearJvmClassOutputs).
				clearJvmClassOutputs(root);
				const result = await seams.shellExec(compileCommand);
				if (!result.ok) return { ...result, command: compileCommand, purged };
				// A stub the language server wrote during the build means the pass skipped that source (confirmJvmPass).
				const confirmed = await confirmJvmPass(root, () => seams.shellExec(compileCommand));
				if (!confirmed.result) return { ...result, command: compileCommand, purged };
				const output = [confirmed.note, confirmed.stubErrors ? `[ERROR] COMPILATION ERROR (reported by the Java language server):\n${confirmed.stubErrors}` : "", confirmed.result.output].filter(Boolean).join("\n");
				return { ok: confirmed.result.ok, output, command: compileCommand, purged };
			}
		: undefined;

	// What the compiler API says about the Java files after an edit: a fact read locally, like the build above. A
	// dependency classpath that is slow to resolve only means a library's own types stay unresolved this time.
	const javaCheck = postEditCheck
		? async (files: readonly string[]) => {
				const index = await Promise.race([classpathIndex(root).catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), 5000).unref?.())]);
				return runJavaCheck(root, files, index?.classpath);
			}
		: undefined;

	const conversational = isConversationalTask(task);
	const traits = (await seams.traits?.().catch(() => [] as string[])) ?? [];

	return {
		model,
		behavior,
		system,
		toolPort,
		verifier,
		...(postEditCheck ? { postEditCheck } : {}),
		...(javaCheck ? { javaCheck } : {}),
		hidden,
		// Conversational tasks never nudge writes — a question is not an
		// implementation ask, and the finish challenge would heckle a correct answer.
		nudgeWrites: WRITE_MODES.has(mode) && !conversational,
		// Every real task gets a board, in every mode — in plan/ask mode the board
		// IS the deliverable. Resumed runs don't re-plan: the board already exists.
		plan: !conversational && !args.resume,
		clampedMaxTokens,
		traits,
		offered,
	};
}

/**
 * User-message context composition — repo guide + memory + run index, in the
 * IDE's exact order and shape. The user message (not the system prompt) is the
 * retention-matrix home of run-scoped context; evals must compose it the same
 * way or they measure a different prompt than production.
 */
export async function composeHarnessUserContext(args: {
	root: string;
	memory?: string;
	readFile?: (p: string) => Promise<string>;
}): Promise<{ context: string | undefined; notes: string[]; repoGuide: string }> {
	const notes: string[] = [];
	let repoGuide = "";
	try {
		const reader = args.readFile ?? (async (p: string) => (await import("node:fs/promises")).readFile(p, "utf8"));
		const guide = await reader((await import("node:path")).join(args.root, "AGENTS.md"));
		if (guide.trim()) {
			const capped = guide.slice(0, 8000);
			repoGuide = `Repository guide (AGENTS.md) — conventions, build/test commands and architecture. Read before exploring; prefer it over rediscovery.\n<agents-md>\n${capped}${guide.length > capped.length ? "\n[truncated]" : ""}\n</agents-md>`;
			notes.push(`Read AGENTS.md (${guide.length > 8000 ? "first 8k of " + guide.length + " chars" : guide.length + " chars"}) — repo guide is in this run's context.`);
		}
	} catch {
		/* no AGENTS.md — nothing injected */
	}
	const context = [repoGuide, args.memory].filter(Boolean).join("\n\n") || undefined;
	return { context, notes, repoGuide };
}
