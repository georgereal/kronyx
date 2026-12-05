/**
 * Persists each eval run where production runs live: the IDE's SQLite
 * (`harness_reports`, `eval_results`) and the backend's Mongo (`harness_reports`).
 * Eval rows carry uid "eval" so dashboards can separate them from user runs.
 * Failures are reported, never swallowed silently, and never fail the eval.
 */

import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { SessionEvent } from "../src/harness/core/contracts";
import { buildHarnessReport } from "../src/harness/report/report";

export const IDE_DB = path.join(process.cwd(), ".devhost/user-data/User/globalStorage/kronyx.kronyx/kronyx.db");
export const EVAL_UID = "eval";

export interface EvalRunRecord {
	scenario: string;
	model: string;
	workspace: string;
	runId: string;
	status: string;
	reason?: string;
	events: SessionEvent[];
	gates: { name: string; pass: boolean; kind: string; detail?: string }[];
	wallMs: number;
	at: number;
}

/** A key from the gitignored .env.eval, read without entering the process env. */
const envFile = (key: string): string | undefined => {
	try {
		return new RegExp(`^${key}\\s*=\\s*(.+?)\\s*$`, "m").exec(readFileSync(path.join(process.cwd(), ".env.eval"), "utf8"))?.[1]?.replace(/^["']|["']$/g, "");
	} catch {
		return undefined;
	}
};

/** The backend's Mongo URI, read from backend/.env (gitignored). */
const mongoUri = (): string | undefined => {
	const file = path.join(process.cwd(), "backend/.env");
	if (!existsSync(file)) return undefined;
	return /^MONGODB_URI\s*=\s*(.+?)\s*$/m.exec(readFileSync(file, "utf8"))?.[1]?.replace(/^["']|["']$/g, "");
};

const report = (rec: EvalRunRecord) => buildHarnessReport(rec.events, { runId: rec.runId, inputsBytesCap: 2_000_000 });

/** IDE SQLite: harness_reports (the dashboard's run record) and eval_results (one summary row per run). */
export function persistToIde(rec: EvalRunRecord): string {
	if (!existsSync(IDE_DB)) return "ide sqlite: skipped (no IDE database at the expected path)";
	const db = new Database(IDE_DB);
	try {
		const body = report(rec);
		const tokens = body.context?.tokens ?? { input: 0, output: 0, cached: 0 };
		db.prepare("INSERT OR REPLACE INTO harness_reports (root, run_id, session, report, at, synced) VALUES (?, ?, ?, ?, ?, 0)")
			.run(rec.workspace, rec.runId, `eval:${rec.scenario}:${rec.model}`, JSON.stringify(body), rec.at);
		db.prepare("INSERT INTO eval_results (root, name, model, status, passed, details, iterations, duration_ms, at, engine, input_tokens, cached_tokens, output_tokens, tool_calls) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
			.run(
				rec.workspace, rec.scenario, rec.model, rec.status, rec.gates.filter((g) => g.pass).length,
				JSON.stringify({ gates: rec.gates, reason: rec.reason }), body.context?.turns ?? 0, rec.wallMs, rec.at, "harness:ide",
				tokens.input, tokens.cached, tokens.output, body.context?.toolCalls ?? 0,
			);
		return "ide sqlite: harness_reports + eval_results written";
	} catch (err) {
		return `ide sqlite: FAILED (${err instanceof Error ? err.message : String(err)})`;
	} finally {
		db.close();
	}
}

/** Mongo: the same report in harness_reports, uid "eval". */
export async function persistToMongo(rec: EvalRunRecord): Promise<string> {
	const uri = mongoUri();
	if (!uri) return "mongo: skipped (no MONGODB_URI in backend/.env)";
	const { MongoClient } = await import("mongodb");
	const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
	try {
		await client.connect();
		const db = client.db("kronyx");
		await db.collection("harness_reports").insertOne({
			uid: EVAL_UID,
			runId: rec.runId,
			at: new Date(rec.at).toISOString(),
			session: `eval:${rec.scenario}:${rec.model}`,
			workspace: rec.workspace,
			report: report(rec),
			evalSummary: { scenario: rec.scenario, model: rec.model, status: rec.status, gates: rec.gates, wallMs: rec.wallMs },
		});
		return "mongo: harness_reports written (uid=eval)";
	} catch (err) {
		return `mongo: FAILED (${err instanceof Error ? err.message : String(err)})`;
	} finally {
		await client.close().catch(() => undefined);
	}
}

export async function persistEvalRun(rec: EvalRunRecord): Promise<string[]> {
	return [persistToIde(rec), await persistToMongo(rec)];
}

export { envFile };
