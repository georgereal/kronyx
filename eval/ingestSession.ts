/**
 * Ingests one recorded run (an IDE matrix cell or any folder with session.jsonl) into the eval store:
 *   - the model profile (behavioral signals) — the same record `npm run eval` writes;
 *   - one row per shell call in `command_runs` — the command, its segment roles, the outcome, and
 *     audit flags against the capability table. Every command run is tracked, not only refused ones.
 *
 *   npx tsx eval/ingestSession.ts --dir=<cell folder>          one run
 *   npx tsx eval/ingestSession.ts --backfill=<results root>    every session.jsonl under it
 *
 * Re-ingesting a folder replaces its earlier command rows, so the table never double-counts.
 */
import Database from "better-sqlite3";
import * as path from "node:path";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import type { SessionEvent } from "../src/harness/core/contracts/events";
import { analyze } from "../src/harness/report/runAnalysis";
import { commandRunsOf, type CommandRunRow } from "../src/harness/report/commandRuns";
import { ingestEvalRun } from "./profiles";
import { ingestRunProfile } from "../src/context/knowledge/modelProfiles";

const STORE_PATH = path.resolve(process.cwd(), "eval/profiles.sqlite");

const COMMAND_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS command_runs (
	run_key TEXT NOT NULL,
	seq INTEGER NOT NULL,
	classifier_version TEXT NOT NULL,
	provider_id TEXT NOT NULL,
	model_id TEXT NOT NULL,
	scenario TEXT NOT NULL,
	ts TEXT NOT NULL,
	call_id TEXT NOT NULL,
	command TEXT NOT NULL,
	recorded_roles_json TEXT NOT NULL,
	current_roles_json TEXT NOT NULL,
	role_drift INTEGER NOT NULL,
	outcome TEXT NOT NULL,
	refused_by TEXT,
	is_verify INTEGER NOT NULL,
	flags_json TEXT NOT NULL,
	PRIMARY KEY (run_key, seq)
);
CREATE INDEX IF NOT EXISTS command_runs_flags ON command_runs (is_verify);
`;

/** Hash of the files that decide shell roles and verification. A changed hash means the labels may differ. */
const CLASSIFIER_FILES = ["src/harness/tools/shellPlan.ts", "src/harness/tools/verification.ts", "src/harness/tools/verificationRules.ts", "src/harness/tools/capabilities.ts"];
export function classifierVersion(root = process.cwd()): string {
	const hash = createHash("sha256");
	for (const f of CLASSIFIER_FILES) hash.update(readFileSync(path.join(root, f)));
	return hash.digest("hex").slice(0, 12);
}

/** The table is derived from the session logs. A table from an older schema is dropped and refilled by --backfill. */
function ensureCommandTable(db: Database.Database): void {
	const cols = (db.prepare("PRAGMA table_info(command_runs)").all() as { name: string }[]).map((c) => c.name);
	if (cols.length > 0 && !cols.includes("classifier_version")) db.exec("DROP TABLE command_runs");
	db.exec(COMMAND_TABLE_SQL);
}
interface CellMeta {
	dir: string;
	providerId: string;
	modelId: string;
	scenario: string;
	status: string;
	reason?: string;
	quality: { passed: number; total: number };
}

function readJson(file: string): any {
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

function readEvents(file: string): SessionEvent[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as SessionEvent);
}

/** Cell metadata from the folder the IDE job wrote: job.json, eval-done.json and gates.json. */
export function cellMetaOf(dir: string): CellMeta | undefined {
	const job = readJson(path.join(dir, "job.json"));
	const done = readJson(path.join(dir, "eval-done.json"));
	if (!job?.provider || !job.scenarioId) return undefined;
	const gates = readJson(path.join(dir, "gates.json"));
	const modelGates = Array.isArray(gates) ? gates.filter((g: { kind?: string }) => g.kind === "model") : [];
	return {
		dir,
		providerId: job.provider.providerId,
		modelId: job.provider.modelId,
		scenario: job.scenarioId,
		status: done?.status ?? "unknown",
		...(done?.reason ? { reason: done.reason } : {}),
		quality: { passed: modelGates.filter((g: { pass: boolean }) => g.pass).length, total: modelGates.length },
	};
}

function writeCommandRows(db: Database.Database, meta: CellMeta, runKey: string, rows: CommandRunRow[], ts: string, version: string): void {
	ensureCommandTable(db);
	const del = db.prepare("DELETE FROM command_runs WHERE run_key = ?");
	const ins = db.prepare(`INSERT INTO command_runs (run_key, seq, classifier_version, provider_id, model_id, scenario, ts, call_id, command, recorded_roles_json, current_roles_json, role_drift, outcome, refused_by, is_verify, flags_json)
		VALUES (@runKey, @seq, @version, @providerId, @modelId, @scenario, @ts, @callId, @command, @recordedJson, @currentJson, @drift, @outcome, @refusedBy, @isVerify, @flagsJson)`);
	db.transaction(() => {
		del.run(runKey);
		for (const r of rows) {
			ins.run({
				runKey, seq: r.seq, version, providerId: meta.providerId, modelId: meta.modelId, scenario: meta.scenario, ts,
				callId: r.callId, command: r.command, recordedJson: JSON.stringify(r.roles), currentJson: JSON.stringify(r.currentRoles), drift: r.roleDrift ? 1 : 0, outcome: r.outcome,
				refusedBy: r.refusedBy ?? null, isVerify: r.isVerify ? 1 : 0, flagsJson: JSON.stringify(r.flags),
			});
		}
	})();
}

/** Ingest one cell folder. Returns the number of shell calls tracked, or undefined when the folder has no run. */
export function ingestCell(dir: string): { commands: number; flagged: number; drifted: number } | undefined {
	const sessionPath = path.join(dir, "session.jsonl");
	const meta = cellMetaOf(dir);
	if (!meta || !existsSync(sessionPath)) return undefined;
	const events = readEvents(sessionPath);
	const first = events[0] as { at?: number } | undefined;
	const last = events[events.length - 1] as { at?: number } | undefined;
	const wallMs = first?.at && last?.at ? Math.max(0, last.at - first.at) : 0;
	const analysis = analyze({ outcome: { status: meta.status, ...(meta.reason ? { reason: meta.reason } : {}) }, events, wallMs });
	// The first event's time is the run's identity: re-ingesting the same folder changes nothing.
	const ts = new Date(first?.at ?? Date.now()).toISOString();
	// Same profile record `npm run eval` writes. Runs with zero turns are skipped there and here.
	ingestEvalRun(meta.providerId, meta.modelId, meta.scenario, analysis, meta.quality, undefined, ts);
	const rows = commandRunsOf(events);
	const db = new Database(STORE_PATH);
	try {
		writeCommandRows(db, meta, dir, rows, ts, classifierVersion());
	} finally {
		db.close();
	}
	return { commands: rows.length, flagged: rows.filter((r) => r.flags.length > 0).length, drifted: rows.filter((r) => r.roleDrift).length };
}

/** Replays every stored profile run through the aggregate, so model_profiles matches model_profile_runs
 *  exactly (used after removing rows by hand). Order is the insertion order of the runs. */
function rebuildProfiles(): void {
	const db = new Database(STORE_PATH);
	try {
		const records = db.prepare("SELECT record_json FROM model_profile_runs ORDER BY rowid").all() as { record_json: string }[];
		db.transaction(() => {
			db.exec("DELETE FROM model_profiles; DELETE FROM model_profile_runs;");
			for (const r of records) ingestRunProfile(db, JSON.parse(r.record_json));
		})();
		console.log(`[ingest] rebuilt profiles from ${records.length} stored run(s)`);
	} finally {
		db.close();
	}
}

function* cellDirs(root: string): Generator<string> {
	for (const name of readdirSync(root)) {
		const full = path.join(root, name);
		if (!statSync(full).isDirectory()) continue;
		if (existsSync(path.join(full, "session.jsonl"))) yield full;
		else yield* cellDirs(full);
	}
}

function argValue(name: string): string | undefined {
	return process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function main(): void {
	const dir = argValue("dir");
	if (process.argv.includes("--rebuild-profiles")) return rebuildProfiles();
	const backfill = argValue("backfill");
	const targets = dir ? [dir] : backfill ? [...cellDirs(path.resolve(backfill))] : [];
	if (targets.length === 0) {
		console.error("usage: node scripts/ingest-session.mjs --dir=<cell folder> | --backfill=<results root> | --rebuild-profiles");
		process.exit(2);
	}
	let runs = 0;
	let commands = 0;
	let flagged = 0;
	let drifted = 0;
	for (const target of targets) {
		const result = ingestCell(path.resolve(target));
		if (!result) {
			console.warn(`[ingest] skipped (no job.json/session.jsonl): ${target}`);
			continue;
		}
		runs++;
		commands += result.commands;
		flagged += result.flagged;
		drifted += result.drifted;
		console.log(`[ingest] ${target}: ${result.commands} shell calls, ${result.flagged} flagged, ${result.drifted} role drift`);
	}
	console.log(`[ingest] ${runs} run(s), ${commands} shell call(s) tracked, ${flagged} flagged for audit, ${drifted} with role drift (classifier ${classifierVersion()})`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("ingestSession.ts")) main();
