import { expect, it } from "vitest";
import { salvageJson } from "../../src/agent/jsonSalvage";

it("strict valid JSON parses unchanged", () => {
	expect(salvageJson('{"a": 1, "b": [2, 3]}')).toEqual({ a: 1, b: [2, 3] });
});

it("trailing garbage after a complete root is dropped (solar case)", () => {
	const raw = '{"tasks": [{"id": "inv1", "steps": [{"id": "s1"}]}]})}';
	expect(salvageJson(raw)).toEqual({ tasks: [{ id: "inv1", steps: [{ id: "s1" }] }] });
});

it("trailing prose after the object is dropped", () => {
	expect(salvageJson('{"a": 1} here is why I did this')).toEqual({ a: 1 });
});

it("braces inside strings do not confuse the scanner", () => {
	expect(salvageJson('{"text": "use { and } here"} garbage')).toEqual({ text: "use { and } here" });
});

it("escaped quotes inside strings do not confuse the scanner", () => {
	expect(salvageJson('{"text": "say \\"hi\\" then } done"} trailing')).toEqual({ text: 'say "hi" then } done' });
});

it("truncated object is closed best-effort", () => {
	const salvaged = salvageJson('{"tasks": [{"id": "inv1", "title": "survey"') as { tasks?: unknown[] };
	expect(Array.isArray(salvaged?.tasks)).toBe(true);
});

it("truncated mid-string closes the string and structures", () => {
	const salvaged = salvageJson('{"path": "src/index') as { path?: string };
	expect(typeof salvaged).toBe("object");
});

it("unsalvageable garbage returns undefined", () => {
	expect(salvageJson("not json at all")).toBeUndefined();
	expect(salvageJson("")).toBeUndefined();
});

it("trailing comma inside a closed root", () => {
	expect(salvageJson('{"a": 1,}')).toEqual({ a: 1 });
});

it("reads a text with real line ends and tabs in it", () => {
	expect(salvageJson('{"path": "A.java", "content": "class A {\n\tint n;\n}"}')).toEqual({ path: "A.java", content: "class A {\n\tint n;\n}" });
});
