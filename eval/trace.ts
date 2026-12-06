/**
 * `npm run trace -- <session.jsonl> [--run=<id>] [--out=<dir>]` — per-turn
 * wire-input trace: what the model saw each turn, what it returned, and what
 * the harness did. Writes trace.md + trace.json (default: next to the input
 * file) and prints the summary block.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { buildTrace, renderTraceMarkdown, renderTraceSummary } from "../src/harness/report/trace";
import type { SessionEvent } from "../src/harness/core/contracts/events";
import { parseSessionEvent } from "../src/harness/core/contracts/events";

function main(): void {
	const args = process.argv.slice(2);
	const file = args.find((a) => !a.startsWith("--"));
	const runArg = args.find((a) => a.startsWith("--run="))?.slice("--run=".length);
	const outArg = args.find((a) => a.startsWith("--out="))?.slice("--out=".length);
	if (!file || !existsSync(file)) {
		console.error("usage: npm run trace -- <session.jsonl> [--run=<id>] [--out=<dir>]");
		process.exit(2);
	}
	const events: SessionEvent[] = readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => parseSessionEvent(JSON.parse(l)));
	const trace = buildTrace(events, runArg ? { runId: runArg } : {});
	const dir = outArg ?? path.dirname(file);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "trace.md"), `${renderTraceMarkdown(trace)}\n`);
	writeFileSync(path.join(dir, "trace.json"), `${JSON.stringify(trace, null, 2)}\n`);
	console.log(renderTraceSummary(trace));
	console.log(`\ntrace → ${path.join(dir, "trace.md")}`);
}

main();
