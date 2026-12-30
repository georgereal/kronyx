/**
 * A score with known answers (PLAN-029 step 1). A correct program gets one known fault; the harness builds and runs it as
 * it does after a model's edit, and its message is judged against the place that was changed. No model, no Maven, no cost.
 *
 *   npm run fault-score                     every fault, in four processes
 *   npm run fault-score -- --only=sort      faults whose id or program contains the text, with the whole message
 *   npm run fault-score -- --kind=run      only what programs do (or --kind=build)
 *   npm run fault-score -- --save           keep the result as the baseline (eval/faults/baseline.json)
 *
 * right: the message names the changed line (a build fault: gives the correction, or the harness made it and the program
 * then does what it should). silent: it names no place. wrong: it names another place as the one to change.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import * as path from "node:path";
import { nextMoveLine, toolInputsByCallId } from "../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../src/harness/control";
import { defaultBehavior } from "../src/harness/core/behavior";
import { MemoryEventLog } from "../src/harness/core/eventLog";
import { HarnessLoop } from "../src/harness/core/loop";
import { initialState, reduce } from "../src/harness/core/projections";
import { inspectSources as inspectWritten } from "../src/languages";
import { FAULTS, PROGRAMS, type Fault, type Program } from "./faults/faults";

const DIR = path.resolve("eval/faults");
export interface Verdict { id: string; kind: "build" | "run"; verdict: "right" | "silent" | "wrong" | "unseen"; why: string; next: string }

/** javac with Maven's words around it. */
const BUILD = `import javax.tools.*; import java.util.*; import java.nio.file.*;
public class FastBuild { public static void main(String[] a) throws Exception {
 var c = ToolProvider.getSystemJavaCompiler(); var d = new DiagnosticCollector<JavaFileObject>(); var fm = c.getStandardFileManager(d, null, null);
 var files = new ArrayList<Path>(); try (var w = Files.walk(Path.of("src"))) { w.filter(p -> p.toString().endsWith(".java")).sorted().forEach(files::add); }
 Files.createDirectories(Path.of("target/classes"));
 boolean ok = c.getTask(null, fm, d, List.of("-g", "-nowarn", "-d", "target/classes"), null, fm.getJavaFileObjectsFromPaths(files)).call();
 if (ok) return; System.out.println("[ERROR] COMPILATION ERROR : ");
 for (var x : d.getDiagnostics()) if (x.getKind() == Diagnostic.Kind.ERROR && x.getSource() != null) System.out.println("[ERROR] " + Path.of(x.getSource().toUri()) + ":[" + x.getLineNumber() + "," + x.getColumnNumber() + "] " + x.getMessage(Locale.ENGLISH));
 System.exit(1); } }`;

const sh = (cwd: string, command: string) => new Promise<{ ok: boolean; exitCode: number; output: string; stderr: string }>((done) => {
	execFile("bash", ["-c", command], { cwd, encoding: "utf8", timeout: 30_000 }, (err, stdout, stderr) => {
		const exitCode = err ? (typeof err.code === "number" ? err.code : 124) : 0;
		done({ ok: exitCode === 0, exitCode, output: [stdout, stderr].filter(Boolean).join("\n"), stderr });
	});
});

const sourceOf = (p: Program, file: string) => `src/main/java/${p.pkg}/${file}`;

function lay(p: Program): string {
	const root = mkdtempSync(path.join(tmpdir(), "fault-"));
	mkdirSync(path.join(root, `src/main/java/${p.pkg}`), { recursive: true });
	mkdirSync(path.join(root, "target/classes"), { recursive: true });
	for (const f of p.files) cpSync(path.join(DIR, "programs", p.id, f), path.join(root, sourceOf(p, f)));
	for (const f of p.data) cpSync(path.join(DIR, "programs", p.id, f), path.join(root, f));
	return root;
}

const command = (p: Program, args: string) => `java -cp target/classes ${p.pkg}.${p.main}${args ? ` ${args}` : ""}`;

interface Expected { args: string; exitCode: number; stdout: string[]; stderr: string[] }
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
async function expected(p: Program, builder: string): Promise<Expected[]> {
	const root = lay(p);
	try {
		const b = await sh(root, `java -cp ${builder} FastBuild`);
		if (!b.ok) throw new Error(`${p.id} does not compile: ${b.output}`);
		return await Promise.all(p.runs.map(async (args) => { const r = await sh(root, command(p, args)); return { args, exitCode: r.exitCode, stdout: lines(r.output.slice(0, r.output.length - r.stderr.length)), stderr: lines(r.stderr) }; }));
	} finally { rmSync(root, { recursive: true, force: true }); }
}

/** The places a message gives as the ones to change: "X.java line N", "line N", "lines A-B", and a marked excerpt line. */
export function placesIn(next: string, main: string): { file: string; from: number; to: number }[] {
	const out: { file: string; from: number; to: number }[] = [];
	let file = main;
	let method: { file: string; from: number; to: number } | undefined;
	for (const l of next.split("\n")) {
		const mark = /^>\s*(\d+)\|/.exec(l);
		if (mark) { out.push({ file, from: Number(mark[1]), to: Number(mark[1]) }); continue; }
		// The whole method a message says to correct is its answer; other numbered lines are only shown.
		const code = /^\s*(\d+)\|/.exec(l);
		if (code) { if (method) method.to = Number(code[1]); continue; }
		method = undefined;
		// What the program printed is quoted, and may speak of lines as well.
		for (const m of l.replace(/"(?:[^"\\]|\\.)*"/g, (q) => " ".repeat(q.length)).matchAll(/([\w$]+\.java)|\blines? (\d+)(?:-(\d+))?((?:, \d+)*(?: and \d+)?)/g)) {
			if (m[1]) { file = m[1]; continue; }
			// Data files have lines too.
			if (/\.(?:csv|log|txt)`?,? (?:at )?$/.test(l.slice(0, m.index))) continue;
			out.push({ file, from: Number(m[2]), to: Number(m[3] ?? m[2]) });
			if (/Fix that method/.test(l)) method = out.at(-1);
			for (const n of m[4]?.match(/\d+/g) ?? []) out.push({ file, from: Number(n), to: Number(n) });
		}
	}
	return out;
}

export async function scoreFault(f: Fault, p: Program, want: Expected[], builder: string): Promise<Verdict> {
	const root = lay(p);
	const kind = f.answer ? "build" as const : "run" as const;
	try {
		const edits = [{ file: f.file, find: f.find, put: f.put }, ...(f.more ?? []).map((m) => ({ file: f.file, ...m }))];
		const good = new Map(p.files.map((x) => [x, readFileSync(path.join(root, sourceOf(p, x)), "utf8")]));
		const text = new Map(good);
		for (const e of edits) {
			if (!text.get(e.file)!.includes(e.find)) throw new Error(`${f.id}: "${e.find}" is not in ${e.file}`);
			text.set(e.file, text.get(e.file)!.replace(e.find, () => e.put));
		}
		for (const [x, t] of text) writeFileSync(path.join(root, sourceOf(p, x)), t);
		const main = sourceOf(p, `${p.main}.java`);
		const checks = want.map((w) => ({
			kind: "run" as const, command: command(p, w.args), expect: [...w.stdout, ...w.stderr], ...(w.exitCode ? { exit: "nonzero" as const, exitCode: w.exitCode } : { exit: "zero" as const }), ...(w.stdout.length ? { lines: w.stdout } : {}),
		}));
		const log = new MemoryEventLog(() => 1);
		const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" });
		const loop = new HarnessLoop({
			runId: "r", log, writable: true, workspaceRoot: root, behavior: { ...defaultBehavior(), control },
			tools: { specs: () => ["edit_file", "replace_lines", "write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async () => ({ ok: true, output: "" }) },
			model: { complete: async () => ({ text: "", toolCalls: [] }) },
			verifier: { check: async (t) => { const c = (t.acceptance as { command: string }).command; const r = await sh(root, c); return { ok: r.ok, exitCode: r.exitCode, stderr: r.stderr, detail: `${r.ok ? "passed" : "failed"}: ${c}\n${r.output}` }; } },
			postEditCheck: async () => { rmSync(path.join(root, "target/classes"), { recursive: true, force: true }); const r = await sh(root, `java -cp ${builder} FastBuild`); return { ok: r.ok, output: r.output, command: "mvn -q test-compile" }; },
			inspectSources: (files) => inspectWritten(root, files),
		});
		const inner = loop as unknown as { emit(e: object): Promise<void>; flushPostEditBuild(): Promise<void>; pendingBuildFiles: Set<string>; writtenSourcePaths: Set<string>; successfulMutations: number };
		const facts = p.data.map((d) => { const ls = readFileSync(path.join(root, d), "utf8").replace(/\n$/, "").split("\n"); return `${d} (lines 1-${ls.length} of ${ls.length}):\n${ls.map((l, i) => `${i + 1}| ${l}`).join("\n")}`; }).join("\n\n");
		await inner.emit({ type: "user.input", text: `Write ${p.main}.\n${p.asks.map((a, i) => `${i + 1}. ${a}`).join("\n")}` });
		if (facts) await inner.emit({ type: "run.facts", text: `Project facts\n\n${facts}` });
		await inner.emit({ type: "requirements.set", keyed: true, requirements: p.asks.map((text, i) => ({ id: `r${i + 1}`, text, checks: [], protects: [] })) });
		await inner.emit({ type: "task.created", task: { id: "t1", title: `Write ${p.main}`, acceptance: { kind: "none" }, dependsOn: [], covers: p.asks.map((_, i) => `r${i + 1}`), checks, status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: `Write ${main}`, status: "pending", callIds: [], signal: { tool: "write_file", path: main } }] } });
		await inner.emit({ type: "task.updated", id: "t1", to: "in_progress" });
		for (const [x, t] of text) {
			const input = { path: sourceOf(p, x), content: t };
			await inner.emit({ type: "model.response", text: "", toolCalls: [{ callId: `w-${x}`, name: "write_file", input }] });
			await inner.emit({ type: "tool.requested", callId: `w-${x}`, name: "write_file", input });
			await inner.emit({ type: "tool.finished", callId: `w-${x}`, name: "write_file", ok: true, output: `Created ${sourceOf(p, x)}` });
			inner.pendingBuildFiles.add(sourceOf(p, x));
			inner.writtenSourcePaths?.add(sourceOf(p, x));
		}
		inner.successfulMutations = 1;
		await inner.flushPostEditBuild();
		const state = (await log.read()).reduce(reduce, initialState());
		const next = nextMoveLine(state, toolInputsByCallId(state), "r") ?? "";
		const say = (verdict: Verdict["verdict"], why: string): Verdict => ({ id: `${f.program}/${f.id}`, kind, verdict, why, next });
		if (f.answer) {
			const built = state.harnessBuilds?.at(-1);
			if (!state.harnessBuilds?.some((b) => !b.ok)) return say("unseen", "it compiles");
			if (built?.ok) {
				const same = await Promise.all(want.map(async (w) => { const r = await sh(root, command(p, w.args)); return r.exitCode === w.exitCode && lines(r.output).join() === [...w.stdout, ...w.stderr].join(); }));
				return same.every(Boolean) ? say("right", "the harness made the correction, and the program is right") : say("wrong", "the harness made a change that compiles and does something else");
			}
			return f.answer.test(next) ? say("right", "the correction is in the message") : say(/becomes `|→/.test(next) ? "wrong" : "silent", "the correction is not in the message");
		}
		if (!Object.values(state.requirements?.checks ?? {}).some((c) => !c.ok)) return say("unseen", "every check passes");
		// Where the change is in the faulty text: from the first line that differs.
		const bad = text.get(f.file)!.split("\n");
		const at = new Set<number>();
		const spot = (needle: string) => { const i = text.get(f.file)!.indexOf(needle); if (needle.trim() && i >= 0) at.add(text.get(f.file)!.slice(0, i).split("\n").length); };
		const g = good.get(f.file)!.split("\n");
		at.add(bad.findIndex((l, i) => l !== g[i]) + 1);
		if (f.put.trim()) { at.clear(); spot(f.put); }
		for (const a of f.also ?? []) spot(a);
		const places = placesIn(next, `${p.main}.java`);
		// More than ten places is a listing, not an answer.
		const hit = new Set(places.map((x) => `${x.file}:${x.from}`)).size <= 10 && places.some((x) => x.file === f.file && x.to - x.from <= 8 && [...at].some((n) => n >= x.from - 1 && n <= x.to + 1));
		if (hit) return say("right", `names line ${[...at].join(" or ")} of ${f.file}`);
		const blames = /The cause:|[Ll]ikely (?:cause|place)|becomes `|→|Write the code that uses|Fix that method|Your code prints these rows at|the line to change/.test(next);
		return blames && places.length ? say("wrong", `it is line ${[...at].join(" or ")} of ${f.file}, the message names ${places.slice(0, 4).map((x) => `${x.file} ${x.from}`).join(", ")}`) : say("silent", `it is line ${[...at].join(" or ")} of ${f.file}`);
	} finally { rmSync(root, { recursive: true, force: true }); }
}

/** Half the machine: each part starts programs of its own. */
const PARTS = Array.from({ length: Math.max(2, Math.min(6, Math.floor(cpus().length / 2))) }, (_, i) => i);

async function main(): Promise<void> {
	const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
	const only = arg("only");
	const kindOnly = arg("kind");
	const wanted = FAULTS.filter((f) => (!only || only.split(",").some((o) => `${f.program}/${f.id}`.includes(o))) && (!kindOnly || (kindOnly === "build") === !!f.answer));
	const [part, of] = (arg("part") ?? "").split("/").map(Number);
	if (part === undefined || !of) {
		const parts = await Promise.all(PARTS.map((i) => new Promise<Verdict[]>((done, fail) => {
			const c = spawn(process.execPath, [process.argv[1]!, `--part=${i}/${PARTS.length}`, ...(only ? [`--only=${only}`] : []), ...(kindOnly ? [`--kind=${kindOnly}`] : [])], { stdio: ["ignore", "pipe", "inherit"] });
			let out = "";
			c.stdout.on("data", (d) => (out += d));
			c.on("close", (code) => (code ? fail(new Error(`part ${i} ended with ${code}`)) : done(JSON.parse(out.split("\n").filter(Boolean).at(-1)!) as Verdict[])));
		})));
		const all = parts.flat().sort((a, b) => a.id.localeCompare(b.id));
		mkdirSync("results/fault-score", { recursive: true });
		writeFileSync("results/fault-score/latest.json", JSON.stringify(all, null, 1));
		const base = path.join(DIR, "baseline.json");
		const before: Record<string, string> = existsSync(base) ? JSON.parse(readFileSync(base, "utf8")) : {};
		for (const kind of ["build", "run"] as const) {
			const k = all.filter((v) => v.kind === kind);
			console.log(`${kind}: ${k.length} faults — ${["right", "silent", "wrong", "unseen"].map((v) => `${v} ${k.filter((x) => x.verdict === v).length}`).join(", ")}`);
		}
		for (const v of all) {
			const was = before[v.id] && before[v.id] !== v.verdict ? ` (was ${before[v.id]})` : "";
			if (v.verdict !== "right" || was || only) console.log(`${v.verdict.padEnd(6)} ${v.id}${was}: ${v.why}${only ? `\n${v.next}\n` : ""}`);
		}
		if (process.argv.includes("--save")) writeFileSync(base, `${JSON.stringify(Object.fromEntries(all.map((v) => [v.id, v.verdict])), null, 1)}\n`);
		return;
	}
	const builder = path.join(tmpdir(), `kronyx-fast-build-${part}`);
	mkdirSync(builder, { recursive: true });
	writeFileSync(path.join(builder, "FastBuild.java"), BUILD);
	const made = spawnSync("javac", ["-d", builder, path.join(builder, "FastBuild.java")], { encoding: "utf8" });
	if (made.status) throw new Error(made.stderr);
	const out: Verdict[] = [];
	const mine = wanted.filter((_, i) => i % of === part);
	const right = new Map<string, Expected[]>();
	for (const f of mine) {
		const p = PROGRAMS.find((x) => x.id === f.program)!;
		if (!right.has(p.id)) right.set(p.id, await expected(p, builder));
		out.push(await scoreFault(f, p, right.get(p.id)!, builder));
	}
	// Exit only once it is written: a pipe takes 64 KB at a time.
	await new Promise<void>((done) => process.stdout.write(`${JSON.stringify(out)}\n`, () => done()));
	process.exit(0);
}
if (/faultScore\.mjs$/.test(process.argv[1] ?? "")) main().catch((e) => { console.error(e); process.exit(2); });
