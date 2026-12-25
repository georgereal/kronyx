/**
 * Adds shell commands refused in recorded real runs to test/fixtures/real-shell-commands.json.
 *
 *   npx tsx scripts/gen-real-shell-fixture.mts [--results=results/ide-matrix] [--write]
 *
 * Without --write it only reports what would be added. Existing entries are never rewritten:
 * their recorded expectation stays as it was, so a classification change shows up as a failing
 * test rather than a silently regenerated fixture. New commands get their current classification.
 */
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { analyzeShell, isCheckCommand } from "../src/harness/tools/shellPlan";

const KEEP = new Set(["implementation.verify-before-reconstruction", "implementation.verify-starvation", "implementation.start"]);
const ROOT = "/workspace";
const args = new Map(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k!, v ?? "true"]; }));
const results = resolve(args.get("results") ?? "results/ide-matrix");
const fixturePath = resolve("test/fixtures/real-shell-commands.json");

type Case = { command: string; refusedBy: string[]; runs: number; expect: { verify: boolean; roles: string[] } };

const walk = (d: string): string[] => readdirSync(d).flatMap((f) => {
	const p = join(d, f);
	return statSync(p).isDirectory() ? walk(p) : f === "session.jsonl" ? [p] : [];
});

/** Distinct refused or failed shell commands, with the KEEP rules that refused them. */
function collect(): Map<string, { rules: Set<string>; runs: number }> {
	const found = new Map<string, { rules: Set<string>; runs: number }>();
	for (const file of walk(results)) {
		const calls = new Map<string, string>();
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (!line.includes('"type":"')) continue;
			let e: Record<string, any>;
			try { e = JSON.parse(line); } catch { continue; }
			if (e.type === "tool.requested" && /run_command|start_process/.test(e.name ?? "")) {
				const cmd = e.input?.command ?? e.args?.command;
				if (typeof cmd === "string") calls.set(e.callId, cmd);
			}
			if (e.type !== "tool.finished" || !calls.has(e.callId)) continue;
			const rule = String(e.output ?? "").match(/Refused by ([\w.\-]+)/)?.[1];
			if (!rule || !KEEP.has(rule)) continue;
			const cmd = calls.get(e.callId)!;
			const entry = found.get(cmd) ?? { rules: new Set<string>(), runs: 0 };
			entry.rules.add(rule);
			entry.runs++;
			found.set(cmd, entry);
		}
	}
	return found;
}

const existing: Case[] = existsSync(fixturePath) ? JSON.parse(readFileSync(fixturePath, "utf8")) : [];
const known = new Set(existing.map((c) => c.command));
const fresh = [...collect()].filter(([cmd]) => !known.has(cmd));

const added: Case[] = fresh.map(([command, v]) => ({
	command,
	refusedBy: [...v.rules],
	runs: v.runs,
	expect: { verify: isCheckCommand(command, ROOT), roles: analyzeShell(command, ROOT).roles.map((r) => r.role) },
}));

console.log(`results: ${results}`);
console.log(`fixture: ${existing.length} existing, ${added.length} new`);
for (const c of added.slice(0, 20)) console.log(`  + ${JSON.stringify(c.expect)} ${c.command.slice(0, 100)}`);
if (args.get("write") === "true") {
	writeFileSync(fixturePath, JSON.stringify([...existing, ...added], null, 1));
	console.log(`wrote ${fixturePath}`);
} else {
	console.log("dry run: pass --write to update the fixture");
}
