/** What every language module must answer, on samples of its own, and that shared code works for a language it has never
 *  heard of. Adding a language: add its samples to SAMPLES. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { entryFile, LANGUAGES, languageOf, parserOf, programStartedBy, sourceName, type Language } from "../../src/languages";
import { repairClassNames, testFileFor } from "../../src/harness/planning/planChecks";
import { hasTest } from "../../src/harness/tools/completionChecks";
import { createFileTools } from "../../src/tools/fileTools";

interface Samples {
	program: { path: string; source: string; command: string; name: string };
	/** The program's source with one syntax error, and the line it is on. */
	broken: { source: string; line: number };
	tests: { path: string; source: string; names: string[] };
	fix?: { line: string; fixed: string };
}
const MAIN = "package t;\npublic class Main {\n    public static void main(String[] args) {\n        System.out.println(args.length);\n    }\n}\n";
const PY = "import sys\n\ndef main():\n    print(len(sys.argv))\n\nif __name__ == \"__main__\":\n    main()\n";
const TS = "const args: string[] = process.argv.slice(2);\nconsole.log(args.length);\n";
const SAMPLES: Record<string, Samples> = {
	java: {
		program: { path: "src/main/java/t/Main.java", source: MAIN, command: 'mvn -q compile && java -cp "target/classes:$(cat target/cp.txt)" t.Main a.csv', name: "Main" },
		broken: { source: MAIN.replace("args.length);", "args.length)"), line: 4 },
		tests: { path: "src/test/java/t/MainTest.java", source: "class MainTest {\n    @Test\n    void printsCount() { }\n    void helper() { }\n}\n", names: ["printsCount"] },
		fix: { line: 's.replaceAll("\\[x\\]", "");', fixed: 's.replaceAll("\\\\[x\\\\]", "");' },
	},
	python: {
		program: { path: "main.py", source: PY, command: "python3 main.py a.csv", name: "main" },
		broken: { source: PY.replace("main():", "main()"), line: 3 },
		tests: { path: "tests/test_main.py", source: "class MainTest(unittest.TestCase):\n    def test_counts(self):\n        pass\n    def helper(self):\n        pass\n", names: ["test_counts"] },
	},
	node: {
		program: { path: "src/cli.ts", source: TS, command: "npm run build --silent && node dist/cli.js a.csv", name: "cli" },
		broken: { source: TS.replace("length);", "length;"), line: 2 },
		tests: { path: "src/cli.test.ts", source: 'test("counts the rows", () => {});\nfunction helper() {}\n', names: ["counts the rows"] },
	},
};

describe.each(LANGUAGES.map((l) => [l.id, l] as const))("%s", (id, language) => {
	const s = SAMPLES[id]!;
	it("has samples, and owns its files", () => {
		expect(s, `add samples for ${id}`).toBeDefined();
		expect(languageOf(s.program.path)).toBe(language);
		expect(sourceName(s.program.path)).toBe(s.program.name);
	});
	it("parses", async () => {
		if (!language.syntax) return;
		const [good, bad] = (await language.syntax([s.program.source, s.broken.source]))!;
		expect(good!.count).toBe(0);
		expect(bad).toMatchObject({ line: s.broken.line });
		expect(bad!.error).toBeTruthy();
	});
	it("finds its program and its tests", () => {
		const root = mkdtempSync(path.join(tmpdir(), "language-"));
		mkdirSync(path.dirname(path.join(root, s.program.path)), { recursive: true });
		writeFileSync(path.join(root, s.program.path), s.program.source);
		if (language.program) {
			expect(programStartedBy(s.program.command)).toEqual({ name: s.program.name, language });
			expect(entryFile(root, [s.program.path])).toBe(s.program.path);
		}
		if (language.tests) {
			expect(language.tests.names(s.tests.source)).toEqual(s.tests.names);
			expect(language.tests.fileFor(s.program.path)).toBe(s.tests.path);
		}
	});
	it("corrects only what it is certain of", () => {
		if (s.fix) expect(language.fixLine!(s.fix.line, s.fix.line)).toMatchObject({ line: s.fix.fixed, certain: true });
		for (const line of s.program.source.split("\n")) expect(language.fixLine?.(line, s.program.source)?.certain ?? false, line).toBe(false);
	});
});

describe("a language the shared code has never heard of", () => {
	const toy: Language = {
		id: "toy", name: "Toy", extensions: [".toy"],
		syntax: async (texts) => texts.map((t) => { const line = t.split("\n").findIndex((l) => l.includes("??")) + 1; return line ? { count: 1, line, error: "?? is not Toy" } : { count: 0 }; }),
		tests: { names: (src) => [...src.matchAll(/^check (\w+)/gm)].map((m) => m[1]!), fileFor: (p) => p.replace(".toy", ".check.toy") },
		program: { startedBy: (c) => /\btoy (\w+)\.toy/.exec(c)?.[1], entryFile: (_, files) => files.find((f) => f.endsWith("main.toy")) },
	};
	const all = LANGUAGES as Language[];
	afterEach(() => { all.splice(all.indexOf(toy), 1); });

	it("gets the edit guard, copy removal, class-name repair and test checks", async () => {
		all.push(toy);
		const root = mkdtempSync(path.join(tmpdir(), "toy-"));
		const src = "let total = sum(rows)\nprint the total value\nprint the last line\n";
		writeFileSync(path.join(root, "main.toy"), src);
		const edit = createFileTools({ root, syntax: parserOf }).find((t) => t.name === "edit_file") as unknown as { execute(i: unknown, c: unknown): Promise<string> };
		const send = (old_text: string, new_text: string) => edit.execute({ path: "main.toy", edits: [{ old_text, new_text }] }, {});
		const broken = await send("sum(rows)", "??");
		expect(broken).toContain("The edit is written, and");
		expect(broken).toContain("?? is not Toy.");
		expect(await send("let total = ??", "let total = sum(rows)")).not.toContain("is not Toy");
		expect(await send("let total = sum(rows)\n", "let total = add(rows)\nprint the total value\n")).toContain("the harness kept one copy");
		expect(readFileSync(path.join(root, "main.toy"), "utf8")).toBe(src.replace("sum", "add"));

		const plan = [{ id: "t1", title: "t", dependsOn: [], steps: [{ text: "x" }], checks: [{ kind: "run" as const, command: "toy maim.toy a.csv", expect: ["a"] }] }];
		expect(repairClassNames(plan, new Set(["main"])).tasks[0]!.checks![0]).toMatchObject({ command: "toy main.toy a.csv" });
		expect(testFileFor("main.toy")).toBe("main.check.toy");
		expect(hasTest("main.check.toy", "check adds\n", "adds")).toBe(true);
		expect(hasTest("main.check.toy", "adds\n", "*")).toBe(false);
	});
});

it("shared files name no more languages than when the split was made", () => {
	expect(execFileSync(process.execPath, ["scripts/check-boundaries.mjs"], { cwd: path.resolve(__dirname, "../.."), encoding: "utf8" })).toContain("language check:");
});
