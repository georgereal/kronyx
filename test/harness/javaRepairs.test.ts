/** Build errors with one mechanical repair, made by the harness (nemotron adv-focus-r19: two tasks were given up over one
 *  such error each, with the fix already spelled out in Next). */
import { describe, expect, it } from "vitest";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { repairOf } from "../../src/languages/java/repairs";

const lines = (...l: string[]) => l.join("\n");
function fix(files: Record<string, string>, at: string, line: number, error: string, may = Object.keys(files)) {
	return repairOf({ path: at, line, error, fix: "" }, (p) => files[p], may);
}

describe("private on a method another class calls", () => {
	const ERR = "load(java.lang.String) has private access in x.Store";
	const store = lines("package x;", "class Store {", "  // private helper load(", "  @Deprecated private static String load(String p) { return p; }", "  private int n;", "}");
	it("is taken off that method and nothing else", () => {
		const r = fix({ "x/Store.java": store, "x/App.java": "" }, "x/App.java", 3, ERR)!;
		expect(r.path).toBe("x/Store.java");
		expect(r.text).toBe(store.replace("@Deprecated private static", "@Deprecated static"));
		expect(r.said).toContain("line 4");
	});
	it("stays on a file the run did not write, and where two methods share the name", () => {
		expect(fix({ "x/Store.java": store }, "x/App.java", 3, ERR, ["x/App.java"])).toBeUndefined();
		const two = store.replace("  private int n;", "  private static String load(int n) { return null; }");
		expect(fix({ "x/Store.java": two }, "x/App.java", 3, ERR)).toBeUndefined();
	});
});

describe("a catch nothing in its try throws", () => {
	const ERR = "exception java.io.IOException is never thrown in body of corresponding try statement";
	const drop = (text: string, line: number) => fix({ "A.java": text }, "A.java", line, ERR)?.text;
	it("goes with its try, and the body stays", () => {
		const t = lines("class A {", "  void m() {", "    try {", "      int n = 1;", "      if (n > 0) {", "        go(\"}\");", "      }", "    } catch (IOException e) {", "      log(e);", "    }", "    end();", "  }", "}");
		expect(drop(t, 8)).toBe(lines("class A {", "  void m() {", "    int n = 1;", "    if (n > 0) {", "      go(\"}\");", "    }", "    end();", "  }", "}"));
	});
	it("goes alone when the try has resources, another catch, or a finally", () => {
		const t = (open: string, ...tail: string[]) => lines("class A { void m() {", `  ${open}`, "    go();", "  } catch (IOException e) {", "    log(e);", ...tail, "} }");
		expect(drop(t("try (var r = open()) {", "  }"), 4)).toBe(lines("class A { void m() {", "  try (var r = open()) {", "    go();", "  }", "} }"));
		expect(drop(t("try {", "  } finally {", "    end();", "  }"), 4)).toBe(lines("class A { void m() {", "  try {", "    go();", "  } finally {", "    end();", "  }", "} }"));
		const second = lines("class A { void m() {", "  try {", "    go();", "  } catch (RuntimeException e) {", "    log(e);", "  } catch (IOException e) {", "    log(e);", "  }", "} }");
		expect(drop(second, 6)).toBe(lines("class A { void m() {", "  try {", "    go();", "  } catch (RuntimeException e) {", "    log(e);", "  }", "} }"));
	});
	it("is left to the model when it catches two types, or the body would declare a name twice", () => {
		expect(drop(lines("try {", "  go();", "} catch (IOException | RuntimeException e) {", "}"), 3)).toBeUndefined();
		expect(drop(lines("void m() {", "  try {", "    int n = 1;", "  } catch (IOException e) {", "  }", "  int n = 2;", "}"), 4)).toBeUndefined();
	});
});

it("a call that no longer fits the project's own method names the declaration, and either side may be the old one", () => {
	const src = lines("package x;", "class A {", "  void m() {", "    row(1, true);", "  }", "  private static void row(int n) {", "  }", "}");
	const out = "[ERROR] /A.java:[4,5] method row in class x.A cannot be applied to given types;\n  required: int\n  found:    int,boolean\n  reason: actual and formal argument lists differ in length";
	const said = compileFixHints(out, () => src)[0]!.fix;
	expect(said).toContain("line 6 declares with (int): `private static void row(int n) {`");
	expect(said).toContain("change the declaration on line 6");
	expect(said).not.toContain("Match the call");
});
