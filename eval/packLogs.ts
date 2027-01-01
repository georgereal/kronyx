/**
 * One zip with the logs behind the failing cases of a replay score, so a failure can be replayed on another machine
 * instead of being guessed at from the report's excerpts. Local only: it is written beside the report and sent nowhere.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

/** Credentials that may sit in a command or its output. */
export const redact = (s: string): string => s
	.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{30,}/g, "[redacted]")
	.replace(/\b((?:[A-Z0-9]+_)*(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*[=:]\s*(?:\\?["'])?)[^\s"'\\,;$]{8,}/g, "$1[redacted]")
	.replace(/\bBearer\s+[\w.~+/-]{16,}/g, "Bearer [redacted]");

/** The logs to send: one per kind of failure in turn, newest first, so a cap costs the common kinds their repeats and
 *  never a rare kind its only log. */
export function pickLogs(kinds: ReadonlyMap<string, readonly string[]>, sizeOf: (run: string) => number, maxBytes: number): string[] {
	const queues = [...kinds.values()].map((runs) => [...new Set([...runs].reverse())]).sort((a, b) => a.length - b.length);
	const picked = new Set<string>();
	let used = 0;
	for (let i = 0; queues.some((q) => i < q.length); i++) for (const q of queues) {
		const run = q[i];
		if (run === undefined || picked.has(run) || used + sizeOf(run) > maxBytes) continue;
		picked.add(run);
		used += sizeOf(run);
	}
	return [...picked];
}

const PROJECT_FILE = /\.(?:java|xml|csv|xlsx|properties|md|gradle|kts|json|ts|js|py|go|mod)$|(?:^|\/)(?:mvnw|gradlew)$/;
const SKIP = /^(?:target|build|dist|out|node_modules)$|^\./;

/** The project's own sources and inputs: no dot files (so no .env), no build output, nothing large. */
export function projectFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (rel: string) => {
		for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
			if (SKIP.test(e.name)) continue;
			const p = rel ? `${rel}/${e.name}` : e.name;
			if (e.isDirectory()) walk(p);
			else if (e.isFile() && PROJECT_FILE.test(p) && statSync(path.join(root, p)).size <= 400_000) out.push(p);
		}
	};
	walk("");
	return out;
}

/** What a run left beside its log: how it ended, which gates it passed, and its trace. */
const SIDECARS = ["eval-done.json", "gates.json", "postrun.json", "report.json", "trace.md"];

export interface RunSummary { run: string; at: number; status: string; gates?: { pass: number; total: number; failed: string[] }; minutes?: number; turns: number; edits?: { sent: number; refused: number } }

/** How one run ended, from the files the eval wrote; a run without them says so instead of reading as a pass. */
export function summarize(run: string, file: string): RunSummary {
	const json = (name: string): unknown => {
		try { return JSON.parse(readFileSync(path.join(path.dirname(file), name), "utf8")); } catch { return undefined; }
	};
	const done = json("eval-done.json") as { status?: unknown } | undefined;
	const list = json("gates.json");
	const gates = Array.isArray(list) ? (list as Array<{ pass?: boolean; name?: string }>) : undefined;
	let turns = 0;
	const edits = { sent: 0, refused: 0 };
	let first: number | undefined;
	let last: number | undefined;
	for (const l of readFileSync(file, "utf8").split("\n")) {
		if (/"type":"model\.response"/.test(l)) turns++;
		if (/"type":"tool\.finished"/.test(l) && /"name":"(?:edit_file|replace_lines|undo_edit|write_file|append_file|insert_lines)"/.test(l)) {
			edits.sent++;
			if (/"ok":false/.test(l)) edits.refused++;
		}
		// The log can be cut mid-line when a run was stopped.
		const at = Number(/"at":(\d{12,})/.exec(l.slice(-300))?.[1] ?? /"at":(\d{12,})/.exec(l.slice(0, 300))?.[1]);
		if (at) { first ??= at; last = at; }
	}
	return {
		run, at: statSync(file).mtimeMs, status: done ? String(done.status ?? "ended") : "no result file (stopped or still running)", turns, ...(edits.sent ? { edits } : {}),
		...(gates ? { gates: { pass: gates.filter((g) => g.pass).length, total: gates.length, failed: gates.filter((g) => !g.pass).map((g) => String(g.name)) } } : {}),
		...(first !== undefined && last !== undefined ? { minutes: Math.round((last - first) / 6000) / 10 } : {}),
	};
}

export function renderLatest(runs: readonly RunSummary[]): string {
	return [
		`Latest runs (newest first; their full logs are in the zip):`, "",
		"| run | ended | gates passed | turns | edits refused | minutes |", "|---|---|---|---|---|---|",
		...runs.map((r) => `| ${r.run} | ${r.status} | ${r.gates ? `${r.gates.pass}/${r.gates.total}` : "?"} | ${r.turns} | ${r.edits ? `${r.edits.refused} of ${r.edits.sent}` : "-"} | ${r.minutes ?? "?"} |`),
		...runs.filter((r) => r.gates?.failed.length).flatMap((r) => ["", `Not passed in ${r.run}: ${r.gates!.failed.join("; ")}`]),
	].join("\n");
}

/** An attachment has to fit in a chat. */
const MAX_ZIP = 20 * 1024 * 1024;

/** The copy of each request as it went over the wire is more than half of a log, and nothing replays it. The event stays,
 *  emptied: a reader checks that the event numbers have no gap. */
const withoutWire = (log: string): string => log.split("\n").map((l) => {
	if (!/"type":"model\.wire"/.test(l.slice(0, 200))) return l;
	try {
		const e = JSON.parse(l) as Record<string, unknown>;
		return e.type === "model.wire" ? JSON.stringify({ ...e, wire: {} }) : l;
	} catch {
		return l;
	}
}).join("\n");

export interface Packed { file: string; logs: number; of: number; bytes: number; projectFiles: number }

export function packLogs(o: { out: string; report: string; kinds: ReadonlyMap<string, readonly string[]>; fileOf: ReadonlyMap<string, string>; project?: string; latest?: readonly string[] }): Packed | string {
	const latest = (o.latest ?? []).filter((r) => o.fileOf.has(r));
	const of = new Set([...latest, ...[...o.kinds.values()].flat()]).size;
	// Whatever happens below, an older zip must not be left to be sent as this one (2026-12-27: it was).
	rmSync(path.resolve(o.out), { force: true });
	const sizeOf = (run: string) => (o.fileOf.has(run) ? statSync(o.fileOf.get(run)!).size : 0);
	const files = o.project ? projectFiles(o.project) : [];
	for (let max = 4096 * 1024 * 1024; max > 1024 * 1024; max /= 2) {
		const dir = mkdtempSync(path.join(tmpdir(), "kronyx-pack-"));
		try {
			// The newest runs always go, pass or fail; the cap is for the older ones.
			const runs = [...new Set([...latest, ...pickLogs(o.kinds, sizeOf, max).filter((r) => o.fileOf.has(r))])];
			for (const run of runs) {
				const to = path.join(dir, "logs", run, "session.jsonl");
				mkdirSync(path.dirname(to), { recursive: true });
				writeFileSync(to, redact(withoutWire(readFileSync(o.fileOf.get(run)!, "utf8"))));
				if (latest.includes(run)) for (const name of SIDECARS) {
					const from = path.join(path.dirname(o.fileOf.get(run)!), name);
					if (existsSync(from)) writeFileSync(path.join(path.dirname(to), name), redact(readFileSync(from, "utf8")));
				}
			}
			for (const f of files) {
				mkdirSync(path.dirname(path.join(dir, "project", f)), { recursive: true });
				copyFileSync(path.join(o.project!, f), path.join(dir, "project", f));
			}
			copyFileSync(o.report, path.join(dir, "report.md"));
			// Each request repeats the one before it. zip looks 32 KB back and cannot see that; xz can (51 MB of logs: 10.7 MB as
			// a zip, 0.35 MB as tar.xz). The zip around it is what a chat accepts.
			execFileSync("tar", ["-cJf", "logs.tar.xz", "logs"], { cwd: dir, env: { ...process.env, XZ_OPT: "-6 -T0", COPYFILE_DISABLE: "1" } });
			rmSync(path.join(dir, "logs"), { recursive: true, force: true });
			const zip = path.resolve(o.out);
			rmSync(zip, { force: true });
			execFileSync("zip", ["-q", "-r", "-9", zip, "."], { cwd: dir });
			const bytes = statSync(zip).size;
			if (bytes <= MAX_ZIP) return { file: o.out, logs: runs.length, of, bytes, projectFiles: files.length };
		} catch (err) {
			return `not packed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	return "not packed: the logs do not fit in 20 MB";
}
