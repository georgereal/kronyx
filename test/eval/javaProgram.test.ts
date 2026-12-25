import { describe, expect, it } from "vitest";
import { methodsOf, stripComments, testMethods } from "../../eval/javaProgram";

const SOURCE = `
class T {
    private String url = "https://github.com/acme/alpha"; // a comment { with a brace
    /* block { */
    private String[] run(String... args) throws Exception {
        return Cli.run(args);
    }
    @Test
    void readsUrl() throws Exception {
        String s = "https://github.com/x}"; char c = '{';
        assertTrue(run("a")[0].contains(s));
    }
    @Test void empty() {
    }
}
`;

describe("Java source helpers for functional checks", () => {
	it("keeps // inside string literals and removes real comments", () => {
		const out = stripComments(SOURCE);
		expect(out).toContain('"https://github.com/acme/alpha"');
		expect(out).not.toContain("a comment");
		expect(out).not.toContain("block {");
	});

	it("finds every method, with braces in literals not ending a body early or late", () => {
		const methods = methodsOf(stripComments(SOURCE));
		expect(methods.map((m) => `${m.test ? "T" : "-"}${m.name}`)).toEqual(["-run", "TreadsUrl", "Tempty"]);
		const readsUrl = methods.find((m) => m.name === "readsUrl")!;
		expect(readsUrl.body).toContain("assertTrue");
		expect(readsUrl.body).not.toContain("void empty");
	});

	it("testMethods returns only @Test methods", () => {
		expect(testMethods(stripComments(SOURCE)).map((m) => m.name)).toEqual(["readsUrl", "empty"]);
	});
});
