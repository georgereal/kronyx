import { describe, expect, it } from "vitest";
import { chatBody, dropNullArgs, responsesBody, strictToolSchema } from "../src/agent/openaiWire";
import { providerShapes } from "../src/harness/adapters/apiShapes";

const checks = {
	type: "object",
	properties: {
		path: { type: "string", description: "file" },
		mode: { type: "string", enum: ["a", "b"] },
		limit: { type: "integer", minimum: 1 },
		checks: { type: "array", items: { type: "object", properties: { kind: { type: "string" }, expect: { type: "array", items: { type: "string" } } }, required: ["kind"] } },
	},
	required: ["path"],
};

describe("strict tool schemas", () => {
	it("closes objects, requires every property, makes optional ones nullable, drops unsupported keywords", () => {
		expect(strictToolSchema(checks)).toEqual({
			type: "object",
			properties: {
				path: { type: "string", description: "file" },
				mode: { type: ["string", "null"], enum: ["a", "b", null] },
				limit: { type: ["integer", "null"] },
				checks: {
					type: ["array", "null"],
					items: { type: "object", properties: { kind: { type: "string" }, expect: { type: ["array", "null"], items: { type: "string" } } }, required: ["kind", "expect"], additionalProperties: false },
				},
			},
			required: ["path", "mode", "limit", "checks"],
			additionalProperties: false,
		});
	});

	it("a free-form object, a map or an empty schema is not convertible", () => {
		expect(strictToolSchema({ type: "object", properties: { input: { type: "object" } } })).toBeUndefined();
		expect(strictToolSchema({ type: "object", properties: {}, additionalProperties: { type: "string" } })).toBeUndefined();
		expect(strictToolSchema({})).toBeUndefined();
	});

	it("nulls for left-out fields are dropped at every depth; array members stay", () => {
		expect(dropNullArgs({ a: 1, b: null, c: { d: null, e: [null, { f: null }] } })).toEqual({ a: 1, c: { e: [null, {}] } });
	});

	it("bodies send convertible tools strict and the rest as before", () => {
		const tools = [
			{ name: "read", description: "", inputSchema: checks },
			{ name: "use_tool", description: "", inputSchema: { type: "object", properties: { input: { type: "object" } } } },
		];
		const r = responsesBody({ model: "m", instructions: "", input: [], tools, strictTools: true }).tools as Array<{ strict: boolean }>;
		expect(r.map((t) => t.strict)).toEqual([true, false]);
		const off = responsesBody({ model: "m", instructions: "", input: [], tools }).tools as Array<{ strict: boolean; parameters: unknown }>;
		expect(off.map((t) => t.strict)).toEqual([false, false]);
		expect(off[0]!.parameters).toBe(checks);
		const c = chatBody({ model: "m", messages: [], tools, strictTools: true }).tools as Array<{ function: { strict?: boolean } }>;
		expect(c.map((t) => t.function.strict)).toEqual([true, undefined]);
	});

	it("OpenRouter turns it on for nemotron's paid endpoints only", () => {
		const shapes = providerShapes("openrouter");
		// Off since 2026-12-24: strict decoding cut nemotron strings at a bare `"` (adv-v10-plan-r18).
		expect(shapes.responses?.strictTools?.("nvidia/nemotron-3.5-lightning")).toBe(false);
		expect(shapes.chat?.strictTools?.("nvidia/nemotron-3.5-lightning:free")).toBe(false);
		expect(shapes.responses?.strictTools?.("qwen/qwen3-coder")).toBe(false);
		expect(providerShapes("openai").responses?.strictTools).toBeUndefined();
	});
});

import { parseCompletionCheck } from "../src/harness/core/contracts/tasks";
import { SchemaError } from "../src/harness/core/contracts/parse";

describe("task_replace and its checks", () => {
	it("task_replace stays non-strict even with strict schemas on", () => {
		const tools = [{ name: "task_replace", description: "", inputSchema: checks }];
		const r = responsesBody({ model: "m", instructions: "", input: [], tools, strictTools: true }).tools as Array<{ strict: boolean }>;
		expect(r[0]!.strict).toBe(false);
	});

	it("a test check missing its file says so, with the fields a run check uses", () => {
		let err: unknown;
		try {
			parseCompletionCheck({ kind: "test", file: null, name: "x" }, "input.tasks[7].checks[0]");
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(SchemaError);
		expect((err as Error).message).toContain("a test check needs file and name");
		expect((err as Error).message).toContain("this one lacks file");
		expect((err as Error).message).toContain('kind "run" with command and expect');
	});
});
