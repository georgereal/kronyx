/** Every rule file has the form src/languages/rules.schema.json describes, and its patterns have the groups they are read by. */
import Ajv from "ajv";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { RuleFile } from "../../src/languages/engine/files";
import { pattern } from "../../src/languages/engine/messages";
import type { Tool } from "../../src/languages/engine/tools";

const ROOT = path.join(import.meta.dirname, "../../src/languages");
const read = (f: string): unknown => JSON.parse(readFileSync(path.join(ROOT, f), "utf8"));
const FILES = readdirSync(ROOT, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".json") && f !== "rules.schema.json");
const valid = new Ajv({ allErrors: true, jsonPointers: true }).compile(read("rules.schema.json") as object);
const problems = (file: unknown): string[] => (valid(file) ? [] : (valid.errors ?? []).map((e) => `${e.dataPath} ${e.message} ${JSON.stringify(e.params)}`));

describe.each(FILES)("%s", (name) => {
	const file = read(name) as RuleFile & { tool?: Tool; tools?: Tool[]; $schema?: string };
	it("has the form of the schema", () => {
		expect(problems(file)).toEqual([]);
		expect(path.join(ROOT, path.dirname(name), file.$schema!)).toBe(path.join(ROOT, "rules.schema.json"));
	});
	it("has the groups its patterns are read by", () => {
		const needed: Array<[string | undefined, string[]]> = [[file.frame?.at, ["path", "line"]]];
		for (const t of [file.tool ?? [], file.tools ?? []].flat()) {
			for (const e of t.reads?.error ?? []) needed.push([e, ["path", "line", "message"]]);
			for (const e of t.reads?.failure ?? []) needed.push([e, ["name", "message"]]);
			const r = t.reads?.tests;
			needed.push(...[r?.place ?? []].flat().map((p): [string, string[]] => [p, ["path", "line"]]), [r?.also, ["message"]], [r?.values, ["expected", "was"]], [r?.kind, ["kind"]], [r?.file, ["path"]], [r?.lines, ["message"]]);
		}
		const missing = needed.flatMap(([p, groups]) => (p ? groups.filter((g) => !pattern(p).source.includes(`(?<${g}>`)).map((g) => `${g} in ${p}`) : []));
		expect(missing).toEqual([]);
	});
});

it("finds a field that does not exist, and a rule that says nothing", () => {
	expect(problems({ about: "x", failure: [{ wen: "a", say: "b" }] }).join()).toContain("wen");
	expect(problems({ about: "x", failure: [{ when: "a" }] })).not.toEqual([]);
});
