/**
 * Run-deliverable intent (vscode-free). Writable mode only means writes are
 * permitted; it does not mean the user asked for a repository change. The
 * planner is asked to classify the deliverable explicitly, and this heuristic
 * is the deterministic fallback when it omits the field or planning fails.
 */

export type RunIntent = "implementation" | "operation" | "answer";

export const RUN_INTENTS: readonly RunIntent[] = ["implementation", "operation", "answer"];

/** Eval-maintained lexical fallback. These are cues, not proof: mixed asks are
 *  resolved by priority in inferRunIntent, and planner-supplied intent wins. */
export const RUN_INTENT_CUES = {
	implementation: [
		"implement",
		"fix",
		"add",
		"support",
		"improve",
		"change",
		"update",
		"modify",
		"refactor",
		"write",
		"create",
		"remove",
		"delete",
		"wire",
		"integrate",
		"enable",
		"rework",
		"extend",
		"introduce",
		"patch",
	],
	operation: ["run", "execute", "test", "compile", "reproduce", "benchmark", "start", "launch", "deploy"],
	answer: [
		"explain",
		"analyze",
		"analyse",
		"review",
		"explore",
		"investigate",
		"map",
		"audit",
		"compare",
		"understand",
		"survey",
		"assess",
		"answer",
		"describe",
		"what",
		"how",
		"why",
		"where",
		"which",
		"find out",
		"look into",
	],
} as const;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const matcher = (cue: string): RegExp => new RegExp(`\\b${escapeRegExp(cue).replace(/\s+/g, "\\s+")}\\w*\\b`, "i");
const anyCue = (cues: readonly string[], text: string): boolean => cues.some((cue) => matcher(cue).test(text));

export function parseRunIntent(value: unknown): RunIntent | undefined {
	return typeof value === "string" && (RUN_INTENTS as readonly string[]).includes(value) ? (value as RunIntent) : undefined;
}

/** Fallback when the planner supplies no intent. Implementation outranks the
 *  others in mixed asks ("analyze then fix"); operation outranks answer because
 *  "run it and report" still requires execution. In writable mode an ambiguous
 *  ask conservatively remains implementation-shaped — the existing informed
 *  replan path is then the harness's defense against abandoned implementation. */
export function inferRunIntent(taskText: string, opts: { writable?: boolean } = {}): RunIntent {
	const text = taskText.trim();
	if (!text) return opts.writable === false ? "answer" : "implementation";
	if (anyCue(RUN_INTENT_CUES.implementation, text)) return "implementation";
	if (anyCue(RUN_INTENT_CUES.operation, text)) return "operation";
	if (anyCue(RUN_INTENT_CUES.answer, text) || /[?]\s*$/.test(text)) return "answer";
	return opts.writable === false ? "answer" : "implementation";
}
