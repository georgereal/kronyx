/**
 * What the harness asks for when it asks for a plan, and what it sends back once (vscode-free).
 *
 * Measured over the 21 recorded requirement-based nemotron plans (2026-12-27): 20 held exactly one task. The request showed
 * one example, "One task with this project's values", and the model returned what it was shown. No plan said what one part
 * needs from another, most of the output was shell commands the harness then rewrote, and in adv-v10-plan-r32 every task
 * waited on the first, which never closed.
 *
 * So the request asks for a short analysis first (it comes first in the call, so it is written before the tasks), one task
 * per building block, a reason for each dependency, and arguments instead of commands. The example is from another kind of
 * project on purpose: its shape can be copied, its content cannot.
 */
import type { TaskCreateInput } from "../core/taskLedger";

export interface PlanAnalysis {
	/** Existing code the work uses, and what it returns or prints. */
	reuse: string;
	/** The data or method several tasks use, and the task that makes it. */
	shared: string;
	/** What is most likely to go wrong, and how to see it early. */
	risk: string;
}

export const ANALYSIS_SCHEMA = {
	type: "object",
	description: "Written before the tasks, one or two sentences each, from the project facts.",
	properties: {
		reuse: { type: "string", description: "Existing code the work will call, and what it gives back: does it return data, or only print it?" },
		shared: { type: "string", description: "The one method the later tasks get their data from: its return type, name and parameters, its class, and the task that makes it. It returns the data, it does not print it." },
		risk: { type: "string", description: "The part most likely to go wrong, and the first small check that would show it." },
	},
	required: ["reuse", "shared", "risk"],
} as const;

/** A plan for a log tool: four tasks, two of which do not wait for each other. */
const EXAMPLE = {
	analysis: {
		reuse: "GzipReader.read(path) returns the lines of a .gz file as List<String>; nothing parses a line yet.",
		shared: "List<Entry> readLog(String path) in LogTool, made by t1. An Entry holds time, level and text; t2, t3 and t4 only read that list.",
		risk: "GzipReader may keep a trailing newline on each line, so t2 prints the first parsed entry before anything uses it.",
	},
	tasks: [
		{ id: "t1", title: "Parse a .log file into List<Entry>", covers: ["r1", "r3"], dependsOn: [], steps: [{ id: "s1", text: "Add class Entry and readLog(path) to the file LogTool; a line that does not parse is reported and skipped" }], checks: [{ kind: "run", args: "app.log", expect: ["12 entries"] }, { kind: "run", args: "broken.log", expect: ["broken.log", "line 4"] }] },
		{ id: "t2", title: "Read a .gz file into the same entries", covers: ["r2"], dependsOn: ["t1"], needs: "Entry and the line parser from t1", steps: [{ id: "s1", text: "Send the lines GzipReader returns through t1's line parser, in the file LogTool" }], checks: [{ kind: "run", args: "app.log.gz", expect: ["12 entries"] }] },
		{ id: "t3", title: "Filter by level", covers: ["r4"], dependsOn: ["t1"], needs: "List<Entry> from t1; not t2", steps: [{ id: "s1", text: "Read --level=X in LogTool.main and keep only the entries of that level" }], checks: [{ kind: "run", args: "app.log --level=error", expect: ["2 entries"] }] },
		{ id: "t4", title: "Tests for parsing and filtering", covers: ["r5"], dependsOn: ["t1", "t3"], needs: "readLog from t1 and the filter from t3", steps: [{ id: "s1", text: "Write the file LogToolTest: parses, skips a bad line, filters by level" }], checks: [{ kind: "test", file: "LogToolTest", name: "LogToolTest#filtersByLevel" }] },
	],
};

/** The first request for a plan. `run` is the command that starts the program, when the harness knows it. */
export function planRequest(run: string | undefined): string {
	return [
		"The project facts above were read for you, and they are current: do not read those files again. Your first call is the plan: one task_replace. Think it through in \"analysis\" first, then write the tasks from it.",
		"The tasks:",
		"- One task per building block: a part that can be written, run and seen working before the next one starts. A plan for several requirements has several tasks. One task covers one to three requirements that share the same code, and every requirement is covered by a task.",
		"- \"dependsOn\" lists only the tasks whose code this one calls or whose data it reads, and \"needs\" says what that is. Tasks that do not use each other do not wait for each other, so one that gets stuck does not stop the rest.",
		"- First comes the task that makes what the others share; the riskiest part comes early; tests come after the code they test.",
		"- A step names the file and the method it adds or changes. Where data comes from code that must stay unchanged, a step says how the new code gets it.",
		`- "checks" show the task works. ${run ? "For a run give only the program's arguments in \"args\" and the text its output must hold in \"expect\"; the harness adds the command that starts the program." : "For a run give the \"command\" and the text its output must hold in \"expect\"."} A test check names the file and the test.`,
		"The first task is done when its check passes and the program uses the method in \"shared\"; the tasks and their order then stand, so think the method through now.",
		`A plan for a different project, to show the shape (${run ? "yours has its own requirement ids, files and tasks" : "yours has its own requirement ids, files and tasks, and \"command\" in place of \"args\""}):`,
		JSON.stringify(EXAMPLE),
	].join("\n");
}

/** Words that start a remark about a run, not an argument of it. */
const REMARK = /^(?:with|without|is|are|and|when|using|where|which|should|must|gives|prints|exits|fails|but|so|because)$/i;
const BARE = /^[A-Za-z][A-Za-z'/-]*[.,]?$/;

/** Arguments without a remark after them. The shell passed "repos.csv with no options" on as four files and could not
 *  parse "repos.csv (no --format)": no code passes such a check (solar adv-focus-r14, r15, csv-adv-r18: 51 failures, one
 *  of them for 31 edits). Only a remark after a file, a number or a whole `--option=value` is taken off: a bare word
 *  after anything else can be an argument. */
export function withoutRemark(args: string): string {
	if (/[;&|"'`$\\]/.test(args)) return args;
	const said = args.replace(/\s+\([^()]*\)\s*$/, "").trim();
	const words = said.split(/\s+/);
	for (let i = 1; i < words.length - 1; i++) {
		if (!REMARK.test(words[i]!) || !/^(?:[\w./-]+\.\w+|\d+|--?[\w-]+=\S+)$/.test(words[i - 1]!)) continue;
		if (words.slice(i).every((w) => BARE.test(w))) return words.slice(0, i).join(" ");
	}
	return said;
}

/** Run checks given as the program's arguments, with the command that runs it filled in. A command that is there stays. */
export function withRunCommands(input: unknown, run: string | undefined): unknown {
	const o = input as { tasks?: unknown } | undefined;
	if (!run || !o || !Array.isArray(o.tasks)) return input;
	return {
		...o,
		tasks: o.tasks.map((t: unknown) => {
			const task = t as { checks?: unknown };
			if (!task || typeof task !== "object" || !Array.isArray(task.checks)) return t;
			return {
				...task,
				checks: task.checks.map((c: unknown) => {
					const check = c as { kind?: unknown; command?: unknown; args?: unknown };
					if (check?.kind !== "run") return c;
					if (typeof check.command === "string" && check.command.trim()) return check.command.startsWith(`${run} `) ? { ...check, command: `${run} ${withoutRemark(check.command.slice(run.length).trim())}`.trim() } : c;
					const args = Array.isArray(check.args) ? check.args.join(" ") : typeof check.args === "string" ? check.args.trim() : undefined;
					if (args === undefined) return c;
					const { args: _args, ...rest } = check;
					return { ...rest, command: `${run} ${withoutRemark(args)}`.trim() };
				}),
			};
		}),
	};
}

export function parseAnalysis(input: unknown): PlanAnalysis | undefined {
	const a = (input as { analysis?: unknown } | undefined)?.analysis as Record<string, unknown> | undefined;
	if (!a || typeof a !== "object") return undefined;
	const text = (k: string) => (typeof a[k] === "string" ? (a[k] as string).replace(/\s+/g, " ").trim() : "");
	const out = { reuse: text("reuse"), shared: text("shared"), risk: text("risk") };
	return out.reuse || out.shared || out.risk ? out : undefined;
}

/** From this many requirements on, one task for all of them leaves nothing to close until the end. */
const NEEDS_PARTS = 4;
/** More requirements than this in one task and it is not one building block. */
const MAX_COVERED = 3;

/** What to put right in a first plan, one sentence each. Sent back once: the harness repairs what is left. */
export function planProblems(o: {
	tasks: ReadonlyArray<Pick<TaskCreateInput, "id" | "covers" | "dependsOn" | "needs">>;
	analysis: PlanAnalysis | undefined;
	/** The request's requirements about what the program does and its tests, not about the build. */
	requirements: ReadonlyArray<{ id: string; text: string }>;
	/** The harness splits big tasks itself (stages.ts): their size is no reason to ask again. */
	staged?: boolean;
}): string[] {
	if (o.requirements.length < NEEDS_PARTS) return [];
	const ids = new Set(o.requirements.map((r) => r.id));
	const covered = (t: { covers?: string[] }) => (t.covers ?? []).filter((c) => ids.has(c));
	const problems: string[] = [];
	const big = o.tasks.filter((t) => covered(t).length > MAX_COVERED);
	if (o.staged) { /* one task per requirement is made from any plan */ }
	else if (o.tasks.length === 1) problems.push(`The plan is one task for ${o.requirements.length} requirements, so nothing can be finished before everything is. Split it into the parts that can be written and run one after another.`);
	else for (const t of big) problems.push(`${t.id} covers ${covered(t).join(", ")}: split it into the parts that can be written and run on their own.`);
	const missing = o.requirements.filter((r) => !o.tasks.some((t) => t.covers?.includes(r.id)));
	if (missing.length) problems.push(`No task covers ${missing.map((r) => r.id).join(", ")}.`);
	const known = new Set(o.tasks.map((t) => t.id));
	const unexplained = o.tasks.filter((t) => t.dependsOn.some((d) => known.has(d)) && !t.needs?.trim());
	if (unexplained.length) problems.push(`${unexplained.map((t) => t.id).join(", ")} ${unexplained.length === 1 ? "waits" : "wait"} for other tasks without saying what for: name the method or data it uses, or take the dependency out.`);
	const empty = (["reuse", "shared", "risk"] as const).filter((k) => !o.analysis?.[k]);
	// Asked for again only with something else to fix: a good set of tasks is not sent back for its prose.
	if (empty.length && problems.length) problems.push(`The analysis ${o.analysis ? `leaves out ${empty.join(" and ")}` : "(reuse, shared, risk) is missing"}: write it first, the tasks follow from it.`);
	return problems;
}

/** From how many requirements on a plan is asked which method its tasks share. */
export const SHARED_FROM = NEEDS_PARTS;

/** Asked once, of a plan that is otherwise taken, when SHARED is prose. The harness checks that the method exists and is
 *  used before the second task starts, so it has to have a name: the form asks for one, and none of the eleven recorded
 *  nemotron plans gave it (adv-focus-r20 to r23 among them). Only the line is asked for, since a whole plan written again
 *  can lose the good tasks it had. */
export const SHARED_ASKED = "Your plan is kept as it is. One line is missing: SHARED names no method.\nReply with that line only, one signature with its types and the class it is in, like this:\nSHARED: List<Entry> readLog(String path) in LogTool\nIt is the method that returns the data the later tasks work on. It is not the program's entry point, and it does not print. If the tasks share no data, reply: SHARED: none";

export const planReturned = (problems: readonly string[], text = false): string =>
	`Not on the board yet. The plan needs a second look:\n${problems.map((p) => `- ${p}`).join("\n")}\nSend the whole plan again with these changed: ${text ? "every task, in the same form" : "one task_replace"}.`;
