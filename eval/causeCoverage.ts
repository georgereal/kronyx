/**
 * Cause coverage: for every failing functional check in every recorded run, does the Next line that the model read
 * next name a cause the harness computed (a corrected value, line or symbol), or does it only say "change the line
 * that prints it"? The question is asked across all logs at once, so each run's gap does not have to show up first.
 * Found 2026-12-26: the same-failure note named a streak with no cause (nemotron adv-pkg-r42).
 *
 *   npm run cause-coverage -- harvest [--results=results/ide-matrix]   scan every log, store in eval/profiles.sqlite
 *   npm run cause-coverage -- score                                    compare the latest scan with the one before
 *
 * The classifier is a heuristic over the Next text. It is judged by its unit tests (test/harness/causeCoverage.test.ts),
 * not by the model's replies.
 */
import Database from "better-sqlite3";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { shortCommand } from "../src/harness/tools/commandText";

export type NextClass = "cause" | "generic" | "absent" | "other";

const CAUSE = /(\bshould (?:give|be|print|read|expect)\b|\bbelongs?\b|\binstead of\b|\bprints `|\bdeclares it\b|\bcloses? (?:main|the class|class)\b|\bthe class is\b|\bcorrected line\b|\bReplace the line with\b|\bwould give\b|\bgives? `|\bis declared\b|\bis not declared\b|\bNo printed line matches\b)/i;
const GENERIC = /(say what you think|change the line that prints it|change the code( first)?\b|the change is not reaching|fix that error|change only what it names|or move on|the value comes from|do not run them again)/i;

/** The class of one Next line. A cause is a computed fact (a value, a line, a symbol); generic is advice with none. */
export function classifyNext(text: string | undefined): NextClass {
	if (!text) return "absent";
	const next = text.slice(text.lastIndexOf("Next")).slice(0, 900);
	if (!/^Next/.test(next)) return "absent";
	if (CAUSE.test(next)) return "cause";
	if (GENERIC.test(next)) return "generic";
	return "other";
}

/** The check's shape for grouping: its command's first word-group and the first line of its output, digits removed. */
export function signatureOf(command: string, detail: string): string {
	// The command the harness would show (its last segment, without the classpath): every Maven check shares the prefix.
	const cmd = shortCommand(command.replace(/\s*2>&1.*$/, ""), 60).replace(/\d+/g, "#");
	const first = (detail.split("\n")[0] ?? "").replace(/\s+/g, " ").trim().slice(0, 140).replace(/\d+/g, "#");
	return `${cmd} | ${first}`;
}

interface Event { matrix: string; run: string; seq: number; signature: string; nextClass: NextClass; excerpt: string }

/** The Next text of a request: its trailing state, where the harness puts Next. */
function nextTextOf(requestJson: string): string | undefined {
	const tail = requestJson.slice(-12_000);
	const i = tail.lastIndexOf("Next");
	return i < 0 ? undefined : tail.slice(i);
}

/** One log, streamed: each failing functional check (a streak counted once) and the Next line of the request after it. */
export async function scanLog(file: string, matrix: string, run: string): Promise<Event[]> {
	const out: Event[] = [];
	let pending: { seq: number; signature: string } | undefined;
	const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
	for await (const line of rl) {
		if (line.includes('"type":"check.result"')) {
			const e = JSON.parse(line) as { seq: number; ok: boolean; command?: string; detail?: string };
			if (e.ok) { pending = undefined; continue; }
			const signature = signatureOf(e.command ?? "", e.detail ?? "");
			// A streak of the same failure counts once: the first failing result before a request that reads it.
			if (!pending || pending.signature !== signature) pending = { seq: e.seq, signature };
			continue;
		}
		if (pending && line.includes('"type":"model.request"')) {
			const text = nextTextOf(line);
			const nextClass = classifyNext(text);
			out.push({ matrix, run, seq: pending.seq, signature: pending.signature, nextClass, excerpt: (text ?? "").slice(0, 300) });
			pending = undefined;
		}
	}
	return out;
}

export function logsUnder(root: string): Array<{ file: string; matrix: string; run: string }> {
	const found: Array<{ file: string; matrix: string; run: string }> = [];
	const walk = (dir: string, depth: number) => {
		if (depth > 5 || !existsSync(dir)) return;
		for (const name of readdirSync(dir)) {
			const p = path.join(dir, name);
			if (statSync(p).isDirectory()) walk(p, depth + 1);
			else if (name === "session.jsonl") found.push({ file: p, matrix: path.relative(root, dir).split(path.sep)[0] ?? "", run: path.relative(root, path.dirname(p)) });
		}
	};
	walk(root, 0);
	return found;
}

const DB_PATH = path.resolve(process.cwd(), "eval/profiles.sqlite");

function openStore(): Database.Database {
	const db = new Database(DB_PATH);
	db.exec(`
		CREATE TABLE IF NOT EXISTS cause_coverage_scans (
			scan_id INTEGER PRIMARY KEY AUTOINCREMENT,
			scanned_at TEXT NOT NULL,
			logs INTEGER NOT NULL,
			events INTEGER NOT NULL,
			cause INTEGER NOT NULL,
			generic INTEGER NOT NULL,
			absent INTEGER NOT NULL,
			other INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS cause_coverage_events (
			scan_id INTEGER NOT NULL,
			matrix TEXT NOT NULL,
			run TEXT NOT NULL,
			seq INTEGER NOT NULL,
			signature TEXT NOT NULL,
			next_class TEXT NOT NULL,
			excerpt TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS cause_coverage_events_scan ON cause_coverage_events(scan_id);
		CREATE TABLE IF NOT EXISTS cause_gap_shapes (
			scan_id INTEGER NOT NULL,
			signature TEXT NOT NULL,
			generic INTEGER NOT NULL,
			absent INTEGER NOT NULL,
			other INTEGER NOT NULL,
			cause INTEGER NOT NULL,
			runs INTEGER NOT NULL,
			example TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS cause_gap_shapes_scan ON cause_gap_shapes(scan_id);
	`);
	return db;
}

async function harvest(root: string): Promise<void> {
	const logs = logsUnder(root);
	const events: Event[] = [];
	for (const l of logs) events.push(...(await scanLog(l.file, l.matrix, l.run)));
	const db = openStore();
	const count = (c: NextClass) => events.filter((e) => e.nextClass === c).length;
	const scan = db.prepare("INSERT INTO cause_coverage_scans (scanned_at, logs, events, cause, generic, absent, other) VALUES (?,?,?,?,?,?,?)")
		.run(new Date().toISOString(), logs.length, events.length, count("cause"), count("generic"), count("absent"), count("other"));
	const scanId = Number(scan.lastInsertRowid);
	const insEvent = db.prepare("INSERT INTO cause_coverage_events (scan_id, matrix, run, seq, signature, next_class, excerpt) VALUES (?,?,?,?,?,?,?)");
	const shapes = new Map<string, { generic: number; absent: number; other: number; cause: number; runs: Set<string>; example: string }>();
	db.transaction(() => {
		for (const e of events) {
			insEvent.run(scanId, e.matrix, e.run, e.seq, e.signature, e.nextClass, e.excerpt);
			const s = shapes.get(e.signature) ?? { generic: 0, absent: 0, other: 0, cause: 0, runs: new Set<string>(), example: e.excerpt };
			s[e.nextClass === "generic" ? "generic" : e.nextClass === "absent" ? "absent" : e.nextClass === "cause" ? "cause" : "other"]++;
			s.runs.add(e.run);
			shapes.set(e.signature, s);
		}
		const insShape = db.prepare("INSERT INTO cause_gap_shapes (scan_id, signature, generic, absent, other, cause, runs, example) VALUES (?,?,?,?,?,?,?,?)");
		for (const [signature, s] of shapes) insShape.run(scanId, signature, s.generic, s.absent, s.other, s.cause, s.runs.size, s.example);
	})();
	console.log(`scan ${scanId}: ${logs.length} logs, ${events.length} failing checks read by a request → cause ${count("cause")}, generic ${count("generic")}, absent ${count("absent")}, other ${count("other")}`);
	db.close();
}

function score(): void {
	const db = openStore();
	const scans = db.prepare("SELECT * FROM cause_coverage_scans ORDER BY scan_id DESC LIMIT 2").all() as Array<Record<string, number | string>>;
	if (!scans.length) {
		console.log("no scans yet: run harvest");
		db.close();
		return;
	}
	const [latest, prior] = scans;
	const pct = (s: Record<string, number | string>) => (Number(s.events) ? Math.round((100 * Number(s.cause)) / Number(s.events)) : 0);
	console.log(`latest scan ${latest!.scan_id}: ${pct(latest!)}% of ${latest!.events} failing checks named a computed cause (generic ${latest!.generic}, absent ${latest!.absent}, other ${latest!.other})`);
	if (prior) console.log(`prior scan ${prior.scan_id}: ${pct(prior)}% of ${prior.events} (generic ${prior.generic}, absent ${prior.absent}, other ${prior.other})`);
	const top = db.prepare("SELECT signature, generic, absent, runs, example FROM cause_gap_shapes WHERE scan_id = ? AND cause = 0 ORDER BY generic + absent DESC LIMIT 12").all(latest!.scan_id) as Array<{ signature: string; generic: number; absent: number; runs: number; example: string }>;
	console.log("\nGap shapes (no computed cause in the Next line), most frequent first:");
	for (const t of top) console.log(`  ${String(t.generic + t.absent).padStart(4)}× in ${t.runs} run(s)  ${t.signature}`);
	db.close();
}

function main(): void {
	const [cmd = "score", ...rest] = process.argv.slice(2);
	const arg = (k: string) => rest.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	if (cmd === "harvest") {
		harvest(arg("results") ?? path.join("results", "ide-matrix")).catch((err) => {
			console.error(err);
			process.exit(1);
		});
		return;
	}
	if (cmd === "file") {
		// One log (a replay, say): the same classes, without storing anything.
		const file = arg("log");
		if (!file) throw new Error("usage: cause-coverage file --log=<session.jsonl>");
		void scanLog(file, "replay", path.basename(path.dirname(file))).then((events) => {
			const count = (c: NextClass) => events.filter((e) => e.nextClass === c).length;
			console.log(`${file}: ${events.length} failing checks read by a request → cause ${count("cause")}, generic ${count("generic")}, absent ${count("absent")}, other ${count("other")}`);
		});
		return;
	}
	score();
}

if (process.argv[1] && /causeCoverage\.(m?js|ts)$/.test(process.argv[1])) main();
