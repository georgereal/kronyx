import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { neverThrownFacts, neverThrownSites, tryBodyCalls } from "../../src/languages/java/neverThrown";

const OUT = "[ERROR] /w/src/main/java/com/threadestimator/ThreadEstimator.java:[33,19] exception java.io.IOException is never thrown in body of corresponding try statement";

describe("never-thrown facts", () => {
	it("parses the javac site", () => {
		expect(neverThrownSites(OUT)).toEqual([{ path: "/w/src/main/java/com/threadestimator/ThreadEstimator.java", line: 33, exception: "java.io.IOException" }]);
	});

	it("finds the try body's callees before the catch line", () => {
		const src = ["class A {", "  void m() {", "    try {", "      String[] r = csvReader.read();", "      System.out.println(r);", "    } catch (IOException e) {", "    }", "  }", "}"].join("\n");
		expect(tryBodyCalls(src, 6)).toContain("read");
		expect(tryBodyCalls(src, 6)).not.toContain("println");
	});

	it("states the callee's declaration and that it has no throws clause", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "nt-"));
		await mkdir(path.join(root, "src/main/java/com/threadestimator"), { recursive: true });
		await writeFile(path.join(root, "src/main/java/com/threadestimator/CSVReader.java"), "class CSVReader {\n    public List<String[]> read() {\n        return null;\n    }\n}\n");
		await writeFile(path.join(root, "src/main/java/com/threadestimator/ThreadEstimator.java"), [
			"class ThreadEstimator {", "  void main() {", "    try {", "      csvReader.read();", "    } catch (IOException e) {", "    }", "  }", "}",
		].join("\n"));
		const out = OUT.replace("/w/", "");
		const facts = await neverThrownFacts(root, out);
		expect(facts.length).toBeGreaterThan(0);
		expect(facts[0]).toContain("declared at src/main/java/com/threadestimator/CSVReader.java:2");
		expect(facts[0]).toContain("with no throws clause");
		expect(facts[0]).toContain("Nothing in that try body throws java.io.IOException");
	});
});

describe("relativeToRoot", () => {
	it("strips the workspace root, or the recorded root from the first src/", async () => {
		const { relativeToRoot } = await import("../../src/languages/java/neverThrown");
		expect(relativeToRoot("/w/proj", "/w/proj/src/main/A.java")).toBe("src/main/A.java");
		expect(relativeToRoot("/w/other", "/private/var/old/src/main/A.java")).toBe("src/main/A.java");
	});
});
