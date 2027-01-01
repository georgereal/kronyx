/**
 * Tool-run fidelity gates (PLAN-022 2.3). Deterministic checks that the harness
 * tells the truth about what tools did: honest negative results, salvaged
 * batch edits never refused for shape, and envelope outcomes consistent with
 * the tool's own ok flag. These are harness contracts — hard failures, not
 * measures of model competence.
 */

import type { SessionEvent } from "../core/contracts";
import { harnessGate, type Gate } from "./gates";

const WRITE_TOOLS = /^(write_file|edit_file|file_editor|append_file|insert_lines|replace_lines|undo_edit|apply_patch)$/;
const NO_MATCHES = "exit 1\n(no matches";
/** The premise-check guidance the grep no-match result must carry. */
const PREMISE_GUIDANCE = /negative result/;
/** Refusals about the shape of a call (not its semantics) — salvage and aliasing should have accepted these. */
export const SHAPE_REFUSAL = /invalid input|Malformed arguments|not valid JSON|edits array is missing|edits (is missing|must be|looks like|is plain text|is an empty|is an? )|needs old_str|needs old_text|requires old_(str|text)|(has no|missing) old_(str|text)|old_(str|text) is empty/i;

type Finished = Extract<SessionEvent, { type: "tool.finished" }>;

const OLD_SIDE = ["old_text", "old_str"];
const NEW_SIDE = ["new_text", "new_str"];
const present = (entry: unknown, keys: readonly string[]): boolean =>
	!!entry && typeof entry === "object" && keys.some((k) => typeof (entry as Record<string, unknown>)[k] === "string" && ((entry as Record<string, string>)[k] ?? "").trim() !== "");

/**
 * Who owns a shape refusal. The harness owns it only when salvage had a complete
 * alias to absorb — every batch entry carries a non-empty old and new side under
 * a recognised spelling. Anything else (a missing required field, an entry with
 * no text to match) is the model's error: no alias can invent what it omitted.
 */
export function shapeRefusalOwner(input: unknown, output: string): "harness" | "model" | undefined {
	if (!SHAPE_REFUSAL.test(output)) return undefined;
	const edits = (input as { edits?: unknown } | undefined)?.edits;
	if (Array.isArray(edits) && edits.length) return edits.every((e) => present(e, OLD_SIDE) && present(e, NEW_SIDE)) ? "harness" : "model";
	return "model";
}

const SOURCE_FILE = /\.(java|js|jsx|ts|tsx|kt|py|go|rs|c|cc|cpp|h|cs)$/;

/**
 * Literal escape sequences in code. A backslash-n is legal inside a string
 * literal and a build error outside one. The scan tracks double-quoted regions
 * per line (escaped quotes respected), so only an escape in code is flagged.
 */
export function literalEscapesInCode(text: string): string | undefined {
	for (const line of text.split("\n")) {
		let inString = false;
		for (let i = 0; i < line.length; i++) {
			const ch = line[i]!;
			if (inString) {
				if (ch === "\\") i++;
				else if (ch === '"') inString = false;
			} else if (ch === '"') inString = true;
			else if (ch === "\\" && /[nt]/.test(line[i + 1] ?? "")) return line.trim().slice(0, 120);
		}
	}
	return undefined;
}

/** Source edits whose new text puts a literal escape sequence into code. */
export function escapeViolations(events: readonly SessionEvent[]): Finished[] {
	const inputs = new Map(events.flatMap((e) => (e.type === "tool.requested" ? [[e.callId, e.input] as const] : [])));
	const out: Finished[] = [];
	for (const e of events) {
		if (e.type !== "tool.finished" || !e.ok) continue;
		const input = inputs.get(e.callId) as { path?: unknown; new_text?: unknown; new_str?: unknown; content?: unknown; edits?: unknown } | undefined;
		if (!input || typeof input.path !== "string" || !SOURCE_FILE.test(input.path)) continue;
		const texts = [input.new_text, input.new_str, input.content, ...(Array.isArray(input.edits) ? input.edits.map((x) => (x as { new_text?: unknown; new_str?: unknown }).new_text ?? (x as { new_str?: unknown }).new_str) : [])];
		if (texts.some((t) => typeof t === "string" && literalEscapesInCode(t) !== undefined)) out.push(e);
	}
	return out;
}

/** Calls refused for their argument shape, across every tool — the schema-variation failure the salvage layer exists to absorb. */
/** Shape refusals the harness owned — salvage had a complete alias and still refused. */
export function shapeRefusals(events: readonly SessionEvent[]): Finished[] {
	return ownedShapeRefusals(events, "harness");
}

/** Shape refusals the model owned — a required field or text it never supplied. */
export function modelShapeErrors(events: readonly SessionEvent[]): Finished[] {
	return ownedShapeRefusals(events, "model");
}

function ownedShapeRefusals(events: readonly SessionEvent[], owner: "harness" | "model"): Finished[] {
	const inputs = new Map(events.flatMap((e) => (e.type === "tool.requested" ? [[e.callId, e.input] as const] : [])));
	return events.filter((e): e is Finished => e.type === "tool.finished" && !e.ok && shapeRefusalOwner(inputs.get(e.callId), e.output) === owner);
}

export function toolFidelityGates(events: readonly SessionEvent[]): Gate[] {
	const finished = events.filter((e): e is Finished => e.type === "tool.finished");
	const inputs = new Map(events.flatMap((e) => (e.type === "tool.requested" ? [[e.callId, e.input] as const] : [])));
	const grepMisses = finished.filter((e) => e.name === "run_command" && e.output.startsWith(NO_MATCHES));
	const badGrep = grepMisses.filter((e) => !PREMISE_GUIDANCE.test(e.output));
	const batchShaped = finished.filter((e) => WRITE_TOOLS.test(e.name) && Array.isArray((inputs.get(e.callId) as { edits?: unknown } | undefined)?.edits));
	const harnessRefusals = batchShaped.filter((e) => !e.ok && shapeRefusalOwner(inputs.get(e.callId), e.output) === "harness");
	const enveloped = finished.filter((e) => e.envelope);
	const escapes = escapeViolations(events);
	const badOutcome = enveloped.filter((e) => {
		const outcome = e.envelope!.outcome;
		if (!e.ok) return outcome !== "error";
		return WRITE_TOOLS.test(e.name) && outcome !== "neutral";
	});
	return [
		harnessGate("grep no-match results carry premise-check guidance", badGrep.length === 0, badGrep.length ? `${badGrep.length} bare no-match result(s)` : `${grepMisses.length} checked`),
		harnessGate("batch-shaped edits never refused for shape", harnessRefusals.length === 0, harnessRefusals.length ? harnessRefusals[0]!.output.slice(0, 120) : `${batchShaped.length} batch-shaped call(s)`),
		harnessGate("source edits carry no literal escape sequences in code", escapes.length === 0, escapes.length ? `${escapes.length} edit(s) wrote \\n/\\t into code` : "none"),
		harnessGate("envelope outcome matches the tool result", badOutcome.length === 0, badOutcome.length ? `${badOutcome.length} mismatched (${badOutcome[0]!.name}→${badOutcome[0]!.envelope?.outcome})` : `${enveloped.length} checked`),
	];
}
