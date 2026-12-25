/**
 * One row per shell call in a run: the command, how each segment was classified, what happened, and
 * what the capability table says about its build-tool goals. Pure over the session events (vscode-free),
 * so the eval ingest and any later audit read the same answer.
 *
 * `flags` are audit signals, not decisions:
 *  - `goal-not-in-table:<exe> <goal>` — a verify segment runs a build tool with a goal the capability table
 *    has never classified. Add an entry before trusting the classification.
 *  - `other-verify-tool:<exe>` — a verify segment runs an executable outside the Maven/Gradle/npm families.
 */
import type { SessionEvent } from "../core/contracts/events";
import { CAPABILITY_TABLE } from "../tools/capabilities";
import { analyzeShell } from "../tools/shellPlan";

export interface SegmentRoleRow {
	text: string;
	role: string;
}

export interface CommandRunRow {
	seq: number;
	callId: string;
	command: string;
	/** Roles as the classifier labelled them when the run happened. */
	roles: SegmentRoleRow[];
	/** Roles the current classifier gives the same command. */
	currentRoles: SegmentRoleRow[];
	/** True when the recorded and current roles differ: the classifier changed since the run. */
	roleDrift: boolean;
	outcome: "ok" | "refused" | "error";
	refusedBy?: string;
	isVerify: boolean;
	flags: string[];
}

const BUILD_FAMILIES = new Set(["mvn", "mvnw", "gradle", "gradlew", "npm"]);

/** Goal key the capability table uses for a build-tool segment: `test`, `surefire:test`, `run build`. */
function goalKeyOf(exe: string, args: string[]): string | undefined {
	const positional = args.filter((a) => !a.startsWith("-") && !a.includes("="));
	if (exe === "npm") return positional[0] === "run" ? `run ${positional[1] ?? ""}`.trim() : positional[0];
	return positional[0];
}

/** Audit flags for one verify segment. */
export function verifySegmentFlags(text: string): string[] {
	const tokens = text.trim().split(/\s+/).map((t) => t.replace(/^\.\//, ""));
	const exeIndex = tokens.findIndex((t) => BUILD_FAMILIES.has(t.toLowerCase()) || /^(pytest|cargo|go|tsc|make|cmake|javac|dotnet|bun|yarn|pnpm|npx|vitest|jest|eslint)$/.test(t.toLowerCase()));
	if (exeIndex < 0) return [];
	const exe = tokens[exeIndex]!.toLowerCase();
	// javac has no goal word: the table entry for `javac compile` audits every javac invocation.
	if (exe === "javac") return CAPABILITY_TABLE.some((entry) => entry.executable === "javac") ? [] : ["other-verify-tool:javac"];
	if (!BUILD_FAMILIES.has(exe)) return [`other-verify-tool:${exe}`];
	const family = exe === "mvnw" ? "mvn" : exe === "gradlew" ? "gradle" : exe;
	const goal = goalKeyOf(family, tokens.slice(exeIndex + 1));
	if (!goal) return [];
	const known = CAPABILITY_TABLE.some((entry) => entry.executable === family && entry.goal === goal);
	return known ? [] : [`goal-not-in-table:${family} ${goal}`];
}

/** `root` is the workspace the run used: scratch compiles outside it are classified against it, as they were
 *  when the run recorded them. Without it a probe compile into /tmp reads as a verification (drift with no
 *  change in the classifier). */
export function commandRunsOf(events: readonly SessionEvent[], root?: string): CommandRunRow[] {
	const finished = new Map<string, SessionEvent & { type: "tool.finished" }>();
	for (const e of events) if (e.type === "tool.finished") finished.set(e.callId, e as SessionEvent & { type: "tool.finished" });
	const rows: CommandRunRow[] = [];
	for (const e of events) {
		if (e.type !== "shell.plan") continue;
		const plan = e as unknown as { seq: number; callId: string; command: string; roles: { text: string; role: string }[] };
		const result = finished.get(plan.callId) as undefined | { ok: boolean; output?: string };
		const output = result?.output ?? "";
		const refusedBy = output.startsWith("Refused by ") ? output.slice("Refused by ".length).split(":")[0] : undefined;
		const outcome: CommandRunRow["outcome"] = refusedBy ? "refused" : result?.ok === false ? "error" : "ok";
		const roles = plan.roles.map((r) => ({ text: r.text, role: r.role }));
		const currentRoles = analyzeShell(plan.command, root).roles.map((r) => ({ text: r.text, role: r.role }));
		const verifySegments = currentRoles.filter((r) => r.role === "verify");
		const roleDrift = JSON.stringify(roles.map((r) => [r.text, r.role])) !== JSON.stringify(currentRoles.map((r) => [r.text, r.role]));
		rows.push({
			seq: plan.seq,
			callId: plan.callId,
			command: plan.command,
			roles,
			currentRoles,
			roleDrift,
			outcome,
			...(refusedBy ? { refusedBy } : {}),
			isVerify: verifySegments.length > 0,
			flags: verifySegments.flatMap((r) => verifySegmentFlags(r.text)),
		});
	}
	return rows;
}
