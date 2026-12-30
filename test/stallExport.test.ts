import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { closeEvalWindow, exportStalled, stallWatch } from "../eval/stallExport";

const LOG = ".kronyx/harness/s.jsonl";
const workspace = (log?: string) => {
	const root = mkdtempSync(path.join(tmpdir(), "stall-"));
	mkdirSync(path.join(root, ".kronyx/harness"), { recursive: true });
	if (log) writeFileSync(path.join(root, LOG), log);
	return root;
};

it("is silent until the run has a log, and while the log grows", () => {
	const root = workspace();
	const idle = stallWatch(root, 100);
	expect(idle(0)).toBeUndefined();
	expect(idle(500)).toBeUndefined();
	writeFileSync(path.join(root, LOG), "a\n");
	expect(idle(600)).toBeUndefined();
	expect(idle(690)).toBeUndefined();
	writeFileSync(path.join(root, LOG), "a\nb\n");
	expect(idle(750)).toBeUndefined();
	expect(idle(800)).toBeUndefined();
	expect(idle(850)).toBe(100);
});

it("exports the last run of the log, without secrets or a half-written line, marked stalled", () => {
	const root = workspace('{"type":"a","runId":"old"}\n{"type":"b","runId":"r","text":"key sk-secret-1"}\n{"type":"c","ru');
	const resultsDir = mkdtempSync(path.join(tmpdir(), "stall-out-"));
	exportStalled({ root, resultsDir, idleMs: 780_000, scenarioId: "x", secrets: ["sk-secret-1"] });
	const log = readFileSync(path.join(resultsDir, "session.jsonl"), "utf8");
	expect(log.trim().split("\n")).toHaveLength(1);
	expect(log).toContain('"runId":"r"');
	expect(log).not.toContain("sk-secret-1");
	expect(JSON.parse(readFileSync(path.join(resultsDir, "eval-done.json"), "utf8"))).toMatchObject({ ok: false, status: "stalled", runId: "r", scenarioId: "x" });
});

it("closes only the evals' editor, also when it does not answer", async () => {
	const profile = mkdtempSync(path.join(tmpdir(), "stall-profile-"));
	const start = (dir: string) => spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')", "--", `--user-data-dir=${dir}`]);
	const [frozen, other] = [start(profile), start(`${tmpdir()}/someone-else`)];
	await Promise.all([frozen, other].map((c) => new Promise((r) => c.stdout.once("data", r))));
	try {
		const gone = new Promise((r) => frozen.once("exit", (_c, signal) => r(signal)));
		await closeEvalWindow(profile);
		expect(await gone).toBe("SIGKILL");
		expect(other.exitCode).toBeNull();
		expect(other.signalCode).toBeNull();
	} finally {
		frozen.kill("SIGKILL");
		other.kill("SIGKILL");
	}
}, 40_000);
