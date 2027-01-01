/**
 * Every stuck turn of the recorded runs, and whether today's Next names a cause there (PLAN-029 step 1). A turn is stuck
 * when the same build error, failing check or red test stands as in the turn before. No model, no build.
 *
 *   npm run stuck-turns                       the adv-focus runs, in four processes
 *   npm run stuck-turns -- --runs=adv-focus-r38 --list    one run, with what Next says at each turn
 *
 *   npm run stuck-turns -- --today [--every=4]     what today's harness finds: the files as they stood at the start of a
 *                                             stuck stretch, built, run and traced again (KRONYX_EVAL_PROJECT_REPO)
 *   npm run stuck-turns -- --today --turns=8,43 --runs=adv-focus-r40 --list    only these turns, stuck or not
 *                                             (--project=<dir>: what the run started from, when it is not known here)
 *
 * cause: a measured cause (knownCause). edit: the line as it should read, or what to add or delete. place: a line only.
 * none: neither. Recorded events only: hints and traces the harness makes while a run is going (compile.hints,
 * value.trace) are there only if the harness of that day logged them, so an old run scores lower than it would today.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { verificationTimeline, knownCause, nextMoveLine, toolInputsByCallId } from "../src/context/adapters/harnessProjection";
import type { SessionEvent } from "../src/harness/core/contracts/events";
import { resolveRunControl } from "../src/harness/control";
import { defaultBehavior } from "../src/harness/core/behavior";
import { MemoryEventLog } from "../src/harness/core/eventLog";
import type { Task } from "../src/harness/core/contracts/tasks";
import { activeTask } from "../src/harness/core/taskLedger";
import { runsTests } from "../src/harness/tools/requirementCheck";
import { HarnessLoop } from "../src/harness/core/loop";
import { type HarnessState, initialState, project, reduce } from "../src/harness/core/projections";
import { buildErrors, inspectSources } from "../src/languages";
import { workspaceCopy } from "./engine";
import { writeFilesAt } from "./filesAt";
import { projectFor } from "./replayScore";
import { loadProjectRepo } from "./scenarios";

interface Turn { run: string; turn: number; kind: "build" | "check" | "tests"; says: "mended" | "cause" | "edit" | "place" | "none"; what: string; next: string }
const ROOT = "results/ide-matrix";
const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const PARTS = 4;

function logs(filter: string): string[] {
	const dirs = (d: string) => readdirSync(d, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => path.join(d, x.name));
	return dirs(ROOT).filter((d) => filter.split(",").some((f) => d.includes(f))).sort().flatMap(dirs).flatMap(dirs).map((d) => path.join(d, "session.jsonl")).filter(existsSync);
}

/** The same failure whatever the folder and the time it took. */
const strip = (s: string) => s.replace(/\/\S*?kronyx-eval-ws-\w+\//g, "").replace(/\d+(?:\.\d+)? ?m?s\b/g, "");

const saysOf = (state: HarnessState, runId: string): { says: Turn["says"]; next: string } => {
	const inputs = toolInputsByCallId(state);
	const next = nextMoveLine(state, inputs, runId) ?? "";
	// A cause is a sentence that says what went wrong and where, whichever measurement it comes from.
	const named = /The cause:|Likely cause: |What is wrong: |is made at \S+\.java line|Do not change `|Fix that method|The run shows|What the run shows/.test(next);
	return { next, says: knownCause(state, inputs) || named ? "cause" : /→|becomes `|(?:change|Change) line \d+|Replace the line with|[Dd]elete line|add `import|Replace it with|declare it as `|The harness compiled/.test(next) ? "edit" : /\blines? \d+|:\d+\b|\n[\s>]*\d+\|/.test(next) ? "place" : "none" };
};

const sh = (cwd: string, command: string) => new Promise<{ ok: boolean; exitCode: number; output: string; stderr: string }>((done) => {
	execFile("bash", ["-c", command], { cwd, encoding: "utf8", timeout: 120_000, maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
		const exitCode = err ? (typeof err.code === "number" ? err.code : 124) : 0;
		done({ ok: exitCode === 0, exitCode, output: [stdout, stderr].filter(Boolean).join("\n"), stderr });
	});
});

/** What today's harness finds on the files as they stood when event `upTo` was logged. */
async function today(events: readonly SessionEvent[], upTo: number, turn: Turn, projects: Map<string, string>): Promise<Turn | undefined> {
	const recorded = events.slice(0, upTo);
	// What the harness of that day measured on this code is measured again; blank events keep every number in place.
	const names = toolInputsByCallId(project(recorded as SessionEvent[]));
	const edited = recorded.findLastIndex((e) => (e.type === "tool.finished" && e.ok && /^(?:write_file|edit_file|replace_lines|undo_edit|insert_lines)$/.test(e.name) && /\.java$/.test(String((names.get(e.callId) as { path?: string } | undefined)?.path ?? ""))) || (e.type === "workspace.changed" && e.changes.some((c) => /\.java$/.test(c.path))));
	const past = recorded.map((e, i) => (i > edited && /^(?:check\.result|example\.result|harness\.check|compile\.hints|java\.findings|(?:value|options|test)\.probe|test\.(?:record|followed)|look\.result|probe\.result)$/.test(e.type) ? { type: "blank", seq: e.seq, at: e.at, runId: e.runId } as unknown as SessionEvent : e));
	const state = project(past as SessionEvent[]);
	const task = past.filter((e) => e.type === "user.input").map((e) => (e as { text: string }).text).join("\n");
	const base = arg("project") ?? projectFor(task, loadProjectRepo(), projects);
	if (!base) return undefined;
	const root = workspaceCopy(base);
	try {
		const { wrote, unknown } = await writeFilesAt(past as SessionEvent[], root);
		// A test file is not needed to build the program.
		if (unknown.some((f) => /^src\/main\//.test(f))) return undefined;
		for (const f of unknown) rmSync(path.join(root, f), { force: true });
		const files = wrote.filter((f) => /^src\/.*\.java$/.test(f) && !unknown.includes(f));
		if (!files.length) return undefined;
		const runId = past.at(-1)!.runId ?? "";
		const log = new MemoryEventLog();
		for (const e of past) await log.append(e as never);
		const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" });
		const loop = new HarnessLoop({
			runId, log, writable: true, workspaceRoot: root, behavior: { ...defaultBehavior(), control },
			tools: { specs: () => ["edit_file", "replace_lines", "write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async () => ({ ok: true, output: "" }) },
			model: { complete: async () => ({ text: "", toolCalls: [] }) },
			verifier: { check: async (t) => { const c = (t.acceptance as { command: string }).command; const r = await sh(root, c.replace(/\bmvn\b(?! -o)/g, "mvn -o")); return { ok: r.ok, exitCode: r.exitCode, stderr: r.stderr, detail: `${r.ok ? "passed" : "failed"}: ${c}\n${r.output}` }; } },
			postEditCheck: async () => { rmSync(path.join(root, "target"), { recursive: true, force: true }); const r = await sh(root, "mvn -o -q test-compile"); return { ok: r.ok, output: r.output, command: "mvn -q test-compile" }; },
			inspectSources: (names) => inspectSources(root, names),
		});
		const inner = loop as unknown as { state: HarnessState; flushPostEditBuild(): Promise<void>; probeTests(task: Task, output: string, command: string): Promise<void>; pendingBuildFiles: Set<string>; writtenSourcePaths: Set<string>; successfulMutations: number };
		inner.state = state;
		inner.successfulMutations = 1;
		for (const f of files) { inner.pendingBuildFiles.add(f); inner.writtenSourcePaths.add(f); }
		await inner.flushPostEditBuild();
		// The red test run of this code, as the harness probes it right after.
		const red = verificationTimeline(state, toolInputsByCallId(state)).runs.filter((r) => runsTests(r.command)).at(-1);
		// Or the harness's own run of the tests (adv-focus-r40 T66: the task's acceptance).
		const own = past.filter((e): e is Extract<SessionEvent, { type: "verifier.result" }> => e.type === "verifier.result" && !!e.command && runsTests(e.command)).at(-1);
		const latest = own && own.seq > (red?.seq ?? -1) ? { seq: own.seq, ok: own.ok, output: own.detail, command: own.command! } : red;
		const active = latest && !latest.ok && latest.seq > edited ? activeTask(state.ledger, runId) : undefined;
		if (active) await inner.probeTests(active, latest!.output, latest!.command);
		const after = project(await log.read());
		const build = after.harnessBuilds?.at(-1);
		// The harness's own correction took the build error away.
		if (turn.kind === "build" && build?.ok) return { ...turn, says: "mended", next: (nextMoveLine(after, toolInputsByCallId(after), runId) ?? "").slice(0, 900) };
		const s = saysOf(after, runId);
		return { ...turn, says: s.says, next: arg("turns") ? [s.next, ...Object.entries(after.requirements?.checks ?? {}).filter(([, c]) => !c.ok && c.seq > edited).map(([key, c]) => `  -- ${c.command.split("&&").at(-1)!.trim()}\n     ${c.detail.split("\n")[0]}\n     ${((known) => (known?.keys.includes(key) ? known.text : undefined))(knownCause(after, toolInputsByCallId(after), (k) => k === key)) ?? c.traced ?? (c.stopped ? `stopped at line ${c.stopped.line} in ${c.stopped.method}: ${JSON.stringify(c.stopped.values).slice(0, 500)}` : "(no trace text)")}`)].join("\n") : s.next.slice(0, 1500) };
	} finally { rmSync(root, { recursive: true, force: true }); }
}

/** The first turn of each stretch, with the number of events before it. */
function stretches(file: string): Array<{ turn: Turn; upTo: number; length: number }> {
	const all = stuckTurns(file);
	const out: Array<{ turn: Turn; upTo: number; length: number }> = [];
	const at = new Map<number, number>();
	let n = 0;
	readFileSync(file, "utf8").split("\n").filter(Boolean).forEach((l, i) => { if (l.includes('"type":"model.request"')) { const e = JSON.parse(l) as SessionEvent; if (e.type === "model.request" && e.purpose !== "planning" && e.purpose !== "recap") at.set(++n, i); } });
	const picked = arg("turns")?.split(",").map(Number);
	if (picked) return picked.flatMap((t) => (at.has(t) ? [{ turn: all.find((x) => x.turn === t) ?? { run: file.split("/")[2] ?? file, turn: t, kind: "check" as const, says: "none" as const, what: "", next: "" }, upTo: at.get(t)!, length: 1 }] : []));
	for (const t of all) {
		const last = out.at(-1);
		if (last && last.turn.kind === t.kind && last.turn.what === t.what && last.turn.turn + last.length === t.turn) last.length++;
		else out.push({ turn: t, upTo: at.get(t.turn)!, length: 1 });
	}
	return out;
}

export function stuckTurns(file: string): Turn[] {
	const run = file.split("/")[2] ?? file;
	const out: Turn[] = [];
	let state = initialState();
	let turn = 0;
	let build = "";
	let red = "";
	let before = "";
	const checks = new Map<string, string>();
	for (const l of readFileSync(file, "utf8").split("\n")) {
		if (!l) continue;
		let e: SessionEvent;
		try { e = JSON.parse(l) as SessionEvent; } catch { continue; }
		if (e.type === "model.request" && e.purpose !== "planning" && e.purpose !== "recap") {
			turn++;
			const kind = build ? "build" : checks.size ? "check" : red ? "tests" : undefined;
			const now = kind === "build" ? build : kind === "check" ? [...checks].map((x) => x.join()).sort().join() : red;
			if (kind && now === before) {
				const { says, next } = saysOf(state, e.runId ?? "");
				out.push({ run, turn, kind, says, what: (kind === "build" ? build : kind === "check" ? [...checks.values()][0]! : red).slice(0, 160), next: next.slice(0, 700) });
			}
			before = kind ? now : "";
		} else if (e.type === "harness.check") build = e.ok ? "" : strip(buildErrors(String(e.output ?? "")).map((x) => `${x.line} ${x.message} ${x.detail.symbol ?? ""}`).join(" | ")) || "other";
		else if (e.type === "check.result") { const k = `${e.taskId}#${e.check}`; if (e.ok) checks.delete(k); else checks.set(k, strip(String(e.detail))); }
		else if (e.type === "tool.finished" && /Tests run:/.test(String(e.output))) red = /(?:Failures|Errors): [1-9]/.test(String(e.output)) ? strip([...String(e.output).matchAll(/^\[ERROR\]\s+(\S+Test\S*:\d+.*)$/gm)].map((m) => m[1]).join("|")) || "red" : "";
		state = reduce(state, e);
	}
	return out;
}

async function main(): Promise<void> {
	const filter = arg("runs") ?? "adv-focus";
	const files = logs(filter);
	const part = arg("part");
	const every = Number(arg("every") ?? (arg("turns") ? 1 : 4));
	const live = process.argv.includes("--today");
	if (part !== undefined && live) {
		const projects = new Map<string, string>();
		const out: Turn[] = [];
		try {
			for (const [i, s] of files.flatMap((f) => stretches(f).map((x) => ({ f, ...x }))).filter((_, k) => k % every === 0).entries()) {
				if (i % PARTS !== Number(part)) continue;
				const events = readFileSync(s.f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SessionEvent);
				try { const r = await today(events, s.upTo, s.turn, projects); if (r) for (let k = 0; k < s.length; k++) out.push({ ...r, turn: r.turn + k }); else console.error(`${s.turn.run} T${s.turn.turn}: the files cannot be rebuilt`); } catch (x) { console.error(`${s.turn.run} T${s.turn.turn}: ${(x as Error).message}`); }
			}
		} finally { for (const p of projects.values()) rmSync(p, { recursive: true, force: true }); }
		// The pipe has to be empty before the process ends, or the reader gets half of it.
		process.stdout.write(JSON.stringify(out), () => process.exit(0));
		return;
	}
	if (part !== undefined) { console.log(JSON.stringify(files.filter((_, i) => i % PARTS === Number(part)).flatMap((f) => { try { return stuckTurns(f); } catch (x) { console.error(`${f}: ${(x as Error).message}`); return []; } }))); return; }
	const all = (await Promise.all(Array.from({ length: PARTS }, (_, i) => new Promise<Turn[]>((done, fail) => {
		const c = spawn(process.execPath, [process.argv[1]!, `--runs=${filter}`, `--part=${i}`, ...(live ? ["--today", `--every=${every}`, ...["turns", "project"].flatMap((n) => (arg(n) ? [`--${n}=${arg(n)}`] : []))] : [])], { stdio: ["ignore", "pipe", "inherit"] });
		let text = "";
		c.stdout.on("data", (d) => (text += d));
		c.on("close", (code) => (code ? fail(new Error(`part ${i} ended with ${code}`)) : done(JSON.parse(text) as Turn[])));
	})))).flat();
	const SAYS = ["mended", "cause", "edit", "place", "none"] as const;
	const row = (name: string, of: Turn[]) => console.log(`${name.padEnd(8)} ${String(of.length).padStart(5)}${SAYS.map((s) => `  ${s} ${String(of.filter((t) => t.says === s).length).padStart(4)}`).join("")}   without a cause or an edit ${of.length ? Math.round((of.filter((t) => t.says === "place" || t.says === "none").length / of.length) * 100) : 0}%`);
	console.log(`${files.length} runs${live ? `, every ${every === 1 ? "" : `${every}th `}stretch built and run again` : ""}`);
	row("stuck", all);
	for (const k of ["build", "check", "tests"] as const) row(k, all.filter((t) => t.kind === k));
	if (process.argv.includes("--list")) for (const t of all) console.log(`\n${t.run} T${t.turn} ${t.kind} ${t.says}: ${t.what}\n${t.next}`);
}
if (process.argv[1]?.includes("stuckTurns")) void main().catch((e) => { console.error(e); process.exit(1); });
