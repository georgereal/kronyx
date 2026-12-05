import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { literalEscapesInCode, shapeRefusalOwner, toolFidelityGates } from "../../src/harness/report/fidelity";
import { normalizeToolResult } from "../../src/context/ingest/normalizeToolResult";

function tool(callId: string, name: string, input: unknown, ok: boolean, output: string): SessionEvent[] {
	const envelope = normalizeToolResult({ toolExecutionId: callId, toolName: name, input, output, ok });
	return [
		{ type: "tool.requested", callId, name, input } as SessionEvent,
		{ type: "tool.finished", callId, name, ok, output, envelope, evidenceRef: envelope.evidenceRef } as SessionEvent,
	];
}

const byName = (gates: ReturnType<typeof toolFidelityGates>, prefix: string) => gates.find((g) => g.name.startsWith(prefix));

describe("tool-run fidelity gates (PLAN-022 2.3)", () => {
	it("passes an honest grep miss that carries the premise-check guidance", () => {
		const events = tool("g1", "run_command", { command: "grep -rn flux ." }, false, "exit 1\n(no matches — the search ran successfully and found nothing. This is a negative result, not an error.)");
		expect(byName(toolFidelityGates(events), "grep no-match")?.pass).toBe(true);
	});

	it("fails a bare grep miss with no guidance", () => {
		const events = tool("g1", "run_command", { command: "grep -rn flux ." }, true, "exit 1\n(no matches)");
		const gate = byName(toolFidelityGates(events), "grep no-match");
		expect(gate?.pass).toBe(false);
		expect(gate?.kind).toBe("harness");
	});

	it("fails a batch-shaped edit refused for shape, and passes a salvaged one", () => {
		const batch = { path: "a.js", edits: [{ old_text: "x", new_text: "y" }] };
		const refused = tool("e1", "file_editor", batch, false, "edits array is missing — pass edits: [{old_text, new_text}]");
		expect(byName(toolFidelityGates(refused), "batch-shaped")?.pass).toBe(false);
		const salvaged = tool("e2", "file_editor", batch, true, "Applied 1 edit to a.js.");
		expect(byName(toolFidelityGates(salvaged), "batch-shaped")?.pass).toBe(true);
	});

	it("does not confuse a semantic edit mismatch with a shape refusal", () => {
		const events = tool("e1", "file_editor", { path: "a.js", edits: [{ old_text: "x", new_text: "y" }] }, false, "edits[0] matched nothing in a.js — the file is unchanged.");
		expect(byName(toolFidelityGates(events), "batch-shaped")?.pass).toBe(true);
	});

	it("checks envelope outcomes against the tool's ok flag", () => {
		const consistent = [...tool("s1", "search_files", { pattern: "zz" }, true, "No matches.")];
		expect(byName(toolFidelityGates(consistent), "envelope outcome")?.pass).toBe(true);
		const broken = (consistent as unknown as { type: string; envelope?: { outcome: string } }[]).map((e) => (e.type === "tool.finished" ? { ...e, ok: false } : e));
		expect(byName(toolFidelityGates(broken as unknown as SessionEvent[]), "envelope outcome")?.pass).toBe(false);
	});

	it("is a no-op pass on runs with no applicable tool results", () => {
		const gates = toolFidelityGates([]);
		expect(gates).toHaveLength(4);
		expect(gates.every((g) => g.pass)).toBe(true);
	});

	it("owns a batch refusal as harness only when every entry had a complete old/new pair", () => {
		const complete = { path: "a.js", edits: [{ old_text: "x", new_text: "y" }] };
		expect(shapeRefusalOwner(complete, "edits array is missing")).toBe("harness");
		const partial = { path: "a.js", edits: [{ new_text: "y" }] };
		expect(shapeRefusalOwner(partial, "Edit 2: old_text is empty or missing")).toBe("model");
	});

	it("owns a missing required field as the model's error", () => {
		expect(shapeRefusalOwner({ tasks: [{ id: "t1" }] }, "invalid input: input.tasks[0]: input.title: expected a non-empty string, got missing")).toBe("model");
		expect(shapeRefusalOwner({ path: "a.js" }, "invalid input: path: expected a string, got missing")).toBe("model");
	});

	it("ignores results that are not shape refusals at all", () => {
		expect(shapeRefusalOwner({ path: "a.js" }, "edit matched nothing")).toBeUndefined();
	});
});

describe("literal escape sequences in source edits", () => {
	it("flags a backslash-n written into code (the solar/gpt-5-nano ExcelReader edit)", () => {
		expect(literalEscapesInCode("ParseResult pr = parseSheet(sheet);\\n        List<RowData> rows = pr.getRows();")).toBeDefined();
	});
	it("does not flag an escape inside a string literal", () => {
		expect(literalEscapesInCode('System.out.println("a\\nb");')).toBeUndefined();
		expect(literalEscapesInCode('String s = "quote \\" then \\n inside";')).toBeUndefined();
	});
	it("flags a source edit with an escape in code and passes a clean one", () => {
		const bad = tool("e1", "file_editor", { command: "str_replace", path: "ExcelReader.java", new_text: "int a = 1;\\n int b = 2;" }, true, "Edited ExcelReader.java.");
		const good = tool("e2", "file_editor", { command: "str_replace", path: "ExcelReader.java", new_text: 'System.out.println("x\\n");' }, true, "Edited ExcelReader.java.");
		expect(byName(toolFidelityGates(bad), "source edits")?.pass).toBe(false);
		expect(byName(toolFidelityGates(good), "source edits")?.pass).toBe(true);
	});
});
