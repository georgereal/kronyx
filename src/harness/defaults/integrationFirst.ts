/**
 * Integration-first write gate (vscode-free, tight-mode profiles). Measured
 * failure: small models satisfy "implement X" by writing a parallel set of new
 * files that nothing existing calls — twelve StreamingPilot*.java classes,
 * zero edits to the file that implements the behavior today. Notes and
 * finish-gates catch it late; this rule refuses the write that deepens the
 * pile.
 *
 * Armed at three created production files with zero modified existing ones —
 * a couple of genuinely-new files is legitimate; a growing orphan set is not.
 * Once any existing production file is modified the gate disarms for the rest
 * of the run: integration has started and repair must edit freely.
 */

import type { ToolCall } from "../core/contracts";
import type { HookDecision, HookRule } from "../core/contracts/ports";
import type { SteerContext, RegisteredRule } from "./steering";
import { WRITE_ISH } from "../core/taskLedger";
import { isProductionPath } from "../tools/finishGates";

/** Read calls whose success means the model has actually seen a file's contents. */
const SEEN_TOOLS: ReadonlySet<string> = new Set(["read_file", "read_files", "open_file"]);

const normalize = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

const pathsOf = (call: ToolCall): string[] => {
	const input = (call.input ?? {}) as { path?: unknown; paths?: unknown };
	const out: string[] = [];
	if (typeof input.path === "string" && input.path) out.push(normalize(input.path));
	if (Array.isArray(input.paths)) for (const p of input.paths) if (typeof p === "string" && p) out.push(normalize(p));
	return out;
};

export function integrationFirstRules(): RegisteredRule[] {
	const created = new Set<string>();
	const modified = new Set<string>();
	const seen = new Set<string>();

	const state: HookRule<SteerContext["afterTool"]> = {
		id: "integration.first.state",
		point: "afterTool",
		order: 10,
		decide: ({ call, ok, output }) => {
			if (!ok) return { kind: "allow" };
			for (const p of pathsOf(call)) {
				if (isProductionPath(p) && WRITE_ISH.has(call.name)) {
					// Creation is the output fact, not the tool: file_editor's create
					// command reports the same "Created " prefix as write_file. Run
					// 7a84ceaf created an orphan via file_editor — invisible here, so
					// the gate never armed, and the orphan's later str_replace edits
					// polluted `modified` (integration!) since the file was never in
					// `created` — the rule defeated itself twice.
					if ((output ?? "").startsWith("Created ")) created.add(p);
					else if (!created.has(p)) modified.add(p);
				}
				if (
					SEEN_TOOLS.has(call.name) ||
					(call.name === "file_editor" && String((call.input as { command?: unknown } | undefined)?.command ?? "") === "view")
				) {
					seen.add(p);
				}
			}
			return { kind: "allow" };
		},
	};

	const gate: HookRule<SteerContext["beforeTool"]> = {
		id: "integration.first",
		point: "beforeTool",
		order: 97,
		decide: ({ call }): HookDecision => {
			if (modified.size > 0 || created.size < 3) return { kind: "allow" };
			if (!WRITE_ISH.has(call.name)) return { kind: "allow" };
			const p = pathsOf(call)[0];
			if (!p || !isProductionPath(p)) return { kind: "allow" };
			// Re-deepening an orphan, or writing another never-seen file into the
			// pile, is pointed out. Editing an existing file and writing to a file the
			// model has read are the escape paths — that IS the integration work.
			if (created.has(p) || (call.name === "write_file" && !seen.has(p))) {
				const list = [...created].join(", ");
				return {
					kind: "note",
					text: `This run has created ${created.size} new production files (${list}) and has not changed any existing production code. New files are not progress until existing code uses them. The next production write must edit the existing file that currently implements the behavior the request is about: read it, then edit_file it to use or replace the new code. Test and build-file edits are still allowed.`,
				};
			}
			return { kind: "allow" };
		},
	};

	return [
		{ point: "afterTool", rule: state as HookRule<unknown> },
		{ point: "beforeTool", rule: gate as HookRule<unknown> },
	];
}
