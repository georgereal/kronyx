/**
 * Deferred tool surface (vscode-free). Tool schemas are re-paid on every request: measured 2026-12-17 on
 * qwen r9, 46 schemas were 26k chars (~7.3k tokens) of every request — 35-45% of it — and the run used
 * 19 of them. This wrapper keeps the rest out of the advertised list while leaving them fully callable:
 *
 *  - specs() omits the deferred tools; `use_tool`'s description gains one compact line naming them;
 *  - a direct call by name still executes through the inner port — permission checks and approvals
 *    included (the port runs them per tool name), so deferring a mutating tool bypasses nothing;
 *  - use_tool {name} returns the schema, use_tool {name, input} executes it through the same path.
 *
 * The loop admits direct calls to deferred names on un-narrowed turns only (deferredNames()).
 */
import type { ToolPort, ToolSpec } from "../core/contracts";

/** Tools a code run at the scaffolded tiers rarely needs (none used in r9's 63 calls). */
export const FOCUSED_DEFER: ReadonlySet<string> = new Set([
	"recall_context", "explore_codebase", "memory_write",
	"get_call_hierarchy", "get_type_hierarchy", "get_signature_help", "get_completions", "get_selection_context",
	"get_file_structure", "list_code_actions", "apply_code_action", "post_edit_diagnostics", "rename_symbol", "format_document",
	"read_plan", "list_plans", "save_plan",
	"start_process", "poll_process", "stop_process",
	"browser_open", "browser_snapshot", "browser_eval", "browser_screenshot", "browser_close", "browser_click", "browser_type",
]);

export interface DeferringToolPort extends ToolPort {
	deferredNames(): ReadonlySet<string>;
}

export function withDeferred(inner: ToolPort, names: ReadonlySet<string>): DeferringToolPort {
	const all = () => inner.specs();
	const deferredSpecs = () => all().filter((s) => names.has(s.name) && s.name !== "use_tool");
	const deferred = () => new Set(deferredSpecs().map((s) => s.name));
	const catalogLine = () => {
		const d = [...deferred()];
		return d.length ? `\nAlso available by name (not listed to save tokens) — call directly, or use_tool {"name"} for the schema: ${d.join(", ")}.` : "";
	};
	return {
		specs: (): ToolSpec[] => {
			const d = deferred();
			if (!d.size) return [...all()];
			const kept = all().filter((s) => !d.has(s.name));
			const hasDispatcher = kept.some((s) => s.name === "use_tool");
			const out = kept.map((s) => (s.name === "use_tool" ? { ...s, description: `${s.description ?? ""}${catalogLine()}` } : s));
			if (!hasDispatcher)
				out.push({
					name: "use_tool",
					description: `Get the schema of, or run, a tool not listed upfront.${catalogLine()}`,
					inputSchema: { type: "object", properties: { name: { type: "string" }, input: { type: "object" } }, required: ["name"] },
				});
			return out;
		},
		deferredNames: deferred,
		async execute(name, input, callId, opts) {
			if (name === "use_tool") {
				const o = (input ?? {}) as { name?: unknown; input?: unknown };
				const target = typeof o.name === "string" ? o.name : "";
				if (deferred().has(target)) {
					if (o.input === undefined) {
						const spec = deferredSpecs().find((s) => s.name === target)!;
						return { ok: true, output: JSON.stringify({ name: spec.name, description: spec.description, inputSchema: spec.inputSchema, note: `Call ${spec.name} directly by name with these arguments.` }) };
					}
					return inner.execute(target, o.input, callId, opts);
				}
				if (!all().some((s) => s.name === "use_tool")) return { ok: false, output: `Unknown tool "${target}". Available by name: ${[...deferred()].join(", ") || "(none)"}.` };
			}
			return inner.execute(name, input, callId, opts);
		},
	};
}
