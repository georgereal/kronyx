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
	tasks: Array<{ id: string; title: string; covers: string[]; dependsOn: string[]; needs?: string; steps: Array<{ id: string; text: string }>; checks: object[] }>;
}

/** The example: another kind of project, so its shape can be copied and its content cannot. */
const EXAMPLE = `REUSE: GzipReader.read(path) returns the lines of a .gz file as List<String>. Nothing parses a line yet.
SHARED: List<Entry> (time, level, text), made by task 1; tasks 2, 3 and 4 use it.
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
		"First three lines about the code: REUSE (existing code the work will call, and whether it returns data or only prints it), SHARED (the data or method several tasks use, and the task that makes it), RISK (the part most likely to go wrong, and the first small check that would show it).",
		"",
		"Then the tasks, one per building block: a part that can be written, run and seen working before the next one starts.",
		"- Several requirements make several tasks. One task covers one to three requirements that share the same code. Every requirement is covered by a task.",
		"- NEEDS names only the tasks whose code this one calls or whose data it reads, and says what that is. Tasks that do not use each other do not wait for each other, so one that gets stuck does not stop the rest.",
		"- First the task that makes what the others share. The riskiest part early. Tests after the code they test.",
		"- DO names the file and the method it adds or changes. Where data comes from code that must stay unchanged, say how the new code gets it.",
		`- CHECK is ${args ? "the program's arguments (the harness adds the command that starts it)" : "a command that runs the program"}, then ->, then text its output must hold, in quotes; "fails" first when it must exit with an error. TEST names a test class and method.`,
		"",
		"The plan can change later, when something turns out different.",
		"",
		"A plan for a different project, to show the form (yours has its own requirement ids, files and tasks):",
		"",
		EXAMPLE,
	].join("\n");
}

const FIELD = /^(reuse|shared|risk|covers?|needs|depends(?: on)?|do|steps?|checks?|tests?)\s*:\s*(.*)$/i;
const TASK = /^task\s*#?\s*(\d+)\s*(?:[:.)]|\s[-–—]\s)\s*(.*)$/i;
const NOTHING = /^(?:nothing|none|no(?: other)? tasks?|n\/?a|-|—)?[.\s]*$/i;

/** One line without the marks of a list, a heading or bold text. */
const plain = (line: string): string => line.replace(/\*\*|__/g, "").replace(/^[\s>#*•-]+(?=\S)/, "").replace(/^\d+[.)]\s+(?=task\b)/i, "").trim();
const unquote = (s: string): string => s.trim().replace(/^[`"'“]+|[`"'”]+$/g, "").trim();

/** The tasks a NEEDS line names: "task 1", "tasks 1, 2 and 4", "t3". */
function named(line: string): string[] {
	const out = new Set<string>();
	for (const m of line.matchAll(/\b(?:tasks?|t)\s*#?(\d+(?:\s*(?:,|and|&|\+)+\s*(?:and\s+)?(?:tasks?\s*#?|t)?\d+)*)/gi)) for (const n of m[1]!.match(/\d+/g)!) out.add(`t${n}`);
	return [...out];
}

function runCheck(text: string, o: PlanTextOptions): object | undefined {
	const at = /\s*(?:->|=>|→|⇒)\s*/.exec(text);
	if (!at) return undefined;
	let left = unquote(text.slice(0, at.index));
	// The whole command where only its arguments were asked for: they follow the program's name.
	const name = o.program ? left.lastIndexOf(o.program) : -1;
	if (o.args && name >= 0) left = left.slice(name + o.program!.length).trim();
	let right = text.slice(at.index + at[0].length).trim();
	const fails = /^(?:it )?fails\b[\s:,]*(?:with\s+)?/i.exec(right);
	if (fails) right = right.slice(fails[0].length);
	const quoted = [...right.matchAll(/"([^"]+)"|`([^`]+)`|“([^”]+)”/g)].map((m) => (m[1] ?? m[2] ?? m[3])!.trim()).filter(Boolean);
	// Words without quotes are a description more often than output ("the rows in order"): a check on them could not pass.
	const expect = quoted.length ? quoted : right && right.split(/\s+/).length <= 3 ? [unquote(right)] : [];
	if (!expect.length || (!left && !o.args)) return undefined;
	return { kind: "run", ...(o.args ? { args: left } : { command: left }), expect, ...(fails ? { exit: "nonzero" } : {}) };
}

/** Reads a plan written in the form of the request. Undefined when it names no task. */
export function parsePlanText(text: string, o: PlanTextOptions): PlanInput | undefined {
	const analysis = { reuse: "", shared: "", risk: "" };
	const tasks: PlanInput["tasks"] = [];
	const needs = new Map<string, string>();
	// Where a line that opens no field goes on: a wrapped sentence, or the next item of a list under "DO:".
	let more: ((s: string, item: boolean) => void) | undefined;
	for (const raw of text.replace(/<think>[\s\S]*?<\/think>/g, "").split("\n")) {
		const line = plain(raw);
		if (!line || /^```/.test(line)) continue;
		const head = TASK.exec(line);
		if (head) {
			const id = `t${head[1]}`;
			// The same task again: the model started its plan over, and the later one counts.
			if (tasks.some((t) => t.id === id)) {
				const from = tasks.findIndex((t) => t.id === id);
				for (const t of tasks.splice(from)) needs.delete(t.id);
			}
			const task = { id, title: head[2]!.trim() || id, covers: [], dependsOn: [], steps: [], checks: [] } as PlanInput["tasks"][number];
			tasks.push(task);
			more = undefined;
			continue;
		}
		const task = tasks.at(-1);
		const f = FIELD.exec(line);
		if (!f) {
			more?.(line, /^\s*(?:[-*•]|\d+[.)])\s/.test(raw));
			continue;
		}
		const key = f[1]!.toLowerCase();
		const value = f[2]!.trim();
		if (key === "reuse" || key === "shared" || key === "risk") {
			analysis[key] = value;
			more = (s) => { analysis[key] = `${analysis[key]} ${s}`.trim(); };
		} else if (!task) {
			more = undefined;
		} else if (/^cover/.test(key)) {
			const add = (s: string) => { for (const r of s.match(/\br\d+\b/gi) ?? []) if (!task.covers.includes(r.toLowerCase())) task.covers.push(r.toLowerCase()); };
			add(value);
			more = add;
		} else if (/^(?:needs|depends)/.test(key)) {
			needs.set(task.id, value);
			more = (s) => { needs.set(task.id, `${needs.get(task.id)} ${s}`.trim()); };
		} else if (/^(?:do|step)/.test(key)) {
			const add = (s: string, item: boolean) => {
				const last = task.steps.at(-1);
				if (last && !item) last.text = `${last.text} ${s}`.trim();
				else if (s) task.steps.push({ id: `s${task.steps.length + 1}`, text: s.replace(/^\d+[.)]\s+/, "") });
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
	if (!tasks.length) return undefined;
	const byId = new Map(tasks.map((t) => [t.id, t] as const));
	for (const t of tasks) {
		const line = needs.get(t.id) ?? "";
		if (NOTHING.test(line)) continue;
		// A task cannot wait for one that waits for it: the later mention goes.
		const reaches = (from: string, to: string, seen = new Set<string>()): boolean => from === to || (!seen.has(from) && (seen.add(from), byId.get(from)?.dependsOn.some((d) => reaches(d, to, seen)) === true));
		for (const d of named(line)) if (d !== t.id && byId.has(d) && !reaches(d, t.id)) t.dependsOn.push(d);
		const why = line.replace(/\b(?:tasks?|t)\s*#?\d+(?:\s*(?:,|and|&|\+)+\s*(?:and\s+)?(?:tasks?\s*#?|t)?\d+)*/gi, " ").replace(/[^\p{L}\p{N}<>[\]]+/gu, " ").trim();
		if (t.dependsOn.length && why.length > 3) t.needs = line;
	}
	return { analysis, tasks };
}
