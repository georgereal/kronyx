/**
 * Solar's native tool-call syntax, parsed back into real calls (vscode-free).
 *
 * Measured in solar's logs: its tool calls usually arrive through the tool channel,
 * but on some turns it writes the same call into the text channel as
 *   <|tool_call:start|>name="read_file"
 *   <|tool_arg:start|>name="path" string="true"<|tool_arg:value|>src/A.java<|tool_arg:end|>
 *   <|tool_arg:start|>name="start_line" string="false"<|tool_arg:value|>1<|tool_arg:end|>
 *   <|tool_call:end|>
 * Those turns ran nothing, and the model repeated the text form. A block is recovered
 * only when it names an offered tool and its arguments satisfy that tool's schema.
 * Anything else stays in the text, where the tool.text steer already reports it.
 */

import type { ToolSpec } from "../core/contracts/ports";
import type { RecoveredCall, TextToolCallRecovery } from "../core/policies/textToolCalls";

const CALL = /<\|tool_call:start\|>\s*name="([^"]+)"([\s\S]*?)<\|tool_call:end\|>/g;
const ARG = /<\|tool_arg:start\|>\s*name="([^"]+)"\s+string="(true|false)"\s*<\|tool_arg:value\|>([\s\S]*?)<\|tool_arg:end\|>/g;

/** string="true" is the literal text; string="false" is a JSON scalar (number, boolean, null). */
const argValue = (raw: string, isString: boolean): unknown => {
	if (isString) return raw;
	const t = raw.trim();
	try {
		return JSON.parse(t);
	} catch {
		return t;
	}
};

const matchesType = (value: unknown, type: unknown): boolean => {
	switch (type) {
		case "string": return typeof value === "string";
		case "number": return typeof value === "number" && Number.isFinite(value);
		case "integer": return Number.isInteger(value);
		case "boolean": return typeof value === "boolean";
		case "object": return !!value && typeof value === "object" && !Array.isArray(value);
		case "array": return Array.isArray(value);
		default: return true;
	}
};

/** Arguments satisfy the tool's schema: every key declared, every required key present, every type right. */
export const satisfiesSchema = (input: Record<string, unknown>, schema: unknown): boolean => {
	const s = (schema ?? {}) as { properties?: Record<string, { type?: unknown }>; required?: string[] };
	const props = s.properties ?? {};
	if (Object.keys(input).some((k) => !(k in props))) return false;
	if ((s.required ?? []).some((k) => !(k in input))) return false;
	return Object.entries(input).every(([k, v]) => matchesType(v, props[k]?.type));
};

/** Parses solar's native blocks. Returns the valid calls and the text with recovered blocks removed. */
export const recoverSolarToolCalls = (text: string, specs: readonly ToolSpec[]): { calls: RecoveredCall[]; text: string } => {
	const calls: RecoveredCall[] = [];
	const remaining = text.replace(CALL, (block, name: string, body: string) => {
		const spec = specs.find((s) => s.name === name);
		if (!spec) return block;
		const input: Record<string, unknown> = {};
		for (const m of body.matchAll(ARG)) input[m[1]!] = argValue(m[3]!, m[2] === "true");
		if (!satisfiesSchema(input, spec.inputSchema)) return block;
		calls.push({ name, input });
		return "";
	});
	return { calls, text: remaining.trim() };
};

/** Solar's profile entry: the native syntax parser, as the behaviour's text-call recovery. */
export const solarTextToolCalls: TextToolCallRecovery = { recover: recoverSolarToolCalls };
