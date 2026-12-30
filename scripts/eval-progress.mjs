#!/usr/bin/env node
/**
 * Live progress for an eval run, read from the IDE session log the run writes as it goes.
 * Usage: node scripts/eval-progress.mjs [--follow] [--interval=10] [--log=<path>]
 * Without --log it follows the newest kronyx-eval-ide-log-* directory under the temp dir.
 */
import "./workspace.mjs";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
	const [k, v] = a.replace(/^--/, "").split("=");
	return [k, v ?? true];
}));
const interval = Number(args.interval ?? 10) * 1000;

function newestLog() {
	if (args.log) return args.log;
	const tmp = os.tmpdir();
	const dirs = readdirSync(tmp).filter((d) => d.startsWith("kronyx-eval-ide-log-"))
		.map((d) => path.join(tmp, d)).filter((d) => existsSync(d));
	const files = dirs.flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(d, f)));
	return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

function summarize(file) {
	const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
	const ev = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
	const req = new Map(ev.filter((e) => e.type === "tool.requested").map((e) => [e.callId, e]));
	const fin = ev.filter((e) => e.type === "tool.finished");
	const reads = {};
	let edits = 0;
	for (const r of req.values()) {
		const i = r.input ?? {};
		const file = (i.path ?? "").split("/").pop();
		if (r.name === "read_file" || (r.name === "file_editor" && (i.command === "view" || i.command === "symbols"))) {
			if (file) reads[file] = (reads[file] ?? 0) + 1;
		} else if (["file_editor", "edit_file", "write_file"].includes(r.name)) {
			edits++;
		}
	}
	const verdicts = {};
	for (const e of ev) if (e.type === "loop.verdict" && e.level && e.level !== "none") verdicts[e.level] = (verdicts[e.level] ?? 0) + 1;
	const harnessErrors = ev.filter((e) => e.type === "harness.error").map((e) => `${e.site}: ${String(e.message).slice(0, 120)}`);
	const last = ev.at(-1);
	const status = [...ev].reverse().find((e) => e.type === "run.status");
	const turns = ev.filter((e) => e.type === "model.response").length;
	const blocked = fin.filter((f) => !f.ok && /Blocked/.test(f.output ?? "")).length;
	const idleSec = Math.round((Date.now() - statSync(file).mtimeMs) / 1000);
	return {
		file, turns, calls: req.size, errors: fin.filter((f) => !f.ok).length, blocked,
		edits, reads: Object.entries(reads).sort((a, b) => b[1] - a[1]).slice(0, 5), verdicts,
		lastEvent: last?.type ?? "none", status: status?.status ?? "running", idleSec, harnessErrors,
		stalled: idleSec > 120 && status?.status !== "completed" && status?.status !== "paused" && status?.status !== "failed",
	};
}

function render(s) {
	const stamp = new Date().toLocaleTimeString();
	const flag = s.stalled ? "  ⚠ no new events for " + s.idleSec + "s — possible hang" : "";
	return [
		`[${stamp}] ${s.status} | turns ${s.turns} | calls ${s.calls} | errors ${s.errors} | blocked ${s.blocked} | edits ${s.edits}`,
		`  reads: ${s.reads.map(([f, n]) => `${f} ${n}`).join(", ") || "none"}`,
		`  verdicts: ${Object.entries(s.verdicts).map(([k, v]) => `${k} ${v}`).join(", ") || "none"} | last: ${s.lastEvent} (${s.idleSec}s ago)${flag}`,
		...s.harnessErrors.map((e) => `  ! harness error ${e}`),
	].join("\n");
}

const file = newestLog();
if (!file) {
	console.log("no live eval log found — is a run in progress?");
	process.exit(1);
}
console.log(`following ${file}`);
console.log(render(summarize(file)));
if (args.follow) {
	const timer = setInterval(() => {
		if (!existsSync(file)) return;
		const s = summarize(file);
		console.log(render(s));
		if (s.status === "completed" || s.status === "paused" || s.status === "failed") clearInterval(timer);
	}, interval);
}
