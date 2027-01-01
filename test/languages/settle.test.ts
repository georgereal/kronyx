import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { languageOf, sayTogether, settledHints, withBasis } from "../../src/languages";
import type { BuildError, CheckSession } from "../../src/languages/types";
import { settle } from "../../src/languages/engine/settle";

const P = "src/main/java/x/";
async function java(name: string, text: string) {
	const root = mkdtempSync(path.join(tmpdir(), "settle-"));
	try {
		const file = P + name;
		mkdirSync(path.join(root, P), { recursive: true });
		writeFileSync(path.join(root, file), text);
		let out = "";
		try { execFileSync("javac", ["-d", path.join(root, "o"), file], { cwd: root, stdio: "pipe" }); } catch (e) { out = String((e as { stderr: Buffer }).stderr); }
		const read = (p: string) => { try { return readFileSync(path.join(root, p), "utf8"); } catch { return undefined; } };
		const hints = await languageOf(file)!.build!.hintsIn!(root, out, read, 6, [file], []);
		const settled = await settledHints(root, out, hints, read, [file]);
		expect(readFileSync(path.join(root, file), "utf8")).toBe(text);
		return settled;
	} finally { rmSync(root, { recursive: true, force: true }); }
}

describe("a build's fixes, made together in a copy and followed to their end", () => {
	it("gives the whole chain of exceptions at once, callers included", async () => {
		const r = await java("A.java", "package x;\nclass E1 extends Exception {}\nclass E2 extends Exception {}\nclass E3 extends Exception {}\npublic class A {\n    static String open() throws E1, E2, E3 { return \"\"; }\n    static String use() {\n        return open();\n    }\n    public static void main(String[] args) {\n        System.out.println(use());\n    }\n}\n");
		expect(r.hints[0]!.fix).toContain("Line 7 becomes `static String use() throws E1, E2, E3 {`");
		expect(r.hints[1]).toMatchObject({ behind: true, line: 11 });
		expect(r.hints[1]!.fix).toContain("main(String[] args) throws E1, E2, E3 {`");
		expect(sayTogether(r.together)).toContain("it builds");
	}, 60_000);
	it("shows what a syntax error hides", async () => {
		const r = await java("R.java", "package x;\npublic class R {\n    static int count(String p) {\n        BufferedReader r = new BufferedReader(new FileReader(p));\n        int n = 0;\n        while (r.readLine() != null) n++;\n        return n;\n    }\n    public static void main(String[] args) {\n        int c = count(args[0])\n        System.out.println(c);\n    }\n}\n");
		const all = r.hints.map((h) => h.fix).join("\n");
		expect(all).toContain("import java.io.BufferedReader;");
		expect(all).toContain("throws FileNotFoundException, IOException {");
		expect(all).toContain("main(String[] args) throws");
		expect(r.together?.builds).toBe(true);
	}, 60_000);
});

describe("what was not compiled", () => {
	const err = (line: number, message: string): BuildError => ({ path: "a.x", line, message, detail: {} }) as BuildError;
	const session = (answers: (t: string) => BuildError[]): CheckSession => ({ files: ["a.x"], withImports: (t) => t, hints: () => [], close: () => undefined, errors: async (m) => JSON.stringify(answers(m.get("a.x") ?? "one\ntwo")) });
	const hint = { path: "a.x", line: 1, error: "bad", fix: "`one` is a number. Line 1 becomes `uno`." };
	const parse = (o: string) => JSON.parse(o) as BuildError[];
	it("an exact line that leaves its error standing is not given", async () => {
		const r = await settle([hint], [err(1, "bad")], () => "one\ntwo", session(() => [err(1, "bad")]), parse);
		expect(r.hints[0]!.fix).toContain("`one` is a number.");
		expect(r.hints[0]!.fix).not.toContain("uno");
	});
	it("claims nothing when the compiler here does not say what the build said", async () => {
		const r = await settle([hint], [err(1, "bad")], () => "one\ntwo", session(() => [err(2, "other")]), parse);
		expect(r).toEqual({ hints: [hint] });
	});
	it("says so, once, and only where it asks for something", () => {
		expect(withBasis(withBasis(hint)).fix).toBe(`${hint.fix} Not compiled, so only a suggestion.`);
		expect(withBasis({ ...hint, basis: "compiled" }).fix).toBe(hint.fix);
		expect(withBasis({ ...hint, fix: "`one` is a number." }).fix).toBe("`one` is a number.");
	});
});
