/** The rule files (docs/language-rules.md): each can be read, each rule is reached by a recorded output or its own example,
 *  and each recorded output of a tool gets an answer and, for a test run, its failing tests. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { explainer } from "../../src/languages/engine/explain";
import { failureHelp, JAVA_FILTERS } from "../../src/languages/java/failureHelp";
import { buildErrors } from "../../src/languages";
import { RULE_FILES as JAVA } from "../../src/languages/java/rules";
import { answer, everywhere, type MessageRule } from "../../src/languages/engine/messages";
import { errorsBy } from "../../src/languages/engine/compile";
import { join, type RuleFile, type RuleKind } from "../../src/languages/engine/files";
import { readTests } from "../../src/languages/engine/results";
import type { Tool } from "../../src/languages/engine/tools";
import { TOOLS } from "../../src/languages/tools";
import { RULE_FILES as NODE, RULES as NODE_RULES } from "../../src/languages/node/rules";
import { RULE_FILES as PYTHON, RULES as PYTHON_RULES } from "../../src/languages/python/rules";
import { failedTests } from "../../src/context/ingest/testFailures";
import { testSummary } from "../../src/languages/testSummary";

const DIR = path.join(import.meta.dirname, "../../eval/faults/samples");
type Set = { samples: Record<string, { output: string }> };
const SETS = Object.fromEntries(readdirSync(DIR).filter((f) => f.endsWith(".json")).map((f) => [f.slice(0, -5), JSON.parse(readFileSync(path.join(DIR, f), "utf8")) as Set]));
const outputs = (set: string) => Object.entries(SETS[set]!.samples).map(([name, s]) => [name, s.output] as const);

const LANGUAGES = {
	python: { files: PYTHON, rules: PYTHON_RULES, failure: PYTHON.python.tool.reads.failure, sets: ["python", "unittest", "pytest", "pandas"] },
	node: { files: NODE, rules: NODE_RULES, failure: NODE.node.tool.reads.failure, sets: ["node", "npm", "node-test", "vitest", "jest", "react"] },
};
/** A plain comparison of two values: the output says all there is to say. */
const PLAIN = /^(?:python\/AssertionError|node\/assert(?:-deep)?|(?:unittest|pytest|node-test|vitest|jest)\/(?:equal|text|in|list|truth|deep|nested|called|contain|undef|message|class|param|two|match|error|rejects|ok|module-name|no-dir|exit|no-match|no-file|param-names|dict|true|none))$/;

describe.each(Object.entries(LANGUAGES))("%s", (_, l) => {
	const explain = explainer(l.rules, l.failure);
	const hits = new globalThis.Set<MessageRule>();
	const every = l.sets.flatMap((s) => outputs(s).map(([name, text]) => [`${s}/${name}`, text] as const));

	it("explains what each tool printed", () => {
		const silent = every.filter(([name, text]) => !explain(text, undefined, (r) => hits.add(r)) && !PLAIN.test(name)).map(([name]) => name);
		expect(silent).toEqual([]);
	});
	it("has no rule that nothing reaches", () => {
		const unreached: string[] = [];
		for (const [file, f] of Object.entries(l.files) as Array<[string, RuleFile]>) for (const kind of ["command", "failure"] as RuleKind[]) for (const r of f[kind] ?? []) {
			if (r.example === undefined) { if (!hits.has(r)) unreached.push(`${file}: ${r.name ?? ""} ${r.when ?? ""}`); continue; }
			let hit: MessageRule | undefined;
			const f1 = { name: r.name ?? "", msg: r.example };
			answer(join([f])[kind].filter((x) => (r.name ? x.name === r.name : !x.name)), f1, {}, {}, (x) => { hit = x; });
			if (hit !== r) unreached.push(`${file}: the example of ${r.name ?? ""} ${r.when ?? ""} reaches ${hit ? `${hit.name ?? ""} ${hit.when}` : "none"}`);
		}
		expect(unreached).toEqual([]);
	});
});

describe("typescript", () => {
	const errors = NODE.typescript.tool.reads.error;
	const rules = NODE_RULES.compile;
	const hits = new globalThis.Set<MessageRule>();
	it("reads and explains every error of the compiler", () => {
		const wrong = outputs("typescript").flatMap(([name, text]) => {
			const found = errorsBy(errors, text, () => true);
			if (!found.length) return [`${name}: no error read`];
			return found.filter((e) => !answer(rules, { name: e.code!, msg: e.message.slice(e.code!.length + 2) }, {}, {}, (r) => hits.add(r))).map((e) => `${name}: ${e.message}`);
		});
		expect(wrong).toEqual([]);
		const codes = new globalThis.Set(outputs("typescript").flatMap(([, text]) => errorsBy(errors, text, () => true).map((e) => e.code)));
		const unreached = (rules as MessageRule[]).filter((r) => codes.has(r.name!) && !hits.has(r) && !(r.example && answer([r], { name: r.name!, msg: r.example })));
		expect(unreached.map((r) => `${r.name} ${r.when}`)).toEqual([]);
	});
});

describe("java", () => {
	const hits = new globalThis.Set<MessageRule>();
	const hit = (r: MessageRule) => hits.add(r);
	const recorded = JSON.parse(readFileSync(path.join(DIR, "../failures-output.json"), "utf8")) as Record<string, Record<string, unknown>>;
	it("explains what Gradle and Spring printed", () => {
		// A comparison of two values, and errors of the compiler, which have their own readers.
		const plain = /^(?:gradle\/(?:compile|compile-test|boot-lib|equal|message|error|two|named|param|before)|spring\/(?:json-path-value|content|content-type))$/;
		const silent = ["gradle", "spring"].flatMap((s) => outputs(s).filter(([name, text]) => !failureHelp(text, undefined, hit) && !plain.test(`${s}/${name}`)).map(([name]) => `${s}/${name}`));
		expect(silent).toEqual([]);
	});
	it("has no rule that nothing reaches", () => {
		for (const set of Object.values(recorded)) for (const text of Object.values(set)) if (typeof text === "string") failureHelp(text, undefined, hit);
		const unreached: string[] = [];
		for (const [file, f] of Object.entries(JAVA) as unknown as Array<[string, RuleFile]>) for (const kind of ["command", "build", "failure"] as RuleKind[]) for (const r of f[kind] ?? []) {
			if (hits.has(r)) continue;
			let own: MessageRule | undefined;
			if (r.example !== undefined) answer((f[kind] ?? []).filter((x) => x.name === r.name), { name: r.name ?? "", msg: r.example }, { differ: () => "x", substring: () => "x", inner: () => "x", circle: () => "x" }, JAVA_FILTERS, (x) => { own = x; });
			if (own !== r) unreached.push(`${file}/${kind}: ${r.name ?? ""} ${(r.when ?? "").slice(0, 90)}`);
		}
		expect(unreached).toEqual([]);
	});
	it("names the build file of the tool that ran", () => {
		expect(failureHelp(SETS.gradle!.samples["no-junit"]!.output)).toContain("`build.gradle` does not bring in JUnit 5");
	});
	it("reads each of Gradle's compiler errors once", () => {
		expect(buildErrors(SETS.gradle!.samples.compile!.output).map((e) => [e.line, e.column, e.message])).toEqual([[5, 23, "cannot find symbol"]]);
	});
});

const readers: Record<string, string> = { unittest: "python", pytest: "pytest", "node-test": "node", vitest: "vitest", jest: "jest", gradle: "gradle" };
describe.each(Object.entries(readers))("the results of %s", (set, id) => {
	const reader = (TOOLS.find((t) => t.id === id) as Tool).reads!.tests!;
	it("are read, with a place and a message for each failing test, and end in Maven's form", () => {
		const wrong: string[] = [];
		for (const [name, text] of outputs(set).filter(([n]) => set !== "gradle" || /^(?:equal|message|error|two|named|param|before)$/.test(n))) {
			const run = readTests(reader, text);
			if (!run) { if (!/^(?:no-|none|no$)/.test(name)) wrong.push(`${name}: not read`); continue; }
			// The same without what a package manager prints above it, and without blanks around it.
			for (const less of [text.trim(), text.replace(/^(?:\s*(?:> .*)?\n)+/, "").trim()]) if (readTests(reader, less)?.failures.length !== run.failures.length) wrong.push(`${name}: read otherwise without its banner`);
			if (/no-|none|^ok$/.test(name)) continue;
			if (!run.failures.length) wrong.push(`${name}: no failure`);
			for (const f of run.failures) if (!f.message || (!f.line && !/import|syntax|collect|module|esm|names/.test(name))) wrong.push(`${name}: ${JSON.stringify(f)}`);
			const again = failedTests(testSummary(text));
			if (again.length !== run.failures.length) wrong.push(`${name}: ${run.failures.length} failures, ${again.length} in the summary:\n${testSummary(text).slice(text.length)}`);
		}
		expect(wrong).toEqual([]);
	});
});

it("every pattern of every tool can be read", () => {
	const walk = (v: unknown): void => { if (typeof v === "string") everywhere(v); else if (v && typeof v === "object") Object.values(v).forEach(walk); };
	for (const t of TOOLS) { walk(t.reads); walk(t.noise); if (t.frames) everywhere(t.frames); }
});
