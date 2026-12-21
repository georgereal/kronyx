import { describe, expect, it } from "vitest";
import type { ToolPort } from "../../src/harness/core/contracts";
import { FOCUSED_DEFER, withDeferred } from "../../src/harness/tools/deferredTools";
import { AUTONOMY_MATRIX } from "../../src/harness/control/matrix";

const spec = (name: string, description = `${name} does things`) => ({ name, description, inputSchema: { type: "object", properties: { x: { type: "string" } } } });
function innerPort(names: string[]) {
	const calls: { name: string; input: unknown }[] = [];
	const port: ToolPort = { specs: () => names.map((n) => spec(n)), execute: async (name, input) => (calls.push({ name, input }), { ok: true, output: `ran ${name}` }) };
	return { port, calls };
}

describe("deferred tool surface", () => {
	it("omits deferred schemas, names them in one line on use_tool, and still runs them through the inner port", async () => {
		const { port, calls } = innerPort(["read_file", "edit_file", "use_tool", "rename_symbol", "get_call_hierarchy"]);
		const d = withDeferred(port, FOCUSED_DEFER);
		const names = d.specs().map((s) => s.name);
		expect(names).toEqual(["read_file", "edit_file", "use_tool"]);
		expect(d.specs().find((s) => s.name === "use_tool")?.description).toContain("rename_symbol, get_call_hierarchy");
		expect([...d.deferredNames()].sort()).toEqual(["get_call_hierarchy", "rename_symbol"]);
		// Direct call by name: executed by the inner port (whose permission checks run per tool name).
		expect((await d.execute("rename_symbol", { x: "a" })).output).toBe("ran rename_symbol");
		// use_tool {name} → schema; {name, input} → executed by the inner port under the real name.
		const schema = JSON.parse((await d.execute("use_tool", { name: "get_call_hierarchy" })).output);
		expect(schema.inputSchema.properties.x).toBeDefined();
		await d.execute("use_tool", { name: "get_call_hierarchy", input: { x: "b" } });
		expect(calls.map((c) => c.name)).toEqual(["rename_symbol", "get_call_hierarchy"]);
	});

	it("adds a dispatcher when the host has none, and passes through everything else", async () => {
		const { port } = innerPort(["read_file", "browser_open"]);
		const d = withDeferred(port, FOCUSED_DEFER);
		expect(d.specs().map((s) => s.name)).toEqual(["read_file", "use_tool"]);
		expect((await d.execute("use_tool", { name: "browser_open", input: {} })).output).toBe("ran browser_open");
	});

	it("is on for the scaffolded tiers only", () => {
		expect(AUTONOMY_MATRIX["l0-supervised"].toolAdaptation.deferUnusedTools).toBe(true);
		expect(AUTONOMY_MATRIX["l1-scaffolded"].toolAdaptation.deferUnusedTools).toBe(true);
		expect(AUTONOMY_MATRIX["l2-guided"].toolAdaptation.deferUnusedTools).toBe(false);
		expect(AUTONOMY_MATRIX["l3-autonomous"].toolAdaptation.deferUnusedTools).toBe(false);
	});
});
