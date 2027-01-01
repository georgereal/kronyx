/**
 * Hint corpus: every javac error the recorded runs hit, with the file as it was at that build and the fix that worked,
 * so compile hints are measured against real errors offline instead of one live run at a time.
 *
 *   npm run hint-corpus -- harvest [--results=results/ide-matrix] [--jobs=4]   rebuild cases from recorded runs
 *   npm run hint-corpus -- score [--all] [--compile] [--only=<regex>] [--jobs=4] [--update-baseline]      score today's hints against the corpus
 *   npm run hint-corpus -- review [--status=candidate]                         list fixes for approval
 *   npm run hint-corpus -- classpath                                           snapshot the project's dependency classes
 *   npm run hint-corpus -- approve <fixId,...> | reject <fixId,...> [--note=…]
 *
 * Harvest replays each recorded run's file writes, for real, into a fresh copy of the project repo
 * (KRONYX_EVAL_PROJECT_REPO, as the scenarios do), and at each failed build compiles that copy with Maven. A case is
 * kept only when Maven reports exactly the recorded errors for the files they name, so a replay that drifted from the
 * recording (a shell write the log does not hold, a repo changed since) never becomes a case. A fix is taken from the
 * run only where the code later built green: the lines that changed at the error between the failing file and the
 * first green one. It stays a `candidate` until a person approves it; a green build is not proof of a correct fix
 * (nemotron adv-v10-plan-r16 compiled line 96 with `Double.parseDouble(name) == 0 ? 0 : 0`).
 *
 * Score reads only the corpus: no model, no Maven unless --compile.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { BuildError as CompileError } from "../src/languages";
import { compileErrors } from "../src/languages/java/compileHints";
import { leftoversIn, stripWorkingOutInput } from "../src/harness/tools/leftovers";
import { createFileTools, noteShownLines } from "../src/tools/fileTools";
import { workspaceCopy } from "./engine";
import { loadProjectRepo } from "./scenarios";
import { classpathIndex } from "../src/languages/java/classpathFacts";
import { BASELINE, CASES, CLASSPATH, CORPUS_DIR, blob, loadCases, loadFixes, putBlob, saveFixes, scoreCorpus, sha, summarize, messageClass, type CorpusCase, type CorpusFix, type ErrorScore, fixAt, fixRelevant } from "./hintCorpusScore";

// ── Harvest ─────────────────────────────────────────────────────────────────────────────────────────────────────

const WRITE_TOOLS = new Set(["write_file", "edit_file", "replace_lines", "undo_edit", "insert_lines", "append_file", "file_editor"]);
const BUILD_CMD = /\bmvn\b|\bgradlew?\b|\bjavac\b/;

/** Workspace-relative form of a path a call or a build output used: eval workspaces are temp dirs, in-place runs
 *  the repo itself. */
function rel(p: string, repo: string): string {
	let r = p.replace(/\\/g, "/");
	if (r.startsWith(repo + "/")) r = r.slice(repo.length + 1);
	r = r.replace(/^.*?\/kronyx-eval-ws-[^/]+\//, "");
	if (r.startsWith("/")) {
		const m = /\/((?:src|test|app|lib)\/.*)$/.exec(r);
		if (m) r = m[1]!;
	}
	return r.replace(/^\.\//, "");
}

interface Snapshot { seq: number; ok: boolean; by: "harness" | "model"; command: string; output: string; texts: Map<string, string>; edits: number; tainted: Set<string> }

function run(cmd: string, args: string[], cwd: string, timeoutMs = 180_000): Promise<{ code: number; output: string }> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { cwd, env: process.env });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("close", (code) => (clearTimeout(t), resolve({ code: code ?? 1, output: out })));
	});
}

const errorKey = (e: CompileError) => `${e.path.split("/").pop()}:${e.line}:${e.message}`;

/** Maven's errors for the workspace as it is, compared with the recorded ones on the files the recording names. */
async function reproduces(root: string, recorded: CompileError[]): Promise<{ match: boolean; output: string }> {
	rmSync(path.join(root, "target"), { recursive: true, force: true });
	const r = await run("mvn", ["-q", "-o", "test-compile"], root);
	const files = new Set(recorded.map((e) => e.path.split("/").pop()));
	const ours = new Set(compileErrors(r.output).filter((e) => files.has(e.path.split("/").pop())).map(errorKey));
	const want = new Set(recorded.map(errorKey));
	return { match: r.code !== 0 && ours.size === want.size && [...want].every((k) => ours.has(k)), output: r.output };
}

async function passes(root: string): Promise<boolean> {
	rmSync(path.join(root, "target"), { recursive: true, force: true });
	return (await run("mvn", ["-q", "-o", "test-compile"], root)).code === 0;
}

/** Replays one run's writes into a repo copy; returns the snapshot at every build, with verified failing ones. */
async function replayRun(session: string, repo: string, log: (s: string) => void): Promise<{ cases: CorpusCase[]; fixes: CorpusFix[] }> {
	const events = readFileSync(session, "utf8").split("\n").filter(Boolean).flatMap((l) => {
		try {
			return [JSON.parse(l) as Record<string, unknown>];
		} catch {
			return [];
		}
	});
	const hasErrors = events.some((e) => (e.type === "harness.check" || e.type === "tool.finished") && /\.java:\[\d+,\d+\]|\.java:\d+: error:/.test(String(e.output ?? "")));
	if (!hasErrors) return { cases: [], fixes: [] };
	const root = workspaceCopy(repo);
	const tools = new Map(createFileTools({ root } as never).map((t) => [t.name, t]));
	const original = new Map<string, string | undefined>();
	const texts = new Map<string, string>();
	const tainted = new Set<string>();
	const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
	const snaps: Snapshot[] = [];
	let edits = 0;
	const readNow = (p: string) => (existsSync(path.join(root, p)) ? readFileSync(path.join(root, p), "utf8") : undefined);
	const track = (p: string) => {
		if (!original.has(p)) original.set(p, readNow(p));
	};
	try {
		for (const e of events) {
			if (e.type === "model.response") {
				for (const c of (e.toolCalls as Array<{ callId: string; name: string; input: unknown }>) ?? []) calls.set(c.callId, { name: c.name, input: (c.input && typeof c.input === "object" ? c.input : {}) as Record<string, unknown> });
				continue;
			}
			if (e.type === "workspace.changed") {
				for (const ch of (e.changes as Array<{ path: string; kind?: string; content?: string }>) ?? []) {
					const p = rel(ch.path, repo);
					track(p);
					if (ch.kind === "deleted") rmSync(path.join(root, p), { force: true });
					else if (typeof ch.content === "string") {
						mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
						writeFileSync(path.join(root, p), ch.content);
						tainted.delete(p);
					} else tainted.add(p);
					const now = readNow(p);
					if (now !== undefined) texts.set(p, now);
					else texts.delete(p);
				}
				continue;
			}
			if (e.type === "tool.finished") {
				const call = calls.get(String(e.callId));
				const output = String(e.output ?? "");
				if (call && WRITE_TOOLS.has(call.name) && (e.ok === true || /applied [1-9]\d* of \d+ edits/.test(output))) {
					const p = typeof call.input.path === "string" ? rel(call.input.path, repo) : undefined;
					const tool = tools.get(call.name);
					if (p && tool) {
						track(p);
						let input: Record<string, unknown> = { ...call.input, path: p };
						if (/\[harness: \d+ lines? of working-out comments were left out/.test(output)) input = stripWorkingOutInput(input, p, original.get(p)).input;
						const before = readNow(p);
						if (before !== undefined) noteShownLines(root, p, 1, before.split("\n").length);
						try {
							await tool.execute(input as never, { agentId: "hint-corpus", iteration: 1 } as never);
						} catch {
							tainted.add(p);
						}
						const now = readNow(p);
						if (now !== undefined) texts.set(p, now);
						edits++;
					}
				}
				// A model-run build: its output is the recording's verdict.
				const cmd = call?.name === "run_command" ? String(call.input.command ?? "") : "";
				if (cmd && BUILD_CMD.test(cmd)) {
					const errs = compileErrors(output);
					const ok = e.ok === true && !errs.length && !/BUILD FAILURE|COMPILATION ERROR/.test(output);
					if (errs.length || ok) snaps.push({ seq: Number(e.seq), ok, by: "model", command: cmd, output, texts: new Map(texts), edits, tainted: new Set(tainted) });
				}
				continue;
			}
			if (e.type === "harness.check" && e.check === "build" && typeof e.ok === "boolean") {
				snaps.push({ seq: Number(e.seq), ok: e.ok, by: "harness", command: String(e.command ?? "mvn -q test-compile"), output: String(e.output ?? ""), texts: new Map(texts), edits, tainted: new Set(tainted) });
			}
		}
		// Verify failing snapshots by compiling the state they had. Replaying again per snapshot would be exact but
		// slow; instead the texts captured at the snapshot are written over a clean copy.
		const cases: CorpusCase[] = [];
		const fixes: CorpusFix[] = [];
		const verifyRoot = workspaceCopy(repo);
		const writeState = (s: Snapshot) => {
			for (const [p, orig] of original) {
				const target = path.join(verifyRoot, p);
				const text = s.texts.get(p) ?? orig;
				if (text === undefined) rmSync(target, { force: true });
				else {
					mkdirSync(path.dirname(target), { recursive: true });
					writeFileSync(target, text);
				}
			}
		};
		const seen = new Map<string, boolean>();
		try {
			for (let i = 0; i < snaps.length; i++) {
				const s = snaps[i]!;
				if (s.ok) continue;
				const errs = compileErrors(s.output);
				if (!errs.length) continue;
				const errFiles = new Set(errs.map((x) => x.path.split("/").pop()));
				const files = [...s.texts.keys()];
				if (files.some((p) => s.tainted.has(p) && errFiles.has(p.split("/").pop()))) continue;
				const stateKey = sha(JSON.stringify([...s.texts].sort()) + errs.map(errorKey).join("|"));
				let ok = seen.get(stateKey);
				if (ok === undefined) {
					writeState(s);
					ok = (await reproduces(verifyRoot, errs)).match;
					seen.set(stateKey, ok);
					if (!ok) {
						log(`  ${path.basename(path.dirname(path.dirname(path.dirname(session))))} seq ${s.seq}: Maven did not reproduce the recorded errors — not a case`);
						continue;
					}
				} else if (!ok) continue;
				// Error files the run never wrote are read from the repo copy.
				const fileHashes: Record<string, string> = {};
				for (const [p, t] of s.texts) fileHashes[p] = putBlob(t);
				for (const ef of errs) {
					const p = files.find((f) => f.split("/").pop() === ef.path.split("/").pop());
					if (!p) {
						const fromRepo = ef.path && existsSync(path.join(verifyRoot, ef.path)) ? readFileSync(path.join(verifyRoot, ef.path), "utf8") : undefined;
						if (fromRepo) fileHashes[ef.path] = putBlob(fromRepo);
					}
				}
				const id = sha(stateKey).slice(0, 12);
				const c: CorpusCase = { id, run: path.relative(process.cwd(), session), seq: s.seq, by: s.by, command: s.command, output: cutOutput(s.output), errors: errs, files: fileHashes };
				cases.push(c);
				// The fix: the first later green build in this run, compiled to confirm it is green as replayed.
				const green = snaps.slice(i + 1).find((x) => x.ok);
				if (!green) continue;
				writeState(green);
				if (!(await passes(verifyRoot))) continue;
				for (const err of errs) {
					const p = files.find((f) => f.split("/").pop() === err.path.split("/").pop());
					if (!p) continue;
					const a = s.texts.get(p)!.split("\n");
					const b = (green.texts.get(p) ?? "").split("\n");
					const f = fixAt(a, b, err.line);
					if (!f || !fixRelevant(f, { message: err.message, ...(err.detail.symbol ? { symbol: err.detail.symbol } : {}) }, a[err.line - 1])) continue;
					const flags: string[] = [];
					if (leftoversIn(p, f.after.join("\n")).some((x) => x.kind === "noop")) flags.push("computes-nothing");
					if (f.before.length > 4 || f.after.length > 4) flags.push("large");
					if (green.edits - s.edits > 3) flags.push(`edits-to-green:${green.edits - s.edits}`);
					fixes.push({
						id: sha(`${id}|${errorKey(err)}`).slice(0, 10),
						caseId: id,
						error: { path: p, line: err.line, message: err.message, ...(err.detail.symbol ? { symbol: err.detail.symbol } : {}) },
						at: f.at,
						before: f.before,
						after: f.after,
						where: f.where,
						origin: "run",
						status: "candidate",
						flags,
						editsToGreen: green.edits - s.edits,
					});
				}
			}
		} finally {
			rmSync(verifyRoot, { recursive: true, force: true });
		}
		return { cases, fixes };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** The build output's error lines with what javac prints under them, capped. */
function cutOutput(output: string): string {
	const lines = output.split("\n");
	const keep = new Set<number>();
	lines.forEach((l, i) => {
		if (/\.java:\[\d+,\d+\]|\.java:\d+: error:/.test(l)) for (let k = i; k < Math.min(lines.length, i + 8); k++) keep.add(k);
	});
	return [...keep].sort((a, b) => a - b).map((i) => lines[i]).join("\n").slice(0, 20_000);
}

async function harvest(resultsDir: string, jobs: number): Promise<void> {
	const repo = loadProjectRepo();
	if (!repo || !existsSync(repo)) throw new Error("hint-corpus harvest needs KRONYX_EVAL_PROJECT_REPO in .env.eval (the project the recorded runs worked on)");
	const sessions: string[] = [];
	const walk = (d: string) => {
		for (const f of readdirSync(d)) {
			const p = path.join(d, f);
			if (statSync(p).isDirectory()) walk(p);
			else if (f === "session.jsonl") sessions.push(p);
		}
	};
	walk(resultsDir);
	sessions.sort();
	console.log(`hint-corpus: ${sessions.length} recorded runs under ${resultsDir}`);
	mkdirSync(CASES, { recursive: true });
	const existing = new Map(loadFixes().map((f) => [f.id, f]));
	const allCases = new Map<string, CorpusCase>();
	const allFixes = new Map<string, CorpusFix>();
	let next = 0;
	let done = 0;
	const worker = async () => {
		while (next < sessions.length) {
			const s = sessions[next++]!;
			try {
				const r = await replayRun(s, repo, (l) => console.log(l));
				for (const c of r.cases) if (!allCases.has(c.id)) allCases.set(c.id, c);
				for (const f of r.fixes) if (!allFixes.has(f.id)) allFixes.set(f.id, f);
				if (r.cases.length) console.log(`  ${path.relative(resultsDir, path.dirname(s))}: ${r.cases.length} cases, ${r.fixes.length} fixes`);
			} catch (err) {
				console.log(`  ${s}: replay failed — ${err instanceof Error ? err.message : String(err)}`);
			}
			done++;
			if (done % 20 === 0) console.log(`hint-corpus: ${done}/${sessions.length} runs`);
		}
	};
	await Promise.all(Array.from({ length: jobs }, worker));
	for (const c of allCases.values()) writeFileSync(path.join(CASES, `${c.id}.json`), `${JSON.stringify(c, null, 1)}\n`);
	// A person's verdict on a fix survives a re-harvest; new fixes arrive as candidates.
	const fixes = [...allFixes.values()].map((f) => {
		const prev = existing.get(f.id);
		return prev ? { ...f, status: prev.status, ...(prev.note ? { note: prev.note } : {}) } : f;
	});
	// A fix this pass did not find again is kept while its case is on disk: today's tools replay old runs to other
	// file states (a backslash correction, a bracket refusal), and a re-harvest dropped 16 approved and 5 rejected
	// fixes on 2026-12-25. Cases are never deleted, so neither are their fixes or a person's verdict on them.
	for (const prev of existing.values()) if (!allFixes.has(prev.id) && (prev.origin === "author" || existsSync(path.join(CASES, `${prev.caseId}.json`)))) fixes.push(prev);
	saveFixes(fixes.sort((a, b) => a.id.localeCompare(b.id)));
	console.log(`hint-corpus: ${allCases.size} cases, ${fixes.length} fixes (${fixes.filter((f) => f.status === "approved").length} approved) → ${path.relative(process.cwd(), CORPUS_DIR)}`);
}

/** Applies each case's corrected lines to the case's files over a repo copy and compiles: did the hinted errors go? */
/** The project's dependency classes, as the loop's `classpathIndex` lists them, so scoring needs no Maven. */
async function snapshotClasspath(): Promise<void> {
	const repo = loadProjectRepo();
	if (!repo) throw new Error("classpath needs KRONYX_EVAL_PROJECT_REPO");
	const root = workspaceCopy(repo);
	try {
		const index = await classpathIndex(root);
		if (!index) throw new Error("could not resolve the project's Maven classpath (offline)");
		const classes = [...index.classes.keys()].sort();
		writeFileSync(CLASSPATH, `${JSON.stringify({ complete: index.complete === true, classes })}\n`);
		console.log(`classpath: ${classes.length} classes${index.complete ? "" : " (partial: some jars not listed)"} → ${path.relative(process.cwd(), CLASSPATH)}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function compileCheck(cases: CorpusCase[], scores: ErrorScore[], jobs: number): Promise<void> {
	const repo = loadProjectRepo();
	if (!repo) throw new Error("--compile needs KRONYX_EVAL_PROJECT_REPO");
	let fixed = 0;
	let tried = 0;
	const check = async (c: CorpusCase): Promise<void> => {
		const mine = scores.filter((s) => s.caseId === c.id && s.edits?.length);
		if (!mine.length) return;
		const root = workspaceCopy(repo);
		try {
			const texts = new Map(Object.entries(c.files).map(([p, h]) => [p, blob(h)]));
			const made = new Set<string>();
			for (const s of mine) {
				const base = s.error.split(":")[0]!;
				// Each line where the hint puts it: a declaration's line written over the failing one hides the error.
				for (const edit of s.edits!) {
					const p = [...texts.keys()].find((x) => x.split("/").pop() === (edit.file ?? base));
					if (!p) continue;
					const ls = texts.get(p)!.split("\n");
					const was = ls[edit.line - 1] ?? "";
					// Two errors in one method have the one `try`.
					if (edit.add && made.has(`${p}:${edit.line}:${edit.text}`)) continue;
					made.add(`${p}:${edit.line}:${edit.text}`);
					ls[edit.line - 1] = edit.add === "end" ? `${was} ${edit.text}` : edit.add === "start" ? `${edit.text} ${was}` : /^\s*/.exec(was)![0] + edit.text;
					texts.set(p, ls.join("\n"));
				}
			}
			for (const [p, t] of texts) {
				mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
				writeFileSync(path.join(root, p), t);
			}
			const r = await run("mvn", ["-q", "-o", "test-compile"], root);
			const after = new Set(compileErrors(r.output).map((e) => `${e.path.split("/").pop()}:${e.line}:${e.message}`));
			for (const s of mine) {
				tried++;
				const gone = ![...after].some((k) => k.startsWith(`${s.error}:${s.message}`));
				if (gone) fixed++;
				else console.log(`  compile: ${c.id} ${s.error} still fails after the hint's line: ${s.message}`);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};
	const queue = [...cases];
	await Promise.all(Array.from({ length: jobs }, async () => { for (let c = queue.shift(); c; c = queue.shift()) await check(c); }));
	console.log(`compile check: ${fixed}/${tried} corrected lines removed their error`);
}

function printScore(scores: ErrorScore[], all: boolean): void {
	const s = summarize(scores);
	console.log(`cases ${s.cases}, errors ${s.errors}: hinted ${s.hinted} (with a corrected line ${s.corrected}), no hint ${s.none}`);
	console.log(`errors with a fix ${s.withFix}: exact ${s.exact}, different ${s.different}, no hint ${s.fixNone}`);
	// The errors with no hint, by kind, most frequent first: where the next rule pays most.
	const byClass = new Map<string, { n: number; example: ErrorScore }>();
	for (const x of scores.filter((x) => x.verdict === "none")) {
		const k = messageClass(x.message);
		const cur = byClass.get(k);
		byClass.set(k, { n: (cur?.n ?? 0) + 1, example: cur?.example ?? x });
	}
	console.log("\nno hint, by message (most frequent first):");
	for (const [k, v] of [...byClass].sort((a, b) => b[1].n - a[1].n).slice(0, all ? 100 : 20)) console.log(`  ${String(v.n).padStart(4)}  ${k}   e.g. ${v.example.caseId} ${v.example.error}`);
	const diff = scores.filter((x) => x.verdict === "different");
	if (diff.length) {
		console.log("\ncorrected line differs from the fix (wrong hint, or a second correct fix):");
		for (const d of diff.slice(0, all ? 200 : 20)) console.log(`  ${d.caseId} ${d.error} ${d.message}\n    hint: ${d.corrected}\n    fix:  ${d.fix!.after.join(" ⏎ ")}`);
	}
}

function review(status: string): void {
	const cases = new Map(loadCases().map((c) => [c.id, c]));
	const fixes = loadFixes().filter((f) => status === "all" || f.status === status);
	for (const f of fixes) {
		const c = cases.get(f.caseId);
		console.log(`\n[${f.id}] ${f.status}${f.flags.length ? `  flags: ${f.flags.join(", ")}` : ""}  (${c?.run ?? "?"} seq ${c?.seq})`);
		console.log(`  ${f.error.path.split("/").pop()} line ${f.error.line}: ${f.error.message}${f.error.symbol ? ` (${f.error.symbol})` : ""}`);
		console.log(`  fix ${f.where} at line ${f.at}:`);
		for (const l of f.before) console.log(`    - ${l}`);
		for (const l of f.after) console.log(`    + ${l}`);
	}
	console.log(`\n${fixes.length} fix(es)`);
}

/** Drops candidate fixes whose change does not bear on their error (`fixRelevant`), as a re-harvest would; approved
 *  and rejected fixes stay as they are, and any of them the rule would have dropped is listed. */
function prune(dry: boolean): void {
	const fixes = loadFixes();
	const cases = new Map(loadCases().map((c) => [c.id, c]));
	const sourceOf = (f: CorpusFix): string | undefined => {
		const c = cases.get(f.caseId);
		const h = c && Object.entries(c.files).find(([p]) => p.split("/").pop() === f.error.path.split("/").pop())?.[1];
		return h ? blob(h).split("\n")[f.error.line - 1] : undefined;
	};
	const off = fixes.filter((f) => !fixRelevant(f, f.error, sourceOf(f)));
	const drop = off.filter((f) => f.status === "candidate");
	for (const f of off.filter((x) => x.status !== "candidate")) console.log(`  ${f.status} ${f.id} would not be found now: ${f.error.path.split("/").pop()}:${f.error.line} ${f.error.message.slice(0, 70)}`);
	console.log(`${drop.length} candidate fix(es) unrelated to their error${dry ? "" : " — removed"}; ${off.length - drop.length} reviewed ones listed above`);
	if (!dry) saveFixes(fixes.filter((f) => !drop.includes(f)));
}

function setStatus(ids: string[], status: "approved" | "rejected", note?: string): void {
	const fixes = loadFixes();
	let n = 0;
	for (const f of fixes) if (ids.includes(f.id)) (f.status = status), (n += 1), note && (f.note = note);
	saveFixes(fixes);
	console.log(`${n} fix(es) ${status}`);
}

async function main(): Promise<void> {
	const [cmd, ...rest] = process.argv.slice(2);
	const arg = (k: string) => rest.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	const flag = (k: string) => rest.includes(`--${k}`);
	if (cmd === "harvest") return harvest(path.resolve(arg("results") ?? "results/ide-matrix"), Number(arg("jobs") ?? 4));
	if (cmd === "score") {
		const cases = loadCases();
		const only = arg("only");
		const scores = scoreCorpus(cases, loadFixes(), { candidates: flag("candidates") }).filter((x) => !only || new RegExp(only).test(`${x.message} ${x.hint ?? ""}`));
		printScore(scores, flag("all"));
		if (flag("compile")) await compileCheck(cases, scores, Number(arg("jobs") ?? 4));
		if (flag("update-baseline")) {
			writeFileSync(BASELINE, `${JSON.stringify(summarize(scoreCorpus(cases, loadFixes())), null, 1)}\n`);
			console.log(`baseline written: ${path.relative(process.cwd(), BASELINE)}`);
		}
		return;
	}
	if (cmd === "review") return review(arg("status") ?? "candidate");
	if (cmd === "classpath") return snapshotClasspath();
	if (cmd === "prune") return prune(flag("dry"));
	if (cmd === "approve" || cmd === "reject") return setStatus((rest[0] ?? "").split(",").filter(Boolean), cmd === "approve" ? "approved" : "rejected", arg("note"));
	console.error("usage: hint-corpus harvest|score|review|approve|reject|prune (see eval/hintCorpus.ts)");
	process.exit(2);
}

if (process.argv[1] && /hintCorpus\.(?:m?js|ts)$/.test(process.argv[1])) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
