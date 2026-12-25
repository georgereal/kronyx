import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { coerceJsonText, repairBrackets } from "../../src/agent/jsonSalvage";
import { expectArray, expectBoolean, expectInteger, expectObject, SchemaError } from "../../src/harness/core/contracts/parse";
import { parseTaskReplaceInput } from "../../src/harness/core/taskLedger";

describe("structured arguments sent as text", () => {
	it("reads the qwen task_replace payload that ended its brackets in the wrong order (advanced csv, 2026-12-21)", () => {
		const broken = readFileSync(new URL("../fixtures/qwen-adv-task-replace-broken.json.txt", import.meta.url), "utf8");
		const parsed = parseTaskReplaceInput({ tasks: broken });
		expect(parsed.tasks.length).toBeGreaterThan(0);
		expect(parsed.tasks[0]!.id).toBe("inv1");
	});

	it("reads a plain JSON-text array and object, and refuses text that cannot become one", () => {
		expect(expectArray('[{"a":1}]', "x")).toEqual([{ a: 1 }]);
		expect(expectObject('{"k":"v"}', "x")).toEqual({ k: "v" });
		expect(() => expectArray("not json at all", "input.tasks")).toThrow(SchemaError);
		expect(() => expectObject('["wrong kind"]', "input.o")).toThrow(/expected an object/);
	});

	it("reads numeric and boolean strings for scalar fields", () => {
		expect(expectInteger("3", "input.top")).toBe(3);
		expect(expectInteger("-2", "input.top", -5)).toBe(-2);
		expect(() => expectInteger("-2", "input.top")).toThrow(SchemaError);
		expect(() => expectInteger("three", "input.top")).toThrow(SchemaError);
		expect(expectBoolean("true", "input.flag")).toBe(true);
		expect(expectBoolean("false", "input.flag")).toBe(false);
		expect(() => expectBoolean("yes", "input.flag")).toThrow(SchemaError);
	});

	it("closes a container opened after a mismatched closer, and drops a closer with nothing open", () => {
		expect(repairBrackets('{"a":[{"b":1}]}')).toEqual({ a: [{ b: 1 }] });
		expect(repairBrackets('[{"b":1]}')).toEqual([{ b: 1 }]);
		expect(repairBrackets('{"a":1}}')).toEqual({ a: 1 });
		expect(repairBrackets('{"s":"x}]"}')).toEqual({ s: "x}]" });
	});

	it("coerceJsonText refuses a kind mismatch rather than returning the wrong structure", () => {
		expect(coerceJsonText('{"a":1}', "array")).toBeUndefined();
	});
});
