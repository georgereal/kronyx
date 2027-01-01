import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { hidesError, hidingBlock } from "../../src/languages/engine/hidden";
import { renderFollowed } from "../../src/languages/engine/follow";
import { readTrace, testTracePlan, tracePlan } from "../../src/languages/java/runTrace";
import { followedCalls } from "../../src/languages/java/testFollow";
import { whyWrong } from "../../src/languages/java/whyLine";

// nemotron excel-focus-r2: seven tests read the program's output, all said "expected: <true> but was: <false>" for twenty
// turns, and nothing said that the output was empty, which methods never ran, or that an error had been caught in silence.
const MENU = `import java.util.*;
public class Menu {
    static class Printer {
        void dish(String name) { System.out.println("* " + name); }
    }
    static List<String> read(String text) {
        List<String> out = new ArrayList<>();
        try {
            String[] parts = text.split(";");
            out.add(parts[5]);
        } catch (Exception e) {
            // nothing to read
        }
        return out;
    }
    public static void main(String[] args) {
        Printer p = new Printer();
        for (String d : read(args[0])) p.dish(d);
    }
}
`;
const TEST = `import java.io.*;
import java.lang.annotation.*;
@Retention(RetentionPolicy.RUNTIME) @interface Test {}
class MenuTest {
    @Test void printsDishes() {
        PrintStream was = System.out;
        ByteArrayOutputStream kept = new ByteArrayOutputStream();
        System.setOut(new PrintStream(kept));
        try { Menu.main(new String[] { "soup;bread" }); } finally { System.setOut(was); }
        String output = kept.toString();
        if (!output.contains("* soup")) throw new AssertionError("expected: <true> but was: <false>");
    }
}
`;
function build(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(tmpdir(), "test-follow-"));
	mkdirSync(path.join(root, "out"));
	for (const [f, t] of Object.entries(files)) writeFileSync(path.join(root, f), t);
	execFileSync("javac", ["-g", "-d", "out", ...Object.keys(files)], { cwd: root });
	return root;
}

describe("a failing Java test followed through the project's code", () => {
	it("says that nothing came out, what never ran and which error was hidden", async () => {
		const root = build({ "Menu.java": MENU, "MenuTest.java": TEST });
		try {
			const plan = (await testTracePlan(path.join(root, "out"), "MenuTest", "printsDishes"))!;
			spawnSync("bash", ["-c", plan.command], { cwd: root, timeout: 30_000 });
			const t = readTrace(plan.file)!;
			const test = { path: "MenuTest.java", name: "printsDishes", line: 11 };
			const { calls, held } = followedCalls(t, test, ["Menu.java", "MenuTest.java"]);
			expect(calls.map((c) => c.name)).toContain("read");
			const said = JSON.stringify(renderFollowed(calls, 11, (p) => (p === "Menu.java" ? MENU : TEST), { path: test.path, line: 11, values: held }, /^[ \t]*(?:\w+\s+)*[\w<>[\]]+\s(\w+)\([^;{}]*\)\s*\{/gm)).replace(/\\"/g, '"');
			expect(said).toContain("(empty: nothing came out)");
			expect(said).toMatch(/never run by this test: in Menu\.java.*`?dish/);
			expect(said).toContain("Menu.java line 11 caught `");
			expect(said).toContain("Index 5 out of bounds");
		} finally { rmSync(root, { recursive: true, force: true }); }
	}, 60_000);

	const why = async (text: string, arg: string, lines: string[]) => {
		const root = build({ "Menu.java": text });
		try {
			const plan = (await tracePlan(`java -cp out Menu '${arg}'`))!;
			spawnSync("bash", ["-c", plan.command], { cwd: root, timeout: 30_000 });
			return whyWrong(readTrace(plan.file)!, { lines, data: "" }, [{ path: "Menu.java", text }]) ?? "";
		} finally { rmSync(root, { recursive: true, force: true }); }
	};
	it("a program that prints too little names the hidden error too, one that prints everything does not", async () => {
		expect(await why(MENU, "soup;bread", ["* soup"])).toMatch(/An error came up and was hidden: Menu\.java line 11 caught/);
		expect(await why(MENU, "a;b;c;d;e;f", ["* a"])).not.toContain("was hidden");
		expect(await why(MENU.replace("// nothing to read", "System.err.println(e.getMessage());"), "soup;bread", ["* soup"])).not.toContain("was hidden");
	}, 60_000);
});

describe("a handler that hides its error", () => {
	it("Java, Node and Python", () => {
		expect(hidingBlock("try {\n  read();\n} catch (IOException e) {\n  // later\n}\n", [3])).toMatchObject({ from: 3, to: 5, empty: true });
		expect(hidingBlock("try {\n  read();\n} catch {\n}\n", [3])).toMatchObject({ from: 3, to: 4, empty: true });
		expect(hidingBlock("try:\n    read()\nexcept OSError:\n    pass\ndone()\n", [3, 4])).toMatchObject({ from: 3, to: 4, empty: true });
	});
	it.each([
		["Java", "try {\n  read();\n} catch (IOException e) {\n  throw new IllegalStateException(e);\n}\n", [3]],
		["Node", "try {\n  read();\n} catch (e) {\n  console.error(e.message);\n}\n", [3]],
		["Python", "try:\n    read()\nexcept OSError as e:\n    print(e)\n", [3, 4]],
	] as const)("one that shows or passes it on is none (%s)", (_l, source, after) => {
		expect(hidingBlock(source, after)).toBeUndefined();
	});
	it("another value for one that cannot be read hides nothing", () => {
		const b = hidingBlock("try {\n  return Integer.parseInt(s);\n} catch (NumberFormatException e) {\n  return 0;\n}\n", [3])!;
		expect(hidesError(b, "java.lang.NumberFormatException: x")).toBe(false);
		expect(hidesError(b, "java.lang.IllegalStateException: x")).toBe(true);
	});
});
