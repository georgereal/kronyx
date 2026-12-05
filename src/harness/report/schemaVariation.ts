/**
 * Schema-variation tracking (PLAN-022 3.1). A call whose argument shape departs
 * from its tool's declared schema is a structured data point: either the
 * harness accepted it anyway (salvage/tolerance absorbed the variant) or it was
 * refused for its shape. Semantic failures — the shape was right, the content
 * wasn't — are capability signal, not schema noise, and are not recorded.
 * Pure over the durable events, so ingestion and analysis share one answer.
 */

import type { SessionEvent } from "../core/contracts/events";
import { SHAPE_REFUSAL } from "./fidelity";

export interface ToolSchemaSpec {
	name: string;
	inputSchema: unknown;
}

export interface SchemaVariation {
	tool: string;
	receivedKeys: string[];
	expectedKeys: string[];
	outcome: "accepted" | "refused";
}

/** One argument shape per tool, counted across runs: which aliases the models actually emit, and how often the harness absorbed them. */
export interface SchemaFingerprint {
	tool: string;
	receivedKeys: string[];
	expectedKeys: string[];
	count: number;
	accepted: number;
	refused: number;
}

const RAW_INPUT = "<raw-string>";

export function schemaVariations(events: readonly SessionEvent[], specs: readonly ToolSchemaSpec[]): SchemaVariation[] {
	const byName = new Map(specs.map((s) => [s.name, s]));
	const requested = new Map<string, { name: string; input: unknown }>();
	for (const e of events) if (e.type === "tool.requested") requested.set(e.callId, { name: e.name, input: e.input });
	const out: SchemaVariation[] = [];
	for (const e of events) {
		if (e.type !== "tool.finished") continue;
		const req = requested.get(e.callId);
		const spec = req && byName.get(req.name);
		if (!req || !spec) continue;
		const schema = (spec.inputSchema ?? {}) as { properties?: Record<string, unknown>; required?: string[] };
		const expectedKeys = Object.keys(schema.properties ?? {}).sort();
		const raw = typeof req.input === "string";
		const receivedKeys = raw ? [RAW_INPUT] : Object.keys((req.input ?? {}) as object).sort();
		const unknown = raw || receivedKeys.some((k) => !expectedKeys.includes(k));
		const missing = !raw && (schema.required ?? []).some((k) => !receivedKeys.includes(k));
		if (!unknown && !missing) continue;
		const base = { tool: req.name, receivedKeys, expectedKeys };
		if (e.ok) out.push({ ...base, outcome: "accepted" });
		else if (raw || missing || SHAPE_REFUSAL.test(e.output)) out.push({ ...base, outcome: "refused" });
	}
	return out;
}

/** Groups variations by argument shape, most frequent first. */
export function schemaFingerprints(variations: readonly SchemaVariation[]): SchemaFingerprint[] {
	return mergeSchemaFingerprints(
		variations.map((v) => ({ tool: v.tool, receivedKeys: v.receivedKeys, expectedKeys: v.expectedKeys, count: 1, accepted: v.outcome === "accepted" ? 1 : 0, refused: v.outcome === "refused" ? 1 : 0 })),
	);
}

/** Sums fingerprints that share a tool and argument shape — across runs, or across lists. */
export function mergeSchemaFingerprints(fingerprints: readonly SchemaFingerprint[]): SchemaFingerprint[] {
	const byKey = new Map<string, SchemaFingerprint>();
	for (const fp of fingerprints) {
		const key = `${fp.tool}(${fp.receivedKeys.join(",")})`;
		const prev = byKey.get(key);
		if (prev) {
			prev.count += fp.count;
			prev.accepted += fp.accepted;
			prev.refused += fp.refused;
		} else byKey.set(key, { ...fp, receivedKeys: [...fp.receivedKeys], expectedKeys: [...fp.expectedKeys] });
	}
	return [...byKey.values()].sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));
}
