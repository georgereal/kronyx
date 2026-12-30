import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MODEL_DECIDES, NOT_ORDINARY, NO_SAMPLE, SAMPLES } from "../../eval/faults/javacMessages";
import { compileFixHints, escapeFix } from "../../src/languages/java/compileHints";
import { messageHelp } from "../../src/languages/java/messageHelp";

describe("javac's messages are sorted once", () => {
	const samples = [...new Set(Object.keys(SAMPLES).map((k) => k.replace(/#\d+$/, "")))];
	it("no message is in two groups", () => {
		expect(samples.filter((k) => NO_SAMPLE.has(k) || NOT_ORDINARY.some((g) => g.keys.test(k)))).toEqual([]);
	});
	it("every sample has a correction or a rule in the saved score, and none is wrong", () => {
		const saved = JSON.parse(readFileSync("eval/faults/messages.json", "utf8")) as Record<string, string>;
		expect(Object.keys(SAMPLES).filter((k) => !/^(?:harness|edit|model)$/.test(saved[k] ?? ""))).toEqual([]);
	});
	it("a message left to the model says why, once; one that gets an edit is not left to it", () => {
		const saved = JSON.parse(readFileSync("eval/faults/messages.json", "utf8")) as Record<string, string>;
		const placed = MODEL_DECIDES.flatMap((g) => g.keys);
		expect(placed.filter((k, i) => placed.indexOf(k) !== i)).toEqual([]);
		expect([...placed].sort()).toEqual(Object.keys(SAMPLES).filter((k) => saved[k] === "model").sort());
	});
});

describe("a rule for a message no other rule explains", () => {
	it("uses the names in the message, without their packages", () => {
		expect(messageHelp("incomparable types: java.lang.Integer and java.lang.String")).toContain("`Integer`");
		expect(messageHelp("java.util.List is abstract; cannot be instantiated")).toMatch(/^`List` is an interface/);
		expect(messageHelp("cannot assign a value to final variable count")).toMatch(/^`count` is `final`/);
	});
	it("reads the second line of a message", () => {
		expect(messageHelp("unexpected type", "required: reference\nfound: int")).toContain("`Integer`");
		expect(messageHelp("unexpected type", "required: variable\nfound: value")).toContain("`==`");
	});
	it("says nothing about a message it does not know", () => expect(messageHelp("something new")).toBeUndefined());
	it("a folder that begins with u keeps every backslash", () => {
		expect(escapeFix('String s = "C:\\users\\a";')?.line).toBe('String s = "C:\\\\users\\\\a";');
		expect(escapeFix('String s = "\\u00e9\\n";')).toBeUndefined();
	});
});

describe("what the code itself shows comes before a general sentence", () => {
	const at = (text: string, line: number, message: string, more = "") => compileFixHints(`[ERROR] /w/src/A.java:[${line},9] ${message}${more}`, (p) => (p.endsWith("A.java") ? text : undefined))[0];
	it("marks a sentence that only explains the message", () => {
		expect(at("class A {\n  void f() {\n    int n = 09;\n  }\n}\n", 3, "illegal digit in an octal literal")?.general).toBe(true);
	});
	it("gives the corrected line for a variable declared twice with one type", () => {
		const hint = at("class A {\n  void f(String[] a) {\n    int n = 0;\n    int n = a.length;\n    g(n);\n  }\n}\n", 4, "variable n is already defined in method f(java.lang.String[])");
		expect(hint?.fix).toContain("change line 4 to `n = a.length;`");
		expect(hint?.general).toBeUndefined();
	});
	it("tells a method to make the list it returns, on every line that uses it", () => {
		const text = "import java.util.*;\nclass A {\n  static void run() {\n    List<String> rows = new ArrayList<>();\n    rows = read();\n  }\n  static List<String> read() {\n    rows.add(\"a\");\n    return rows;\n  }\n}\n";
		for (const n of [8, 9]) {
			const hint = at(text, n, "cannot find symbol", "\n[ERROR]   symbol:   variable rows\n[ERROR]   location: class A");
			expect(hint?.fix).toContain("Declare it at the start of `read`, after line 7: `List<String> rows = new ArrayList<>();`");
		}
	});
});
