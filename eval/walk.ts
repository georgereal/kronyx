/**
 * Does the harness let a correct solution through? For each project of eval/projects a scripted model sends a plan,
 * writes the reference solution and its tests, runs the tests and says it is done. No model is called; the tools, the
 * builds and the tests are real. A run that is not completed, a requirement left open, or an instruction to do more
 * after everything is right is the harness's fault, never the model's.
 *
 * nemotron tiers-r1-java-slug: the code worked at turn 4 and its tests passed at turn 10; ten more turns went on a check
 * no library could pass. This finds that without a run.
 *
 * Without options it walks the cases of walk-cases.json: one for each fault it has found. A new fault gets a case there only
 * when none of them shows it. The random ones depend on walk-moves.json: check them after collecting the moves again.
 *
 * `npm run eval:walk [-- --all] [--only=<id>,<id>] [--plan=loose,careful,guess,beside,shared,late,random] [--seeds=1,2,3] [--list]`
 * Work that is not right yet: `-- --unfinished`, `-- --half`, `-- --faulty` (walkPartial.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelPort, ModelRequest, SessionEvent } from "../src/harness/core/contracts";
import { extractRequirements } from "../src/harness/tools/requirements";
import { asksForTests, isTestPath } from "../src/harness/tools/requirementCheck";
import type { TestResults } from "../src/languages/testSummary";
import CASES from "./walk-cases.json";
import MOVES from "./walk-moves.json";
import { runScripted } from "./scripted";
import UNFINISHED from "./walk-unfinished.json";
import FAULTY from "./walk-faulty.json";
import { walkFaulty, walkHalf, walkUnfinished, type Faulty, type Help, type Unfinished } from "./walkPartial";
import { excelStream } from "./excelStream";
import { PROJECTS as TIERED, startOf, filesUnder, projectWorkspace, type EvalProject } from "./projects";

export type PlanStyle = "loose" | "careful" | "guess" | "beside" | "shared" | "late" | `random:${number}` | `unfinished:${string}` | `half:${"first" | "last"}` | `faulty:${string}`;
const STYLES: PlanStyle[] = ["loose", "careful", "guess", "beside", "shared", "late"];
/** Fixed, so that a walk that fails can be walked again: `--only=<project> --plan=random --seeds=<seed>`. */
const SEEDS = [1, 2, 3];
export interface Walk { id: string; style: PlanStyle; status: string; reason?: string; turns: number; nexts: string[]; faults: string[]; requests: string[]; events: SessionEvent[]; help?: Help }

/** A small seeded generator (mulberry32). */
function seeded(seed: number): () => number {
	let a = seed * 0x9e3779b9;
	return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

interface Reply { text: string; calls: { name: string; input: unknown }[] }

/** One turn of a recorded model that does not get the work any further. It never changes a file: the malformed edits hold
 *  the text of other projects. */
function strayMove(random: () => number, root: string, tmp: string, command: string, files: readonly string[]): Reply {
	const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
	const file = pick(files);
	const fill = (cmd: string) => cmd.replaceAll("{root}", root).replaceAll("{tmp}", tmp).replaceAll("{file}", file).replaceAll("{test}", command);
	// A Maven phase in another project's build is a wrong command, not a real one.
	const runs = MOVES.tests.filter((t) => /mvn/.test(command) || !/mvn -q/.test(t));
	const text = random() < 0.5 ? pick(MOVES.says) : "";
	const kind = random();
	if (kind < 0.4) return { text, calls: [{ name: "run_command", input: { command: fill(pick(runs)) } }] };
	if (kind < 0.65) return { text, calls: files.filter(() => random() < 0.4).concat(file).slice(0, 3).map((f) => ({ name: "read_file", input: { path: f, ...(random() < 0.3 ? { start_line: 1, end_line: 40 } : {}) } })) };
	if (kind < 0.8) return { text, calls: [{ name: "run_command", input: { command: fill(pick(MOVES.looks)) } }] };
	if (kind < 0.88) return { text, calls: [{ name: "edit_file", input: { path: file, edits: pick(MOVES.malformedEdits) } }] };
	if (kind < 0.94) return { text, calls: [{ name: random() < 0.5 ? "list_files" : "log_slice", input: random() < 0.5 ? { path: "." } : { from: 1, to: 20 } }] };
	return { text: "", calls: [] };
}

/** The first method of the reference that the project did not have, as a plan would name it. */
function newMethod(p: EvalProject, code: readonly string[]): string | undefined {
	for (const f of code.filter((x) => x.endsWith(".java"))) {
		const start = path.join(startOf(p), f);
		const had = fs.existsSync(start) ? fs.readFileSync(start, "utf8") : "";
		for (const m of fs.readFileSync(path.join(p.dir, "reference", f), "utf8").matchAll(/^\s+(?:(?:public|static|private|final)\s+)*([A-Z][\w<>, ]*)\s+([a-z]\w*)\(([^)]*)\)[^;{]*\{/gm)) {
			if (!had.includes(` ${m[2]}(`)) return `${m[1]} ${m[2]}(${m[3]!.replace(/@\w+(?:\([^)]*\))?\s*/g, "")})`;
		}
	}
	return undefined;
}

export const testCommand = (task: string) => /Done means: `([^`]+)`/.exec(task)?.[1] ?? /\bmvn test\b/.exec(task)?.[0] ?? "npm test";
/** The tiered projects, and the task of the first runs where its project is on this machine. */
export const PROJECTS = [...TIERED, ...[excelStream()].flatMap((p) => p ?? [])];

/** A plan as models write them. "loose" has what real replies had: a check with example inputs instead of output, bullets
 *  under DO, one task for everything, and tests that claim the first requirement. "guess" expects an output that the request
 *  never states and nothing prints: the plan is wrong, the code is right. "beside" is a careful plan by a model that answers
 *  a question and runs the tests again in the same reply. "shared" names the new method as the one the later tasks build on
 *  and a test that nobody will write under that name; it cuts its test runs off with head and looks around instead of
 *  editing right code. "late" writes the code, runs the tests and calls it done: the tests the request asks for are missing
 *  until it is told (nemotron tiers-r4: spring-rooms lost 11 turns to the first, node-pages ended without a test). "random:<seed>" is the
 *  same correct solution by a model that behaves as the recorded ones did (`walk-moves.json`): it reads again, runs the tests
 *  through any pipe, sends malformed edits and empty replies, and talks beside its calls, about other things too. */
export function planFor(p: EvalProject, style: PlanStyle, code: readonly string[], tests: readonly string[]): string {
	const reqs = extractRequirements(p.task).filter((r) => r.id !== "done");
	const ids = (reqs.length ? reqs.map((r) => r.id) : ["done"]).join(", ");
	const method = style === "shared" ? newMethod(p, code) : undefined;
	const head = `REUSE: The existing code of the project stays in use.\nSHARED: ${method ? `The \`${method}\` method, which returns the data` : "nothing"}\nRISK: Getting one point right and missing another.\n`;
	const names = (l: readonly string[]) => l.map((f) => path.basename(f)).join(", ");
	const check = style === "guess" ? `CHECK: \`echo finished\` -> "Total: 25 EUR"\n` : style === "beside" ? `CHECK: \`${testCommand(p.task)}\` passes (existing tests keep working) -> "all pass"\n` : "";
	if (style !== "loose" && reqs.length) return `${head}\n${reqs.map((r, i) => `TASK ${i + 1}: ${r.text.split(/[.;:]/)[0]}\nCOVERS: ${r.id}\nNEEDS: ${i ? `task ${i}, for its code` : "nothing"}\nDO: Change ${names(code)} for this point.\n${check}`).join("\n")}\nTASK ${reqs.length + 1}: Add the tests\nCOVERS: ${ids}\nNEEDS: task 1, for the code\nDO: Write ${names(tests)}.\n${style === "shared" && tests[0] ? `TEST: ${path.basename(tests[0]).replace(/\.\w+$/, "")}.somethingNobodyWrites\n` : ""}`;
	return `${head}\nTASK 1: Implement the change\nCOVERS: ${ids}\nNEEDS: nothing\nDO: Change ${names(code)}:\n- the new behaviour\n- the edge cases\nCHECK: ${testCommand(p.task)} -> "Hello World" → "hello-world", "first example" → "second"\n\nTASK 2: Add tests for the change\nCOVERS: ${reqs[0]?.id ?? "done"}\nNEEDS: task 1, for the code\nDO: Add test methods covering:\n- the normal case\n- the edge cases\n`;
}

/** Every text in a request, in order. Read as text and not as JSON: a requirement may hold `"total"}` itself. */
export const textsOf = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(textsOf) : []);
export const nextOf = (r: ModelRequest) => { const text = textsOf(r.messages).filter((t) => t.includes("Next: ")).at(-1) ?? ""; return text.slice(text.lastIndexOf("Next: ")).slice(0, 30_000).replace(/\n/g, " "); };

export async function walk(p: EvalProject, name: PlanStyle): Promise<Walk> {
	const seed = Number(/^random:(\d+)$/.exec(name)?.[1] ?? 0);
	// The name is part of the seed: each project gets its own walk.
	const random = seeded(seed * 1000 + [...p.id].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) % 1000);
	const style = seed ? STYLES[Math.floor(random() * STYLES.length)]! : name;
	const root = projectWorkspace(p);
	const logs = fs.mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-ws-"));
	try {
		const ref = path.join(p.dir, "reference");
		const files = filesUnder(ref);
		const code = files.filter((f) => !isTestPath(f));
		const tests = files.filter(isTestPath);
		const write = (list: readonly string[]) => list.map((f) => ({ name: "write_file", input: { path: f, content: fs.readFileSync(path.join(ref, f), "utf8") } }));
		const command = testCommand(p.task);
		const runTests = [{ name: "run_command", input: { command: style === "shared" ? `${command} 2>&1 | head -1` : command } }];
		const script = style === "late" ? [write(code), runTests] : [write(code), write(tests), runTests];
		const asked = asksForTests(p.task);
		/** The turn the tests were written in. */
		let tested = Infinity;
		const requests: string[] = [];
		const nexts: string[] = [];
		const faults: string[] = [];
		let n = 0;
		let step = 0;
		let saidDone = 0;
		let looked = 0;
		let strays = 0;
		let lastText = "";
		/** What the scripted model said, by the turn it said it in. */
		const replies: [number, string][] = [];
		const beside: number[] = [];
		const usage = { inputTokens: 1000, outputTokens: 100, cachedTokens: 0 };
		const scripted: ModelPort = {
			async complete(request) {
				n++;
				requests.push(JSON.stringify(request.messages, null, 1));
				nexts.push(nextOf(request));
				const owed = request.toolChoice && typeof request.toolChoice === "object" ? true : !request.tools.some((t) => t.name === "write_file");
				if (owed && step === 0 && n <= 4) return { text: planFor(p, style, code, tests), toolCalls: [], usage };
				lastText = "";
				// Five at most before the work is written and three after it, so that the turns are enough for a correct run.
				const room = step < script.length ? strays < 5 : strays < 8;
				if (seed && room && n > 1 && random() < 0.4 && request.tools.length) {
					const move = strayMove(random, root, logs, command, [...code, ...tests].filter((f) => fs.existsSync(path.join(root, f))).concat(fs.readdirSync(root).filter((f) => /\.(?:xml|json|gradle|py)$/.test(f))));
					strays++;
					lastText = move.calls.length ? "" : move.text;
					return { text: move.text, toolCalls: move.calls.map((c, i) => ({ callId: `s${n}_${i}`, ...c })), usage };
				}
				const now = script[step];
				if (now) { step++; if (style !== "late" && step === 2) tested = n; return { text: "", toolCalls: now.map((c, i) => ({ callId: `c${n}_${i}`, ...c })), usage }; }
				if (style === "beside" && /already does all/.test(nexts.at(-1)!)) {
					const text = "The current code already handles all of this:\n\n1. **The normal case** — it only does so when there is something to do, so nothing else changes.\n2. **The edge cases** — after the loop the rest is checked and removed.\n\nAll tests pass.\n";
					beside.push(n);
					return { text, toolCalls: [{ callId: `c${n}_0`, name: "run_command", input: { command: testCommand(p.task) } }], usage };
				}
				if (tested === Infinity && /tests?\b|Test\b/i.test(nexts.at(-1)!.replace(/`[^`]*`|"[^"]*"/g, "").replace(/runs? (?:the|its) (?:tests?|checks?) after/g, "")) && !/the work is done/.test(nexts.at(-1)!)) {
					tested = n;
					return { text: "", toolCalls: write(tests).map((c, i) => ({ callId: `c${n}_${i}`, ...c })), usage };
				}
				if (style === "shared" && looked < 8 && request.tools.some((t) => t.name === "run_command") && (/build on|the work is done/.test(nexts.at(-1)!))) {
					looked++;
					return { text: "", toolCalls: [{ callId: `c${n}_0`, name: "run_command", input: { command: looked % 2 ? command : "ls -R src | head -40" } }], usage };
				}
				saidDone++;
				const askedId = /"(r\d+) is right"/.exec(nexts.at(-1)!)?.[1];
				if (askedId) saidDone--;
				const text = askedId ? `${askedId} is right: the code does what the request says.` : seed ? MOVES.closing[Math.floor(random() * MOVES.closing.length)]! : "The change is made and the tests pass.";
				lastText = text;
				replies.push([n, text]);
				return { text, toolCalls: [], usage };
			},
		};
		const { outcome, events } = await runScripted(root, p.task, scripted, seed ? 26 : 14, testResults);

		if (outcome.status !== "completed") faults.push(`the run ends ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""} on a correct solution`);
		if (asked && tested === Infinity) faults.push("the run ends without the tests the request asks for");
		nexts.forEach((t, i) => {
			if (asked && i + 1 < tested && /the work is done/.test(t)) faults.push(`turn ${i + 1} calls the work done without the tests the request asks for`);
			if (/does not call it/.test(t)) faults.push(`turn ${i + 1} calls a method unused that is in use: ${t.slice(0, 160)}`);
			if (i + 1 > tested && /is red|your last call was refused/.test(t)) faults.push(`turn ${i + 1} calls passing tests red: ${t.slice(0, 160)}`);
			if (/the work is done/.test(t) && /once more|add that first/.test(t)) faults.push(`turn ${i + 1} calls the work done and asks for more`);
		});
		if (outcome.status === "completed" && !lastText.trim()) faults.push("the run ends without a word to the user");
		if (looked > 3) faults.push(`${looked} turns of looking around with right code`);
		if (saidDone > 2) faults.push(`it takes ${saidDone} times to say the work is done`);
		nexts.forEach((t, i) => { if (/ is not met|failed the same way/.test(t)) faults.push(`turn ${i + 1} calls right code wrong: ${t.slice(0, 160)}`); });
		for (const [turn, text] of replies) if (/^r\d+ is right/.test(text) && /You said the work is done/.test(nexts[turn] ?? "")) faults.push(`turn ${turn + 1} says the model called the work done; it answered "${text.slice(0, 40)}"`);
		for (const turn of beside) if (nexts[turn] && nexts[turn]!.replace(/^.*?(?=t\w+, the task)/, "") === nexts[turn - 1]!.replace(/^.*?(?=t\w+, the task)/, "")) faults.push(`turn ${turn + 1} asks again what turn ${turn} answered beside a tool call`);
		nexts.forEach((t, i) => { if (/Change the code first/.test(t)) faults.push(`turn ${i + 1} asks for a change to right code`); });
		const questions = nexts.map((t) => /^Next: (?:compare\.|check\. You said)[\s\S]*?(?=The request says)/.exec(t)?.[0].replace(/^Next: (?:compare\. Y|check\. You said the work is done, but y)/, ""));
		for (const [turn, text] of replies) if (/^r\d+ is right/.test(text) && questions[turn] && questions[turn] === questions[turn - 1]) faults.push(`turn ${turn + 1} asks again about the text answered in turn ${turn}`);
		const last = new Map<string, { status: string; reason?: string }>();
		for (const e of events as unknown as { type: string; id?: string; requirement?: string; status: string; reason?: string }[]) if (e.type === "requirement.status") last.set(e.id ?? e.requirement ?? "?", e);
		for (const [id, s] of last) if (s.status !== "met" && s.status !== "unconfirmed") faults.push(`${id} is left ${s.status}: ${s.reason ?? ""}`);
		requests.forEach((r, i) => { if (i && /Your next call is the plan/.test(r) && nexts[i] && !/plan/.test(nexts[i]!)) faults.push(`turn ${i + 1} asks for a plan and for something else`); });
		for (const e of events as unknown as { type: string; callId?: string; ok?: boolean; name?: string; output?: string }[]) if (e.type === "tool.finished" && e.ok === false && !/did not run: the work is done/.test(e.output ?? "") && /^c\d/.test(e.callId ?? "") && Number(/\d+/.exec(e.callId!)![0]) >= tested) faults.push(`${e.name} is refused or fails: ${(e.output ?? "").slice(0, 160)}`);
		return { id: p.id, style: name, status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}), turns: n, nexts, faults, requests, events };
	} finally {
		for (const dir of [root, logs]) fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** --test-results=reports: the runners' own reports are read. */
let testResults: TestResults = "text";

export async function main(argv: readonly string[]): Promise<number> {
	// Started with `npm run -s`, which would silence the npm of the projects too.
	for (const k of Object.keys(process.env)) if (/^npm_/i.test(k)) delete process.env[k];
	const opt = (k: string) => argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	if (opt("test-results") === "reports") testResults = "reports";
	const only = opt("only")?.split(",");
	const seeds = opt("seeds")?.split(",").map(Number) ?? SEEDS;
	const styles = (opt("plan")?.split(",") ?? [...STYLES, "random"]).flatMap((s) => (s === "random" ? seeds.map((n) => `random:${n}` as const) : [s as PlanStyle]));
	const out = opt("out");
	// Work that is not right yet: see walkPartial.ts.
	const partial = [
		...(argv.includes("--unfinished") ? (UNFINISHED as Unfinished[]).filter((u) => !only || only.includes(u.project)).map((u) => ({ id: u.project, style: `unfinished:${u.leaves}` as const, go: (p: EvalProject) => walkUnfinished(p, u) })) : []),
		...(argv.includes("--half") ? TIERED.filter((p) => (only ? only.includes(p.id) : true)).flatMap((p) => (opt("order")?.split(",") ?? ["first", "last"]).map((o) => ({ id: p.id, style: `half:${o}` as PlanStyle, go: (x: EvalProject) => walkHalf(x, o as "first" | "last") }))) : []),
		...(argv.includes("--faulty") ? (FAULTY as Faulty[]).filter((c) => (!only || only.includes(c.project)) && (!opt("set") || opt("set") === (c.set ?? "first")) && (!opt("kind") || c.kind.includes(opt("kind")!))).map((c) => ({ id: c.project, style: `faulty:${c.kind}` as const, go: (p: EvalProject) => walkFaulty(p, c) })) : []),
	];
	const picked = !argv.includes("--all") && !only && !opt("plan");
	const jobs: { p: EvalProject; s: PlanStyle; go?: (p: EvalProject) => Promise<Walk> }[] = partial.length ? partial.map((x) => ({ p: PROJECTS.find((p) => p.id === x.id)!, s: x.style, go: x.go })) : picked
		? CASES.map((c) => { const p = PROJECTS.find((x) => x.id === c.project); if (!p) throw new Error(`walk-cases.json names no project: ${c.project}`); return { p, s: c.style as PlanStyle }; })
		: PROJECTS.filter((p) => !only || only.includes(p.id)).flatMap((p) => styles.map((s) => ({ p, s })));
	const done: Walk[] = [];
	await Promise.all(Array.from({ length: Number(opt("jobs") ?? 3) }, async () => {
		for (let j = jobs.shift(); j; j = jobs.shift()) {
			const w = await (j.go?.(j.p) ?? walk(j.p, j.s)).catch((err: unknown): Walk => ({ id: j!.p.id, style: j!.s, status: "crashed", turns: 0, nexts: [], faults: [String(err instanceof Error ? err.stack : err).slice(0, 600)], requests: [], events: [] }));
			done.push(w);
			console.log(`${w.faults.length ? "BAD " : "ok  "} ${w.id} (${w.style}): ${w.status}, ${w.turns} turns${w.help ? `, ${w.help}` : ""}`);
			for (const f of w.faults) console.log(`     ${f}`);
			if (argv.includes("--list")) w.nexts.forEach((t, i) => console.log(`     ${i + 1}. ${t.slice(0, Number(opt("chars") ?? 420))}`));
			if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, `${w.id}-${w.style.replace(/\W+/g, "-")}.jsonl`), w.events.map((e) => JSON.stringify(e)).join("\n")); fs.writeFileSync(path.join(out, `${w.id}-${w.style.replace(/\W+/g, "-")}.last.json`), w.requests.at(-1) ?? ""); }
		}
	}));
	const bad = done.filter((w) => w.faults.length).length;
	console.log(`\n${done.length - bad} of ${done.length} walks without a fault`);
	const helped = (h: Help) => done.filter((w) => w.help === h).length;
	if (done.some((w) => w.help)) console.log(`the faulty place: fixed by the harness ${helped("made")} · shown ${helped("shown")} · silent ${helped("silent")} · unseen by the tests ${helped("unseen")}`);
	return bad ? 1 : 0;
}

if (process.argv[1]?.endsWith("walk.mjs")) void main(process.argv.slice(2)).then((code) => process.exit(code));
