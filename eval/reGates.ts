/** eval:regates — re-evaluate scenario gates for a finished ide-job cell
 *  offline. Gate logic evolves faster than cells run; a cell's measurements
 *  should be recomputable from its immutable session.jsonl, not frozen to the
 *  driver bundle that happened to evaluate it first.
 *
 *   node scripts/eval-regates.mjs <cellDir> [<cellDir>...]
 *
 * Rewrites <cellDir>/gates.json in place and prints the diff. Never mutates
 * session.jsonl/report.json — those are the measurement; gates are derived.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { SCENARIOS } from "./scenarios";
import { analyze } from "../src/harness/report/runAnalysis";
import { FileEventLog } from "../src/harness/core/eventLog";
import type { SessionEvent } from "../src/harness/core/contracts";
import type { LiveRun } from "./engine";

async function regates(dir: string): Promise<void> {
	const donePath = path.join(dir, "eval-done.json");
	const jobPath = path.join(dir, "job.json");
	if (!existsSync(donePath) || !existsSync(jobPath)) {
		console.error(`[regates] ${dir}: missing eval-done.json or job.json — skipped`);
		return;
	}
	const done = JSON.parse(readFileSync(donePath, "utf8"));
	const job = JSON.parse(readFileSync(jobPath, "utf8"));
	const sc = SCENARIOS.find((s) => s.id === (done.scenarioId ?? job.scenarioId));
	if (!sc) {
		console.error(`[regates] ${dir}: unknown scenario — skipped`);
		return;
	}
	const sessionCopy = typeof done.sessionCopy === "string" && existsSync(done.sessionCopy) ? done.sessionCopy : path.join(dir, "session.jsonl");
	if (!existsSync(sessionCopy)) {
		console.error(`[regates] ${dir}: no session.jsonl — skipped`);
		return;
	}
	const events = readFileSync(sessionCopy, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SessionEvent);
	const outcome = { status: String(done.status ?? "failed"), ...(typeof done.reason === "string" ? { reason: done.reason } : {}) };
	const finishedAt = typeof done.finishedAt === "string" ? Date.parse(done.finishedAt) : Date.now();
	const jobWrittenAt = existsSync(jobPath) ? JSON.parse(readFileSync(jobPath, "utf8")).at ?? 0 : 0;
	const wallMs = Math.max(0, finishedAt - (typeof done.launchedAt === "number" ? done.launchedAt : jobWrittenAt || finishedAt));
	const log = await FileEventLog.open(sessionCopy);
	const approvals = events
		.filter((e): e is Extract<SessionEvent, { type: "tool.requested" }> => e.type === "tool.requested")
		.map((e) => ({ name: e.name, input: e.input, decision: "auto-allow" }));
	const root = typeof job.root === "string" ? job.root : "";
	const run: LiveRun = { outcome, events, totalEvents: events.length, logPath: sessionCopy, log, root, wallMs, approvals };
	const a = analyze({ outcome, events, wallMs, approvals });
	const gates = sc.gates(run, a);
	const before = existsSync(path.join(dir, "gates.json")) ? readFileSync(path.join(dir, "gates.json"), "utf8") : "";
	writeFileSync(path.join(dir, "gates.json"), `${JSON.stringify(gates, null, 2)}\n`);
	const pass = gates.filter((g) => g.pass).length;
	console.log(`[regates] ${dir}: ${pass}/${gates.length} pass${before === `${JSON.stringify(gates, null, 2)}\n` ? " (unchanged)" : ""}`);
	for (const g of gates.filter((x) => !x.pass)) console.log(`  ${g.kind === "harness" ? "FAIL" : "model-gap"}: ${g.name}${g.detail ? ` — ${g.detail}` : ""}`);
}

for (const dir of process.argv.slice(2)) await regates(dir);
