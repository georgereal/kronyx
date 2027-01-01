import { describe, expect, it } from "vitest";
import { inToolForm } from "../../src/tools/callForm";
import { findMatches, rejoinLiterals, replacementFor } from "../../src/tools/matching";

const form = (name: string, input: Record<string, unknown>, files: Record<string, string> = {}) =>
	inToolForm(name, input, { root: "/w", files: Object.keys(files), read: (p) => files[p] })?.input ?? input;

describe("a `\\n` between quotes (nemotron tiers-r9-java-billing, run 2)", () => {
	it("stays the code's own when the text has no line end of its own", () => {
		expect(form("replace_lines", { path: "src/A.java", start_line: 3, end_line: 3, new_text: "\t\tout.append(x).append('\\n');" }).new_text).toBe("\t\tout.append(x).append('\\n');");
		expect(form("replace_lines", { path: "a.ts", start_line: 3, end_line: 3, new_text: "const s = rows.join('\\n');" }).new_text).toBe("const s = rows.join('\\n');");
		expect(form("replace_lines", { path: "a.py", start_line: 3, end_line: 3, new_text: "    print(f'{a}\\n', end='')" }).new_text).toBe("    print(f'{a}\\n', end='')");
	});
	it("written out between lines is a line end, and the ones in strings stay", () => {
		expect(form("replace_lines", { path: "src/A.java", start_line: 3, end_line: 4, new_text: "int a = 1;\\nout.append('\\n');\\nreturn a;" }).new_text).toBe("int a = 1;\nout.append('\\n');\nreturn a;");
	});
	it("sent as a line end is put back", () => {
		expect(form("write_file", { path: "src/A.java", content: "class A {\n  String s = \"a\n\";\n  char c = '\n';\n}\n" }).content).toBe("class A {\n  String s = \"a\\n\";\n  char c = '\\n';\n}\n");
		expect(form("replace_lines", { path: "a.py", start_line: 1, end_line: 1, new_text: "x = 'a\nb'\ny = 2" }).new_text).toBe("x = 'a\\nb'\ny = 2");
	});
	it("finds the place of an old_text with the slip, and puts new_text right too", () => {
		const file = "for (I i : is) {\n    out.append(f(i)).append('\\n');;\n}\n";
		const old = "for (I i : is) {\n    out.append(f(i)).append('\n');;\n}";
		const m = findMatches(file, old);
		expect(m).toHaveLength(1);
		expect(replacementFor(m[0]!, file.slice(m[0]!.start, m[0]!.end), old, "for (I i : is) {\n    out.append(i.n()).append('\n');\n}")).toBe("for (I i : is) {\n    out.append(i.n()).append('\\n');\n}");
	});
	it("leaves every text alone that may run over lines", () => {
		for (const t of ["const a = `x\ny`;\n", "s = \"\"\"a\nb\"\"\"\nt = 1", "// don't\nint a; // can't\n", "# it's\nx = 1  # isn't\n", "/* it's\n * here's */\nint a;", "<p>Don't\n you can't</p>", "String s = \"\"\"\n  a 'b\n  c' \"\"\";"]) expect(rejoinLiterals(t)).toBe(t);
	});
});
