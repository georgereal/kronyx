/**
 * A test run read from the runner's own report instead of its printed text (vscode-free): the `report` part of the rule
 * files. The runner is asked for the report beside what it prints, so the command's output and exit code stay as they
 * are; the file goes to a folder outside the project that is deleted once it is read. A report that is missing, not
 * finished or not of the known form gives nothing, and the printed text is read as before.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pattern } from "./messages";
import { attribute, readFailure, unescape, withoutGroups, type TestFailure, type TestRun } from "./results";
import { usedIn, type TestReader, type Tool } from "./tools";

/** How test results are read: from what the runner prints, or from its report where it can write one. */
export type TestResults = "text" | "reports";
export const TEST_RESULTS: readonly TestResults[] = ["text", "reports"];

export interface Report {
	/** `junit`: JUnit's XML; `jest`: Jest's JSON; `events`: the lines node/reporter.ts writes. */
	form: "junit" | "jest" | "events";
	/** Asks for it through the environment: added behind what a variable holds already. */
	env?: Readonly<Record<string, string>>;
	/** Asks for it by arguments, for a runner that has no other way: only where a command plainly starts it. */
	args?: string;
	/** Not asked for when the command or one of `reads` holds this: the project has reports of its own. */
	unless: string;
	reads?: readonly string[];
	/** What the runner on this machine can do, asked once: its answer is `{answer}`; an empty one means no report. */
	ask?: readonly string[];
	/** The reporter to write beside the report, `{helper}`. */
	helper?: string;
	/** `classname` is the test's file, not its class. */
	byFile?: boolean;
}
export interface ReportedRun { env: Record<string, string>; command: string; /** The output without the traces of the request, and the run when the report holds one. Once. */ read(output: string): { output: string; run?: TestRun } }

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const run = (failures: TestFailure[], n: { ran: number; skipped: number; errors?: number; failed?: number }): TestRun => {
	withoutGroups(failures);
	const errors = n.errors ?? failures.filter((f) => f.threw).length;
	return { ran: n.ran, failed: n.failed ?? failures.length - errors, errors, skipped: n.skipped, failures };
};
const failure = (r: TestReader, groups: Record<string, string>, body: string, said: string): TestFailure => {
	const f = readFailure(r, Object.assign([""], { groups }) as unknown as RegExpMatchArray, body, undefined);
	return f.message ? f : { ...f, message: said };
};

function junit(r: TestReader, xml: string, byFile: boolean): TestRun | undefined {
	if (!/<\/testsuites?>\s*(?:<!--[^]*-->\s*)?$/.test(xml)) return undefined;
	const failures: TestFailure[] = [];
	let ran = 0, skipped = 0, errors = 0;
	for (const m of xml.matchAll(/<testcase\b((?:[^>"]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
		ran++;
		const body = m[2] ?? "";
		if (/<skipped\b/.test(body)) { skipped++; continue; }
		const bad = /<(failure|error)\b((?:[^>"]|"[^"]*")*)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
		if (!bad) continue;
		if (bad[1] === "error") errors++;
		const [name, cls] = [attribute(m[1]!, "name") ?? "test", attribute(m[1]!, "classname") ?? ""];
		failures.push(failure(r, byFile ? { name, path: cls } : { name, cls }, unescape(bad[3] ?? ""), attribute(bad[2]!, "message") ?? ""));
	}
	return run(failures, { ran, skipped, errors, failed: failures.length - errors });
}

const COLOURS = /\u001b\[[\d;]*m/g;
function jest(r: TestReader, source: string): TestRun | undefined {
	const all: unknown = JSON.parse(source);
	if (!isObject(all) || !Array.isArray(all.testResults) || typeof all.numTotalTests !== "number") return undefined;
	const failures: TestFailure[] = [];
	for (const file of all.testResults) {
		if (!isObject(file) || !Array.isArray(file.assertionResults) || typeof file.name !== "string") return undefined;
		const at = file.name;
		const indent = (s: string) => s.replace(COLOURS, "").replace(/^Error: (?=expect\()/, "").replace(/^(?=.)/gm, "    ");
		// A file that could not be loaded has no tests to name.
		if (!file.assertionResults.length && file.status === "failed") failures.push(failure(r, { name: "Test suite failed to run", path: at }, text(file.message)?.replace(COLOURS, "").replace(/^\s*●.*\n/, "") ?? "", "the file could not be loaded"));
		for (const t of file.assertionResults) {
			if (!isObject(t) || typeof t.title !== "string") return undefined;
			if (t.status !== "failed") continue;
			const said = text((t.failureMessages as unknown[] | undefined)?.[0]) ?? "";
			failures.push(failure(r, { name: [...(Array.isArray(t.ancestorTitles) ? t.ancestorTitles.map(String) : []), t.title].join(" › "), path: at }, indent(said), said.split("\n")[0]!));
		}
	}
	return run(failures, { ran: all.numTotalTests, skipped: Number(all.numPendingTests ?? 0) + Number(all.numTodoTests ?? 0) });
}

function events(source: string): TestRun | undefined {
	const lines = source.split("\n").filter(Boolean).map((l): unknown => JSON.parse(l));
	const last = lines.at(-1);
	// The last line is only written when the run came to its end.
	if (!isObject(last) || last.end !== true) return undefined;
	const failures: TestFailure[] = [];
	let ran = 0, skipped = 0;
	for (const t of lines.slice(0, -1)) {
		if (!isObject(t) || typeof t.name !== "string") return undefined;
		ran++;
		if (t.skipped) skipped++;
		if (!t.failed) continue;
		const file = text(t.file);
		failures.push({
			cls: (file ?? "tests").split("/").pop()!.replace(/\.\w+$/, ""), name: t.name, message: text(t.message) ?? "",
			...(file ? { path: file } : {}), ...(typeof t.line === "number" ? { line: t.line } : {}),
			...(typeof t.expected === "string" && typeof t.was === "string" ? { expected: t.expected, was: t.was } : {}),
			...(Array.isArray(t.also) && t.also.length ? { also: t.also.map(String).slice(0, 4) } : {}),
			...(t.threw ? { threw: true } : {}),
		});
	}
	return run(failures, { ran, skipped, errors: 0, failed: failures.length });
}

const WORD = `(?:"(?:[^"\\\\]|\\\\.)*"|'[^']*'|[^\\s"'|;&<>\\\\()]|\\\\.)+`;
const REST = `(?:[ \\t]+(?!\\d?[<>])${WORD})*`;
/** The command with these arguments for the runner, when a part of it is that runner or a package script that ends with it. */
function withArguments(command: string, programs: readonly string[], args: string, root: string): string | undefined {
	const name = `(?:${programs.join("|")})`;
	const start = "(^|&&|;|\\n)([ \\t]*(?:\\w+=[^\\s;&|]*[ \\t]+)*";
	const direct = new RegExp(`${start}(?:npx[ \\t]+(?:--?[\\w-]+[ \\t]+)*|(?:\\./)?node_modules/\\.bin/)?${name}(?![\\w./-])(?![ \\t]+(?:list|bench|init|related)\\b)${REST})`);
	const script = new RegExp(`${start}(npm|pnpm|yarn)[ \\t]+(?:run[ \\t]+)?([\\w:.-]+)${REST})`);
	const found = direct.exec(command);
	const put = (m: RegExpExecArray, more: string) => { const end = m.index + m[0].length; return `${command.slice(0, end)}${more}${command.slice(end)}`; };
	if (found) return put(found, ` ${args}`);
	const m = script.exec(command);
	if (!m) return undefined;
	let scripts: unknown;
	try { scripts = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Json).scripts; } catch { return undefined; }
	const said = isObject(scripts) ? text(scripts[m[4] === "t" ? "test" : m[4]!]) : undefined;
	const end = said?.split(/&&|;/).at(-1)?.trim();
	if (!end || !new RegExp(`^(?:\\w+=\\S*\\s+)*(?:npx\\s+)?${name}(?![\\w./-])[^|<>&]*$`).test(end)) return undefined;
	return put(m, `${m[3] === "npm" && !/[ \t]--(?=[ \t]|$)/.test(m[2]!) ? " --" : ""} ${args}`);
}

const answers = new Map<string, Promise<string>>();
const asked = (command: readonly string[], cwd: string): Promise<string> => {
	const key = `${cwd}\n${process.env.PATH}\n${command.join(" ")}`;
	const known = answers.get(key) ?? new Promise<string>((done) => { execFile(command[0]!, command.slice(1), { cwd, timeout: 10_000, encoding: "utf8" }, (err, out) => done(err ? "" : out.trim())); });
	answers.set(key, known);
	return known;
};
const held = (root: string, files: readonly string[]): string => files.map((f) => { try { return readFileSync(path.join(root, f), "utf8"); } catch { return ""; } }).join("\n");

/** Asks the runners this project uses for a report of the command. Undefined when none can give one. */
export async function askForReport(tools: readonly Tool[], helpers: Readonly<Record<string, string>>, command: string, root: string): Promise<ReportedRun | undefined> {
	const used = tools.filter((t) => t.reads?.tests?.report && (t.files === undefined || usedIn(t, root)) && !pattern(t.reads.tests.report.unless).test(`${command}\n${held(root, t.reads.tests.report.reads ?? [])}`));
	if (!used.length) return undefined;
	const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "kronyx-tests-"));
	const end = () => rmSync(dir, { recursive: true, force: true });
	const env: Record<string, string> = {};
	const files: Array<{ tool: Tool; file: string }> = [];
	const traces: string[] = [];
	let line = command;
	try {
		// A path with a blank or a quote in it cannot be handed over in a variable that is split into words.
		for (const tool of /^[\w./+@-]+$/.test(dir) ? used : []) {
			const report = tool.reads!.tests!.report!;
			const answer = report.ask ? await asked(report.ask, root) : "";
			if (report.ask && !/^\w+$/.test(answer)) continue;
			const file = path.join(dir, `${tool.id}.report`);
			const helper = path.join(dir, `${tool.id}.mjs`);
			const words = (t: string) => t.replaceAll("{file}", file).replaceAll("{helper}", helper).replaceAll("{answer}", answer);
			if (report.args) {
				const more = words(report.args);
				const changed = withArguments(line, tool.programs, more, root);
				if (!changed) continue;
				line = changed;
				traces.push(more);
			}
			if (report.helper) writeFileSync(helper, helpers[report.helper]!);
			for (const [k, v] of Object.entries(report.env ?? {})) env[k] = [env[k] ?? process.env[k], words(v)].filter(Boolean).join(" ");
			files.push({ tool, file });
		}
	} catch { files.length = 0; }
	if (!files.length) { end(); return undefined; }
	return {
		env, command: line,
		read: (output) => {
			let clean = output;
			for (const t of traces) clean = clean.replaceAll(` -- ${t}`, "").replaceAll(` ${t}`, "");
			// A runner says where it put its report.
			clean = clean.split("\n").filter((l) => !l.includes(path.basename(dir))).join("\n");
			try {
				for (const { tool, file } of files) {
					const r = tool.reads!.tests!;
					let source: string;
					try { source = readFileSync(file, "utf8"); } catch { continue; }
					let got: TestRun | undefined;
					try { got = r.report!.form === "junit" ? junit(r, source, !!r.report!.byFile) : r.report!.form === "jest" ? jest(r, source) : events(source); } catch { got = undefined; }
					if (got?.ran || got?.failures.length) return { output: clean, run: got };
				}
				return { output: clean };
			} finally { end(); }
		},
	};
}
