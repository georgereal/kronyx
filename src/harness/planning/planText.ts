/**
 * A plan as plain lines (vscode-free). The harness writes the task_replace call from it.
 *
 * Measured with plan-score on nemotron-3.5-lightning (2026-12-27, 10 plans, first plan request in JSON): 0 good. The ideas
 * were there; the JSON was not. Three plans had strings that broke the array, two left the array out, four left a check's
 * command out, and what a break left over was read as a plan of one task without its analysis. A model that cannot hold
 * four levels of brackets can still write "TASK 2: Drop repeated urls".
 */

export interface PlanTextOptions {
	/** The name the program is started by; what follows it in a check is its arguments. */
	program?: string;
	/** The harness can start the program itself, so a check gives only arguments. */
	args: boolean;
	/** Where a test class belongs. */
	testFile?(name: string): string | undefined;
}

export interface PlanInput {
	analysis: { reuse: string; shared: string; risk: string };
	tasks: Array<{ id: string; title: string; covers: string[]; dependsOn: string[]; needs?: string; steps: Array<{ id: string; text: string }>; checks: object[];
		/** Its checks say when it is complete, so there is no command to give; a task without one would be refused. */
		acceptance?: { kind: "none" } }>;
}

/** The example: another kind of project, so its shape can be copied and its content cannot. */
const EXAMPLE = `REUSE: GzipReader.read(path) returns the lines of a .gz file as List<String>. Nothing parses a line yet.
SHARED: List<Entry> readLog(String path) in LogTool, made by task 1. An Entry holds time, level and text. Tasks 2, 3 and 4 work on that list.
RISK: GzipReader may keep a newline at the end of each line. Print the first parsed entry before using the rest.

TASK 1: Parse a .log file into List<Entry>
COVERS: r1, r3
NEEDS: nothing
DO: Add class Entry and the method readLog(path) to LogTool. A line that does not parse is reported and skipped.
CHECK: app.log -> "12 entries"
CHECK: broken.log -> "broken.log" "line 4"

TASK 2: Read a .gz file into the same entries
COVERS: r2
NEEDS: task 1, for Entry and the line parser
DO: Send the lines from GzipReader through the line parser of task 1.
CHECK: app.log.gz -> "12 entries"

TASK 3: Filter by level
COVERS: r4
NEEDS: task 1, for List<Entry>
DO: Read --level=X in main and keep only the entries of that level.
CHECK: app.log --level=error -> "2 entries"
CHECK: app.log --level=nonsense -> fails "nonsense"

TASK 4: Tests for parsing and filtering
COVERS: r5
NEEDS: tasks 1 and 3, for readLog and the filter
DO: Write LogToolTest: parses a file, skips a bad line, filters by level.
TEST: LogToolTest.filtersByLevel`;

export function planTextRequest(args: boolean): string {
	return [
		"The project facts above were read for you, and they are current. Your first reply is the plan, as plain text in the form shown below. No code yet, no JSON, no tool call.",
		"",
		"First three lines about the code: REUSE (existing code the work will call, and whether it returns data or only prints it), SHARED (the one method the later tasks get their data from: its return type, name and parameters, the class it is in, and the task that makes it; it returns the data, it does not print it), RISK (the part most likely to go wrong, and the first small check that would show it).",
		"",
		"Then the tasks, one per building block: a part that can be written, run and seen working before the next one starts.",
		"- Several requirements make several tasks. One task covers one to three requirements that share the same code. Every requirement is covered by a task.",
		"- NEEDS names only the tasks whose code this one calls or whose data it reads, and says what that is. Tasks that do not use each other do not wait for each other, so one that gets stuck does not stop the rest.",
		"- First the task that makes what the others share. The riskiest part early. Tests after the code they test.",
		"- DO names the file and the method it adds or changes. Where data comes from code that must stay unchanged, say how the new code gets it.",
		`- CHECK is ${args ? "the program's arguments (the harness adds the command that starts it)" : "a command that runs the program"}, then ->, then text its output must hold, in quotes; "fails" first for any error exit, or "exit N" for a required status. TEST names a test class and method.`,
		"",
		"Write each field on its own line, as below. Stop after the last task: the harness reads the plan and starts the work. The first task is done when its check passes and the program uses the SHARED method; the tasks and their order then stand, so think the method through now.",
		"",
		"A plan for a different project, to show the form (yours has its own requirement ids, files and tasks):",
		"",
		EXAMPLE,
	].join("\n");
}

const FIELD = /^(reuse|shared|risk|covers?|needs|depends(?: on)?|do|steps?|checks?|tests?)\s*:\s*(.*)$/i;
const TASK = /^(?:task\s*#?\s*|t)(\d+)\s*(?:[:.)]|[-–—](?=\s)|(?=\[))\s*(.*)$/i;
const NOTHING = /^(?:(?:nothing|none|no(?: other)? tasks?|n\/?a|-|—)\b.*)?[.\s-]*$/i;
/** A numbered reference and what may join several: "1, 2 and 4", "2/3", "1-4". */
const REFS = /\b(?:tasks?|t)\s*#?(\d+(?:\s*(?:,|and|&|\+|\/|-|to)+\s*(?:and\s+)?(?:tasks?\s*#?|t)?\d+)*)/gi;

/** One line without the marks of a list, a heading or bold text, its hyphens plain. */
const plain = (line: string): string => line.replace(/\*\*|__/g, "").replace(/[\u2010\u2011\u2012]/g, "-").replace(/^[\s>#*•-]+(?=\S)/, "").replace(/^\d+[.)]\s+(?=task\b)/i, "").trim();
const unquote = (s: string): string => s.trim().replace(/^[`"'“]+|[`"'”]+$/g, "").trim();

/** Numbers in a list, with its ranges filled in: "1, 3-5" is 1, 3, 4, 5. */
function numbers(list: string): number[] {
	const out = new Set<number>();
	for (const m of list.matchAll(/(\d+)(?:\s*(?:-|–|to)\s*[a-z]*\s*#?(\d+))?/gi)) {
		const from = Number(m[1]);
		const to = m[2] ? Number(m[2]) : from;
		for (let n = from; n <= Math.min(to, from + 30); n++) out.add(n);
	}
	return [...out];
}
const named = (line: string): string[] => [...new Set([...line.matchAll(REFS)].flatMap((m) => numbers(m[1]!).map((n) => `t${n}`)))];
/** Requirement ids: "r1, r3", "r1-r6". */
const requirementIds = (line: string): string[] => [...new Set([...line.matchAll(/\br\d+(?:\s*(?:-|–|to)\s*r?\d+)?\b/gi)].flatMap((m) => numbers(m[0].replace(/r/gi, "")).map((n) => `r${n}`)))];

/** What a program is given: an option, or a file. */
const ARGUMENT = /^(?:--?[a-z][\w-]*(?:=\S+)?|[\w./-]*\w\.[a-z]\w{1,4})$/i;
/** The arguments at the end of a command that was written with its middle left out ("java … Main --top=3 a.csv"). */
function trailingArguments(command: string): string | undefined {
	const words = command.split(/\s+/).filter(Boolean);
	if (!words.length || ARGUMENT.test(words[0]!)) return command;
	let from = words.length;
	while (from > 0 && ARGUMENT.test(words[from - 1]!)) from--;
	return from < words.length ? words.slice(from).join(" ") : undefined;
}

function runCheck(text: string, o: PlanTextOptions): object | undefined {
	const at = /\s*(?:->|=>|→|⇒)\s*/.exec(text);
	if (!at) return undefined;
	let left = unquote(text.slice(0, at.index));
	if (o.args) {
		// The whole command where only its arguments were asked for: they follow the program's name.
		const name = o.program ? left.lastIndexOf(o.program) : -1;
		const args = name >= 0 ? left.slice(name + o.program!.length).replace(/`.*$/, "").trim() : trailingArguments(left);
		if (args === undefined) return undefined;
		left = args;
	}
	let right = text.slice(at.index + at[0].length).trim();
	const fails = /^(?:it )?fails\b[\s:,]*(?:with\s+)?/i.exec(right);
	if (fails) right = right.slice(fails[0].length);
	const status = /^exits?(?: with)?(?: code)?\s+(\d{1,3})\b[\s,:-]*/i.exec(right);
	if (status) right = right.slice(status[0].length);
	// "Processed 3 repos, total size ..." and "exit <code>" describe a line; the program does not print those dots.
	const quoted = [...right.matchAll(/"([^"]+)"|`([^`]+)`|“([^”]+)”/g)].map((m) => (m[1] ?? m[2] ?? m[3])!.trim()).filter((e) => e && !/\.\.\.|…|<\w[\w -]*>/.test(e));
	// Words without quotes are a description more often than output ("the rows in order"): a check on them could not pass.
	const expect = quoted.length ? quoted : right && !/["`“]/.test(right) && right.split(/\s+/).length <= 2 ? [unquote(right)] : [];
	if (!expect.length || (!left && !o.args)) return undefined;
	return { kind: "run", ...(o.args ? { args: left } : { command: left }), expect, ...(status ? { exitCode: Number(status[1]), exit: Number(status[1]) ? "nonzero" : "zero" } : fails ? { exit: "nonzero" } : {}) };
}

type Draft = PlanInput["tasks"][number];
/** A task that only runs what the harness runs by itself after every change ("Verify the build", "Final sanity check"). */
const ONLY_CHECKS = /^(?:verify|run|check|confirm|ensure|build and test|final)\b/i;
const WRITES = /\b(?:write|add|implement|create|rewrite|modify|edit|update|fix|extend|tests? for)\b/i;

/** The plan in a reply, or undefined when it names no task. A model that is not stopped often writes its plan again, whole
 *  or cut short: each time a task's number comes back a new version starts, and the fullest one is the plan. */
export function parsePlanText(text: string, o: PlanTextOptions): PlanInput | undefined {
	const analysis = { reuse: "", shared: "", risk: "" };
	const versions: Draft[][] = [[]];
	const needs = new Map<Draft, string>();
	// Where a line that opens no field goes on: a wrapped sentence, or the next item of a list under "DO:".
	let more: ((s: string, item: boolean) => void) | undefined;
	const lines = text.replace(/<think>[\s\S]*?<\/think>/g, "").split("\n").flatMap((raw) => {
		const line = plain(raw);
		// Fields on one line ("TASK 2: Merge the rows. NEEDS: task 1. CHECK: …") are fields all the same.
		return line.split(/\s+(?=(?:COVERS|NEEDS|DO|CHECK|TEST)\s*:)/).map((part) => ({ line: part.trim(), item: /^\s*(?:[-*•]|\d+[.)])\s/.test(raw) }));
	});
	for (const { line, item } of lines) {
		if (!line || /^```|^-{3,}$/.test(line)) continue;
		const head = TASK.exec(line);
		if (head) {
			const id = `t${head[1]}`;
			if (versions.at(-1)!.some((t) => t.id === id)) versions.push([]);
			// "[r1, r3] Extend main" and "Add the parser (covers r1, r2)" say what COVERS says.
			const tags = [...head[2]!.matchAll(/\[[^\]]*\br\d[^\]]*\]|\((?:covers\s+)?[^()]*\br\d[^()]*\)/gi)].map((m) => m[0]);
			const title = tags.reduce((t, tag) => t.replace(tag, " "), head[2]!).replace(/\s+/g, " ").replace(/[\s.:]+$/, "").trim();
			const task: Draft = { id, title: title || id, covers: requirementIds(tags.join(" ")), dependsOn: [], steps: [], checks: [] };
			versions.at(-1)!.push(task);
			more = undefined;
			continue;
		}
		const task = versions.at(-1)!.at(-1);
		const f = FIELD.exec(line);
		if (!f) {
			more?.(line, item);
			continue;
		}
		const key = f[1]!.toLowerCase();
		const value = f[2]!.trim();
		if (key === "reuse" || key === "shared" || key === "risk") {
			// Said again further down: the first is the one the tasks were written from.
			if (analysis[key]) { more = undefined; continue; }
			analysis[key] = value;
			more = (s) => { analysis[key] = `${analysis[key]} ${s}`.trim(); };
		} else if (!task) {
			more = undefined;
		} else if (/^cover/.test(key)) {
			const add = (s: string) => { task.covers = [...new Set([...task.covers, ...requirementIds(s)])]; };
			add(value);
			more = add;
		} else if (/^(?:needs|depends)/.test(key)) {
			needs.set(task, value);
			more = (s) => { needs.set(task, `${needs.get(task)} ${s}`.trim()); };
		} else if (/^(?:do|step)/.test(key)) {
			const add = (s: string, next: boolean) => {
				const last = task.steps.at(-1);
				if (last && !next) last.text = `${last.text} ${s}`.trim();
				else if (s) task.steps.push({ id: "", text: s.replace(/^\d+[.)]\s+/, "") });
			};
			add(value, true);
			more = add;
		} else if (/^check/.test(key)) {
			const add = (s: string) => { const c = runCheck(s, o); if (c) task.checks.push(c); };
			add(value);
			more = add;
		} else {
			const add = (s: string) => {
				for (const m of s.matchAll(/\b([A-Z]\w*)[.#](\w+)/g)) {
					const file = o.testFile?.(m[1]!);
					if (file) task.checks.push({ kind: "test", file, name: `${m[1]}#${m[2]}` });
				}
			};
			add(value);
			more = add;
		}
	}
	const worth = (v: Draft[]) => new Set(v.flatMap((t) => t.covers)).size * 10 + v.length * 3 + v.filter((t) => t.steps.length).length;
	let tasks = versions.reduce((best, v) => (worth(v) > worth(best) ? v : best));
	if (!tasks.length) return undefined;
	const real = tasks.filter((t) => !(ONLY_CHECKS.test(t.title) && !WRITES.test(`${t.title} ${t.steps.map((x) => x.text).join(" ")}`)));
	if (real.length) tasks = real;
	const byId = new Map(tasks.map((t) => [t.id, t] as const));
	for (const t of tasks) {
		const line = needs.get(t) ?? "";
		if (NOTHING.test(line) && !named(line).length) continue;
		for (const d of named(line)) if (d !== t.id && byId.has(d) && !waitsFor(byId, d, t.id)) t.dependsOn.push(d);
		const why = line.replace(REFS, " ").replace(/[^\p{L}\p{N}<>[\]]+/gu, " ").trim();
		if (t.dependsOn.length && why.length > 3) t.needs = line;
	}
	for (const t of tasks) t.steps = t.steps.map((x, n) => ({ id: `s${n + 1}`, text: x.text }));
	return { analysis, tasks };
}

/** A task cannot wait for one that waits for it. */
function waitsFor(byId: ReadonlyMap<string, { dependsOn: string[] }>, from: string, to: string, seen = new Set<string>()): boolean {
	if (from === to) return true;
	if (seen.has(from)) return false;
	seen.add(from);
	return byId.get(from)?.dependsOn.some((d) => waitsFor(byId, d, to, seen)) === true;
}

/** What the plan leaves for the reader to see, filled in from the request's own words: a requirement no task names goes to
 *  the task that describes it, and a task that writes tests waits for the code. Nothing is invented: a requirement no task
 *  describes stays uncovered. */
export function completePlan(plan: PlanInput, requirements: ReadonlyArray<{ id: string; text: string; tests: boolean }>, like: (requirement: string, text: string) => { shared: number; score: number }): PlanInput {
	const known = new Set(requirements.map((r) => r.id));
	const tasks = plan.tasks.map((t) => ({ ...t, covers: t.covers.filter((c) => known.has(c) || !/^r\d+$/.test(c)), dependsOn: [...t.dependsOn] }));
	const words = (t: Draft) => [t.title, ...t.steps.map((s) => s.text)].join(". ");
	const writesTests = (t: Draft) => /\btests?\b/i.test(t.title) && WRITES.test(words(t));
	const options = (s: string) => [...new Set(s.match(/--[a-z][\w-]*(?:=[a-z]\w*)?/gi) ?? [])];
	for (const r of requirements) {
		if (tasks.some((t) => t.covers.includes(r.id))) continue;
		const best = tasks
			.filter((t) => r.tests === writesTests(t))
			.map((t) => {
				const s = like(r.text, words(t));
				const title = like(r.text, t.title);
				const asked = options(r.text);
				const own = asked.filter((x) => words(t).includes(x)).length;
				return { t, fits: r.tests || (asked.length && own === asked.length) || (s.shared >= 3 && title.shared >= 1) || title.shared >= 2, score: s.shared + title.shared * 2 + own * 2 };
			})
			.filter((x) => x.fits)
			.sort((a, b) => b.score - a.score)[0];
		if (best) best.t.covers.push(r.id);
	}
	const tests = new Set(requirements.filter((r) => r.tests).map((r) => r.id));
	for (const t of tasks) {
		if (t.dependsOn.length || !writesTests(t) || !t.covers.some((c) => tests.has(c))) continue;
		t.dependsOn = tasks.filter((x) => x !== t && !writesTests(x)).map((x) => x.id);
		if (t.dependsOn.length) t.needs = "the code these tests test";
	}
	return { ...plan, tasks };
}
