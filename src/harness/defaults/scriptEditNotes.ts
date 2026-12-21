/**
 * Content checks for script edits (edit_file with `script`). The change a script makes is known only
 * after it runs, so the checks that read edit text before a call (forbidden constructs, undeclared
 * symbols, batch size) run here, afterwards, on the diff the harness takes from the target files.
 * Notes only: the write has already landed, so these advise the next step and never refuse.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { shellWriteTargets } from "../core/canonical";
import { forbiddenIntroducedBy } from "../tools/requirementCheck";
import type { HookRule } from "../core/contracts";
import type { RegisteredRule, SteerContext } from "./steering";
import { undeclaredSymbols } from "./symbolGrounding";

/** Inserted characters in one script change that earn a "split it next time" note. */
export const SCRIPT_LARGE_CHARS = 3000;
const MAX_NOTES = 6;

const normRel = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

/** Every file a script edit may rewrite: the primary path, the listed files, and the files the command writes. */
export function scriptTargets(input: unknown): string[] {
	const i = (input ?? {}) as { path?: unknown; files?: unknown; script?: unknown };
	const listed = [i.path, ...(Array.isArray(i.files) ? i.files : [])].filter((p): p is string => typeof p === "string" && p !== "");
	const detected = typeof i.script === "string" ? shellWriteTargets(i.script) : [];
	return [...new Set([...listed, ...detected].map(normRel))];
}

/** The smallest old/new pair that turns `before` into `after` (common prefix and suffix removed). */
export function minimalPair(before: string, after: string): { old_text: string; new_text: string } | undefined {
	if (before === after) return undefined;
	const max = Math.min(before.length, after.length);
	let p = 0;
	while (p < max && before[p] === after[p]) p++;
	let s = 0;
	while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
	return { old_text: before.slice(p, before.length - s), new_text: after.slice(p, after.length - s) };
}

export function scriptEditRules(opts: { workspaceRoot?: string }): RegisteredRule[] {
	if (!opts.workspaceRoot) return [];
	const root = opts.workspaceRoot;
	const read = (rel: string): string | null => {
		try {
			return fs.readFileSync(path.join(root, rel), "utf8");
		} catch {
			return null;
		}
	};
	const isScriptEdit = (name: string, input: unknown): boolean => name === "edit_file" && typeof (input as { script?: unknown })?.script === "string";
	// Before-state of every target, keyed by call id, taken just before the script runs.
	const snapshots = new Map<string, Map<string, string | null>>();
	let notes = 0;

	const snapshot: HookRule<SteerContext["beforeTool"]> = {
		id: "edit.script-snapshot",
		point: "beforeTool",
		order: 9,
		decide: ({ call }) => {
			if (isScriptEdit(call.name, call.input)) snapshots.set(call.callId, new Map(scriptTargets(call.input).map((rel) => [rel, read(rel)])));
			return { kind: "allow" };
		},
	};

	const contentNotes: HookRule<SteerContext["afterTool"]> = {
		id: "edit.script-content",
		point: "afterTool",
		order: 14,
		decide: ({ call, ok, firstUserInput }) => {
			const before = snapshots.get(call.callId);
			snapshots.delete(call.callId);
			if (!ok || !before || !isScriptEdit(call.name, call.input) || notes >= MAX_NOTES) return { kind: "allow" };
			const lines: string[] = [];
			for (const [rel, old] of before) {
				const now = read(rel);
				if (now === null || now === old) continue;
				const pair = minimalPair(old ?? "", now);
				if (!pair) continue;
				if (pair.new_text.length >= SCRIPT_LARGE_CHARS) {
					lines.push(`The script changed ${pair.new_text.length} characters in ${rel} in one step. Next time make it a skeleton and then small targeted changes, building between them.`);
				}
				const unknown = undeclaredSymbols(pair.new_text, now ?? "");
				if (unknown.length) {
					lines.push(`The change in ${rel} uses ${unknown.slice(0, 4).join(", ")}, which the file does not declare. Confirm them with search_symbols or get_type_api, or by building, before you build on them.`);
				}
				const forbidden = forbiddenIntroducedBy(firstUserInput ?? "", rel, pair.new_text, old ?? "");
				if (forbidden) {
					lines.push(`The change in ${rel} puts back \`${forbidden.construct}\`, which the task forbids ("${forbidden.requirement}"). Remove it and keep the requirement.`);
				}
			}
			if (!lines.length) return { kind: "allow" };
			notes++;
			return { kind: "note", text: lines.join("\n") };
		},
	};
	return [
		{ point: "beforeTool", rule: snapshot as HookRule<unknown> },
		{ point: "afterTool", rule: contentNotes as HookRule<unknown> },
	];
}
