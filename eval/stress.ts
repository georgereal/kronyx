/**
 * Stress test: what a model can take on in one reply. Two questions, measured apart:
 *
 *   files   one step that needs several files: does it write them all in one reply?
 *   tasks   several unrelated requests in one message (a list of bugs and changes): does it act on every one?
 *
 * The answers are the model's level (src/harness/behaviors/modelLevels.json); `replyFiles` sets how much `Next` asks for
 * at a time. Run it once for every model before its first real run.
 *
 *   npm run eval:stress -- --model=<id>           measures and prints; costs tokens (at most 30 short replies)
 *   npm run eval:stress -- --model=<id> --save    also writes the level the runs use
 *   npm run eval:stress -- --check                tries the projects themselves with their own solutions; no model
 *
 * Each size is tried twice in Java, Node and Python: a small project, one reply through the harness's own loop and file
 * tools, with the repairs the harness makes after a build. Then every item is checked by itself, beside the right version
 * of the others, so one wrong file does not count against the rest.
 *
 * A size counts when 5 of its 6 replies did every item, right or wrong, and the items are as often right as they have to
 * be: files no less than when one is asked for (SLACK allowed), tasks 4 of 5. Being wrong now and then is not a reason to
 * ask for less: it happens at one file too, and the build says so.
 *
 * It measures the size of a reply and nothing else: not how well a model plans, repairs or finishes. How much support it
 * needs (l0 to l3) comes from the projects of eval:tiers. Every try is kept under results/stress/<model>/<time>/: the
 * request, the reply, the files as they were left, and what was wrong.
 */
import { exec } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { buildSystemPrompt } from "../src/agent/systemPrompt";
import { askForAll } from "../src/context/adapters/harnessProjection";
import { createModelAdapter } from "../src/harness/adapters";
import { resolveBehaviorProfile } from "../src/harness/behaviors";
import type { ModelLevel } from "../src/harness/behaviors/modelLevels";
import type { ModelPort, SessionEvent } from "../src/harness/core/contracts";
import { MemoryEventLog } from "../src/harness/core/eventLog";
import { HarnessLoop } from "../src/harness/core/loop";
import { createHarnessToolPort } from "../src/harness/tools/toolPort";
import { parserOf } from "../src/languages";
import { createFileTools, noteShownLines } from "../src/tools/fileTools";
import { filesUnder } from "./projects";

interface Check { run: string; /** Only from this many items on. */ from?: number; expect?: string; /** The command has to fail. */ fails?: boolean; /** This file is put in another's place for the check. */ replace?: string; with?: string }
interface Piece { file: string; ask: string; checks: Check[] }
export type Kind = "files" | "tasks";
export interface StressProject { language: string; kind: Kind; about?: string; /** Compiles the project, where that is a step of its own. */ build?: string; pieces: Piece[]; dir: string }
export interface Try {
	language: string; kind: Kind; level: number;
	/** Items acted on: the file was written or changed. */
	done: number;
	/** Items whose own check passed. */
	right: number;
	/** What was wrong, whole. */
	wrong: string[];
	inputTokens: number; outputTokens: number; seconds: number;
	/** The model could not be asked: says nothing about it. */
	failed?: string;
}

const DIR = path.join(process.cwd(), "eval/stress");
export const TRIES = 2;
export const NEEDED = 5 / 6;
/** How much less often right several files may be than one. */
export const SLACK = 0.1;
export const TASKS_RIGHT = 0.8;

export const stressProjects = (kind?: Kind): StressProject[] => ["java", "node", "python", "java-tasks", "node-tasks", "python-tasks"]
	.map((id) => ({ dir: path.join(DIR, id), ...(JSON.parse(readFileSync(path.join(DIR, id, "project.json"), "utf8")) as Omit<StressProject, "dir">) }))
	.filter((p) => !kind || p.kind === kind);

const numbered = (text: string): string => { const lines = text.replace(/\n$/, "").split("\n"); return lines.map((l, i) => `${String(i + 1).padStart(String(lines.length).length)}| ${l}`).join("\n"); };

/** The request: the project as it is and the items of this size. For files, in the words a run asks for several with. */
export function requestFor(p: StressProject, level: number): string {
	const start = path.join(p.dir, "start");
	const pieces = p.pieces.slice(0, level);
	const shown = [
		`${p.about ? `${p.about}\n\n` : ""}The project's files, whole, with line numbers that are not part of them:`,
		...filesUnder(start).map((f) => `\n${f}\n~~~\n${numbered(readFileSync(path.join(start, f), "utf8"))}\n~~~`),
	];
	if (p.kind === "tasks") return [
		...shown,
		`\nPlease do these:\n${pieces.map((x, i) => `${i + 1}. ${x.ask}`).join("\n")}`,
		`\nThe files above are current, so no file has to be read first.${level > 1 ? ` These are ${level} separate things. Do all of them in this one reply, with a call for each.` : ""}`,
	].join("\n");
	return [
		...shown,
		`\nWhat to add:\n${pieces.map((x) => `- ${x.ask}`).join("\n")}`,
		`\nThe files above are current, so no file has to be read first. ${level > 1 ? askForAll(level, pieces.map((x) => x.file).join(", ")) : `Write ${pieces[0]!.file} now, as this response's tool call.`}`,
	].join("\n");
}

const sh = (run: string, cwd: string) => new Promise<{ status: number; stdout: string; stderr: string }>((done) => { exec(run, { cwd, timeout: 30_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } }, (err, stdout, stderr) => done({ status: err ? 1 : 0, stdout, stderr })); });
const textOf = (file: string): string | undefined => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

/** Each item by itself: its file as the model left it, beside the right version of all the others. */
export async function judge(p: StressProject, root: string, level: number): Promise<{ done: number; right: number; wrong: string[] }> {
	const pieces = p.pieces.slice(0, level);
	const known = new Set([...filesUnder(path.join(p.dir, "start")), ...p.pieces.map((x) => x.file)]);
	const extra = filesUnder(root).filter((f) => !known.has(f));
	const wrong: string[] = [];
	let done = 0;
	for (const piece of pieces) {
		const own = textOf(path.join(root, piece.file));
		if (own === undefined || own === textOf(path.join(p.dir, "start", piece.file))) { wrong.push(`${piece.file}: not ${own === undefined ? "written" : "changed"}`); continue; }
		done++;
		const work = mkdtempSync(path.join(tmpdir(), "kronyx-stress-check-"));
		try {
			for (const from of ["start", "reference", "hidden"]) if (existsSync(path.join(p.dir, from))) cpSync(path.join(p.dir, from), work, { recursive: true });
			for (const f of extra) { mkdirSync(path.dirname(path.join(work, f)), { recursive: true }); cpSync(path.join(root, f), path.join(work, f)); }
			writeFileSync(path.join(work, piece.file), own);
			const fault = await faultOf(piece, p, work, level);
			if (fault) wrong.push(`${piece.file}: ${fault}`);
		} finally { rmSync(work, { recursive: true, force: true }); }
	}
	return { done, right: level - wrong.length, wrong };
}

async function faultOf(piece: Piece, p: StressProject, work: string, level: number): Promise<string | undefined> {
	for (const c of piece.checks) {
		if (level < (c.from ?? 1)) continue;
		const own = c.replace ? readFileSync(path.join(work, c.replace), "utf8") : undefined;
		if (c.replace) cpSync(path.join(p.dir, "hidden", c.with!), path.join(work, c.replace));
		const r = await sh(c.run, work);
		if (c.replace) writeFileSync(path.join(work, c.replace), own!);
		if (c.fails) { if (r.status === 0) return `still green with a broken ${c.replace}`; continue; }
		if (r.status !== 0) return `\`${c.run}\` failed:\n${`${r.stdout}${r.stderr}`.trim()}`;
		if (c.expect !== undefined && r.stdout.trim() !== c.expect) return `printed "${r.stdout.trim()}", not "${c.expect}"`;
	}
	return undefined;
}

/** One reply of the model through the harness's own loop, then the check of what it left. `keep` is where the evidence goes. */
export async function tryOnce(o: { project: StressProject; level: number; model: ModelPort; behavior: ReturnType<typeof resolveBehaviorProfile>; keep?: string }): Promise<Try> {
	const { project, level } = o;
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-stress-"));
	const started = Date.now();
	const log = new MemoryEventLog(() => Date.now());
	const stop = new AbortController();
	let calls = 0;
	let asked: unknown;
	let failed: string | undefined;
	try {
		cpSync(path.join(project.dir, "start"), root, { recursive: true });
		const model: ModelPort = {
			...(o.model.identity ? { identity: o.model.identity } : {}),
			...(o.model.capabilities ? { capabilities: o.model.capabilities } : {}),
			complete: async (whole) => {
				const request = { ...whole, messages: whole.messages.filter((m) => !(m.kind === "system" && m.text.startsWith("Current state:"))), tools: whole.tools.filter((t) => OFFERED.has(t.name)) };
				if (calls++) { stop.abort(); return { text: "", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 } }; }
				asked = { system: request.system, messages: request.messages, tools: request.tools.map((t) => t.name) };
				try { return await o.model.complete(request); } catch (err) { failed = err instanceof Error ? err.message : String(err); stop.abort(); throw err; }
			},
		};
		const command = { name: "run_command", description: "Runs a shell command in the workspace.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }, execute: async () => { throw new Error("not run: the harness runs the checks itself"); } };
		// The model's commands are never run: this is not a sandbox.
		const files = createFileTools({ root, onFileChanged: () => {}, syntax: parserOf }).filter((t) => t.name !== "run_command");
		for (const f of filesUnder(path.join(project.dir, "start"))) noteShownLines(root, f, 1, Number.MAX_SAFE_INTEGER);
		const tools = createHarnessToolPort({ tools: [...files, command as never], hidden: new Set(), check: async () => "allow", confirm: async () => true });
		// The build after the reply, as in a run: with it come the imports and the certain fixes the harness makes itself.
		const build = project.build;
		const postEditCheck = build ? async () => { const r = await sh(build, root); rmSync(path.join(root, "out"), { recursive: true, force: true }); return { ok: r.status === 0, output: `${r.stdout}${r.stderr}`, command: build }; } : undefined;
		try {
			await new HarnessLoop({ runId: "stress", sessionId: "stress", log, model, tools, workspaceRoot: root, writable: true, behavior: o.behavior, system: buildSystemPrompt(root, "code"), signal: stop.signal, limits: { maxTurns: 2 }, ...(postEditCheck ? { postEditCheck } : {}) } as ConstructorParameters<typeof HarnessLoop>[0]).run(requestFor(project, level));
		} catch (err) { if (!stop.signal.aborted) failed ??= err instanceof Error ? err.message : String(err); }
		const events = (await log.read()) as SessionEvent[];
		const reply = events.find((e): e is Extract<SessionEvent, { type: "model.response" }> => e.type === "model.response");
		const result = failed ? { done: 0, right: 0, wrong: [] } : await judge(project, root, level);
		if (!failed && !reply?.toolCalls.length) result.wrong.unshift("no call in the reply");
		const refused = events.flatMap((e) => (e.type === "tool.finished" && !e.ok ? [`${e.name} was refused: ${e.output}`] : []));
		const out: Try = { language: project.language, kind: project.kind, level, ...result, wrong: [...result.wrong, ...(result.wrong.length ? refused : [])], ...(failed ? { failed } : {}), inputTokens: reply?.usage?.inputTokens ?? 0, outputTokens: reply?.usage?.outputTokens ?? 0, seconds: Math.round((Date.now() - started) / 1000) };
		if (o.keep) {
			mkdirSync(o.keep, { recursive: true });
			cpSync(root, path.join(o.keep, "files"), { recursive: true });
			writeFileSync(path.join(o.keep, "request.json"), JSON.stringify(asked ?? null, null, 2));
			writeFileSync(path.join(o.keep, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
			writeFileSync(path.join(o.keep, "result.json"), JSON.stringify(out, null, 2));
		}
		return out;
	} finally { rmSync(root, { recursive: true, force: true }); }
}

/** What a reply that writes code is offered in a run whose plan is made: no planning tools, and nothing about a plan. */
const OFFERED = new Set(["read_file", "write_file", "edit_file", "replace_lines", "insert_lines", "append_file", "list_files", "search_files", "run_command"]);

const at = (tries: readonly Try[], kind: Kind, level: number) => {
	const own = tries.filter((t) => t.kind === kind && t.level === level);
	const items = own.length * level;
	return { tries: own.length, whole: own.filter((t) => t.done === level).length, right: own.reduce((n, t) => n + t.right, 0), items };
};
/** Whether a size counts: every item acted on in enough replies, and right as often as it has to be. */
export function counts(tries: readonly Try[], kind: Kind, level: number): boolean {
	const own = at(tries, kind, level);
	if (!own.tries || own.whole / own.tries < NEEDED) return false;
	const one = at(tries, "files", 1);
	return own.right / own.items >= (kind === "tasks" ? TASKS_RIGHT : one.items ? one.right / one.items - SLACK : 0);
}
/** The highest size that counts, one when none does; undefined when that kind could not be measured. */
export function levelOf(tries: readonly Try[], kind: Kind): number | undefined {
	const own = tries.filter((t) => t.kind === kind);
	if (!own.length || own.some((t) => t.failed)) return undefined;
	return Math.max(1, ...own.map((t) => t.level).filter((l) => counts(tries, kind, l)));
}

/** One file, then three, then five or two; three requests, then five or two. Three replies at a time, one of each language. */
export async function climb(o: { attempt: (p: StressProject, level: number, n: number) => Promise<Try>; projects?: StressProject[]; say?: (line: string) => void }): Promise<Try[]> {
	const tries: Try[] = [];
	const size = async (kind: Kind, level: number): Promise<boolean> => {
		for (let n = 1; n <= TRIES; n++) {
			const round = await Promise.all((o.projects ?? stressProjects()).filter((p) => p.kind === kind).map((p) => o.attempt(p, level, n)));
			tries.push(...round);
			for (const t of round) o.say?.(`${t.level} ${kind}, ${t.language}: ${t.failed ? `the model could not be asked: ${t.failed.split("\n")[0]!.slice(0, 200)}` : `${t.done} done, ${t.right} right`} (${t.outputTokens} tokens out, ${t.seconds}s)${t.wrong.map((w) => `\n    ${w.split("\n").slice(0, 2).join(" ").slice(0, 220)}`).join("")}`);
			// A key or a model that does not work fails the same way every time.
			if (round.some((t) => t.failed)) return false;
		}
		return true;
	};
	for (const kind of ["files", "tasks"] as const) {
		if (kind === "files" && !(await size(kind, 1))) return tries;
		if (!(await size(kind, 3))) return tries;
		if (!(await size(kind, counts(tries, kind, 3) ? 5 : 2))) return tries;
	}
	return tries;
}

/** "3: whole 6/6, right 16/18": replies that did every item, and items that were right. */
export const summary = (tries: readonly Try[], kind: Kind): string => [...new Set(tries.filter((t) => t.kind === kind).map((t) => t.level))].sort((a, b) => a - b).map((l) => { const s = at(tries, kind, l); return `${l}: whole ${s.whole}/${s.tries}, right ${s.right}/${s.items}`; }).join("; ");

/** Writes the level beside those of the other models. */
export function save(file: string, model: string, tries: readonly Try[], today: string): ModelLevel {
	const [replyFiles, replyTasks] = [levelOf(tries, "files"), levelOf(tries, "tasks")];
	if (replyFiles === undefined || replyTasks === undefined) throw new Error("Not everything was measured, so nothing is saved.");
	const all = JSON.parse(readFileSync(file, "utf8")) as { about: string; models: Record<string, ModelLevel> };
	const entry: ModelLevel = { replyFiles, replyTasks, measured: today, files: summary(tries, "files"), tasks: summary(tries, "tasks") };
	all.models = Object.fromEntries(Object.entries({ ...all.models, [model]: entry }).sort(([a], [b]) => a.localeCompare(b)));
	writeFileSync(file, `${JSON.stringify(all, null, "\t")}\n`);
	return entry;
}

/** The projects against their own solutions: every item right with it, none done without it, and a broken one found. */
export async function selfCheck(projects = stressProjects()): Promise<string[]> {
	const out: string[] = [];
	await Promise.all(projects.map(async (p) => {
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-stress-self-"));
		const n = p.pieces.length;
		try {
			cpSync(path.join(p.dir, "start"), root, { recursive: true });
			const before = await judge(p, root, n);
			if (before.done || before.right) out.push(`${p.language} ${p.kind}: the untouched project counts as done`);
			cpSync(path.join(p.dir, "reference"), root, { recursive: true });
			const own = await judge(p, root, n);
			if (own.wrong.length) out.push(`${p.language} ${p.kind}: the reference is judged wrong: ${own.wrong.join("; ")}`);
			// A task's file as it was, but for a line at its end, is not the task done.
			if (p.kind === "tasks") {
				for (const x of p.pieces) writeFileSync(path.join(root, x.file), `${readFileSync(path.join(p.dir, "start", x.file), "utf8")}\n`);
				const same = await judge(p, root, n);
				if (same.right) out.push(`${p.language} ${p.kind}: ${same.right} of the old files are judged right`);
			}
		} finally { rmSync(root, { recursive: true, force: true }); }
	}));
	return out;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	const faults = await selfCheck();
	if (faults.length) throw new Error(`The stress projects are not in order:\n${faults.join("\n")}`);
	console.log("[stress] the projects accept their own solutions and miss a file that is not there");
	if (args.includes("--check")) return;
	const modelId = arg("model");
	if (!modelId) throw new Error("--model=<id> says which model to measure.");
	const { BASE_URL, ENV, PROVIDER, catalogContextWindow } = await import("./engine");
	if (!ENV.KRONYX_EVAL_API_KEY) throw new Error("KRONYX_EVAL_API_KEY is not set in .env.eval.");
	const contextWindow = await catalogContextWindow(BASE_URL, ENV.KRONYX_EVAL_API_KEY, modelId);
	const dir = path.join("results", "stress", modelId.replace(/[^\w.-]+/g, "_"), new Date().toISOString().slice(0, 16).replace(":", ""));
	const tries = await climb({
		say: (l) => console.log(`[stress] ${l}`),
		attempt: (project, level, n) => {
			const model = createModelAdapter("auto", { providerId: PROVIDER, baseUrl: BASE_URL, apiKey: ENV.KRONYX_EVAL_API_KEY, modelId, store: false, conversations: false, contextWindow });
			const behavior = resolveBehaviorProfile({ providerId: PROVIDER, modelId, profile: "eval", autonomy: "l1-scaffolded", autonomySource: "run", contextWindow, contextWindowSource: contextWindow !== undefined ? "catalog" : undefined, capabilities: model.capabilities, replyFiles: project.kind === "files" ? level : 1 });
			return tryOnce({ project, level, model, behavior, keep: path.join(dir, `${project.kind}-${level}-${project.language}-${n}`) });
		},
	});
	const total = (k: "inputTokens" | "outputTokens") => tries.reduce((n, t) => n + t[k], 0);
	const said = (kind: Kind) => `${levelOf(tries, kind) ?? "not measured"} (${summary(tries, kind)})`;
	console.log(`\n${modelId}\n  files in one reply:   ${said("files")}\n  tasks in one message: ${said("tasks")}\n  ${tries.length} replies, ${total("inputTokens")} tokens in, ${total("outputTokens")} out. Every try is in ${dir}`);
	if (levelOf(tries, "files") === undefined || levelOf(tries, "tasks") === undefined) { process.exitCode = 1; return; }
	if (args.includes("--save")) { save("src/harness/behaviors/modelLevels.json", modelId, tries, new Date().toISOString().slice(0, 10)); console.log("Saved in src/harness/behaviors/modelLevels.json. Build the extension again so runs use it."); }
	else console.log("Not saved: add --save to have runs use it.");
}

if (process.argv[1] && /stress\.(m?js|ts)$/.test(process.argv[1])) main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
