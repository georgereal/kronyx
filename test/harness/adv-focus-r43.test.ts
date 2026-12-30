/** nemotron adv-focus-r43: the harness imported a namesake for a class an edit had lost, undid the model's own change, and
 *  named none of the ways out that stood in the file. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { betterBuild } from "../../src/languages/java/betterBuild";
import { sayFixes, tryFixes } from "../../src/languages/java/tryFixes";
import { parserOf } from "../../src/languages";
import { createFileTools } from "../../src/tools/fileTools";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const dir = (name: string) => { const d = mkdtempSync(path.join(tmpdir(), name)); dirs.push(d); return d; };
const F = "src/main/java/x/Main.java";

/** A loop over one file: each text is an edit of the model, built by javac. */
async function loop(first: string) {
	const root = dir("r43-");
	mkdirSync(path.dirname(path.join(root, F)), { recursive: true });
	const log = new MemoryEventLog(() => 1);
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" });
	const l = new HarnessLoop({
		runId: "r", log, writable: true, workspaceRoot: root, behavior: { ...defaultBehavior(), control },
		tools: { specs: () => [], execute: async () => ({ ok: true, output: "" }) }, model: { complete: async () => ({ text: "", toolCalls: [] }) },
		postEditCheck: async () => {
			const r = spawnSync("javac", ["-d", "out", F], { cwd: root, encoding: "utf8" });
			return { ok: r.status === 0, command: "mvn -q test-compile", output: r.stderr };
		},
	} as never) as unknown as { emit(e: object): Promise<void>; flushPostEditBuild(): Promise<void>; pendingBuildFiles: Set<string>; writtenSourcePaths: Set<string>; successfulMutations: number };
	await l.emit({ type: "user.input", text: "Write Main." });
	await l.emit({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "It reads.", checks: [], protects: [] }] });
	const edit = async (text: string) => {
		writeFileSync(path.join(root, F), text);
		l.pendingBuildFiles.add(F);
		l.writtenSourcePaths.add(F);
		l.successfulMutations = 1;
		await l.flushPostEditBuild();
		const events = (await log.read()) as unknown as Array<{ type: string; hints?: Array<{ fix: string }>; text?: string; ok?: boolean }>;
		return { text: readFileSync(path.join(root, F), "utf8"), said: events.filter((e) => e.type === "compile.hints").at(-1)?.hints?.map((h) => h.fix).join("\n") ?? "", ok: events.filter((e) => e.type === "harness.check").at(-1)?.ok, builds: events.filter((e) => e.type === "harness.check").length };
	};
	return { ...(await edit(first)), edit };
}

const OWN = `    static class Scanner {
        String mark;
        int width;
        Scanner(String mark, int width) { this.mark = mark; this.width = width; }
    }
`;
const main = (own: string, imports = "") => `package x;
${imports}
public class Main {
${own}    public static void main(String[] args) {
        Scanner s = new Scanner("a", 2);
        System.out.println(s.mark + s.width);
    }
}
`;

describe("a class of the project and a library class of the same name", () => {
	it("one that an edit took out is given back in words, and nothing is imported for it", async () => {
		const r = await loop(main(OWN));
		expect(r.ok).toBe(true);
		const lost = await r.edit(main(""));
		expect(lost.text).toBe(main(""));
		expect(lost.said).toContain("The project's own `Scanner` was taken out of Main.java by an earlier edit, and no file declares it now. Put it back below line 3 (`public class Main {`):\n    static class Scanner {\n        String mark;");
		expect(lost.said).not.toContain("add `import");
	}, 60_000);
	it("the wrong import is named when the model made it", async () => {
		const r = await loop(main(OWN));
		const lost = await r.edit(main("", "import java.util.Scanner;"));
		expect(lost.said).toMatch(/Line 2 imports `java\.util\.Scanner`, a library's class of the same name, and the code reads `mark`, `width` of its own `Scanner`\. .*Delete line 2 and put it back below line 3/s);
	}, 60_000);
	it("one that never was there: the import is tried, taken out for good, and the class asked for", async () => {
		const r = await loop(main(""));
		expect(r.text).toBe(main(""));
		expect(r.said).toMatch(/No file of the project declares `Scanner`, and the library's `java\.util\.Scanner` is another class.*[Dd]eclare it in Main\.java, with the fields `mark`, `width`; the code makes one with `new Scanner\("a", 2\)` on line 5/s);
		const again = await r.edit(main("").replace("s.width", "s.width + 1"));
		expect(again.text).not.toContain("import java.util.Scanner");
		expect(again.builds).toBe(r.builds + 1);
	}, 60_000);
	it("a library class the code really uses is still imported", async () => {
		const r = await loop(main("").replace('new Scanner("a", 2)', 'new Scanner("a")').replace("s.mark + s.width", "s.next()"));
		expect(r.ok).toBe(true);
		expect(r.text).toContain("import java.util.Scanner;");
	}, 60_000);
});

const ROWS = (call: string, more = "") => `package x;
import java.util.*;
public class Main {
    public static void main(String[] args) {
        List<Integer> sizes;
        sizes = ${call};
        System.out.println(sizes);
    }
    static List<String> sheetLines(String path) { return List.of(path); }
${more}}
`;

describe("the harness's own fixes", () => {
	it("do not put back the name the model has just moved away from", async () => {
		const r = await loop(ROWS("sheetLines(args[0])"));
		const now = await r.edit(ROWS("sheetSizes(args[0])"));
		expect(now.text).toBe(ROWS("sheetSizes(args[0])"));
		expect(now.said).not.toContain("becomes `sizes = sheetLines(args[0]);`");
	}, 60_000);
	it("still correct a slip in the call", async () => {
		const good = ROWS("sheetLines(args[0])").replace("List<Integer>", "List<String>");
		const r = await loop(good);
		expect((await r.edit(good.replace("sizes = sheetLines(args[0]);", "sizes = sheetLines(args[0];"))).text).toBe(good);
	}, 60_000);
	it("stand only when the build is better for them", () => {
		const e = (line: number, message: string) => ({ path: F, line, column: 1, message, detail: {} });
		const at = { path: F, from: 6, to: 6 };
		const hint = { path: F, line: 6, error: "cannot find symbol" };
		expect(betterBuild([e(6, "cannot find symbol"), e(9, "a")], [e(6, "incompatible types: A cannot be converted to B")], hint, at)).toBe(false);
		expect(betterBuild([e(6, "cannot find symbol")], [e(9, "cannot find symbol")], hint, at)).toBe(false);
		expect(betterBuild([e(6, "cannot find symbol"), e(9, "a")], [e(9, "a")], hint, at)).toBe(true);
		// What was hidden behind it is not its doing.
		expect(betterBuild([e(6, "cannot find symbol")], [e(9, "unreported exception E; must be caught or declared to be thrown")], hint, at)).toBe(true);
		expect(betterBuild([e(6, "';' expected")], [e(9, "a"), e(10, "b")], { ...hint, error: "';' expected" }, at)).toBe(true);
	});
});

describe("ways out that stand in the program", () => {
	const of = async (text: string, line: number) => {
		const root = dir("r43-fix-");
		writeFileSync(path.join(root, "Main.java"), text);
		return sayFixes((await tryFixes(root, ["Main.java"], "")).filter((f) => f.line === line));
	};
	it("a variable used above its declaration: the declaration goes up", async () => {
		const said = await of(`import java.util.*;
public class Main {
    public static void main(String[] args) {
        if (args.length == 0) {
            seen.add("none");
        }
        Set<String> seen = new HashSet<>();
        for (String a : args) seen.add(a);
        System.out.println(seen);
    }
}
`, 5);
		expect(said).toMatch(/declared further down in the same method.*put `Set<String> seen = new HashSet<>\(\);` above line 4 and delete line 7/);
		expect(said).not.toContain("static");
	}, 60_000);
	it("a variable of another block: this block gets its own", async () => {
		const said = await of(`import java.util.*;
public class Main {
    public static void main(String[] args) {
        if (args.length == 0) {
            rows = List.of("x");
            System.out.println(rows);
        }
        for (String a : args) {
            List<String> rows = List.of(a);
            System.out.println(rows);
        }
    }
}
`, 5);
		expect(said).toMatch(/needs one of its own: change line 5 to `List<String> rows = List\.of\("x"\);`/);
	}, 60_000);
	it("a method of the needed type, and not one that only shares its verb", async () => {
		const text = ROWS("sheetLines(args[0])", "    static List<Integer> sheetSizes(String p) { return List.of(p.length()); }\n    static List<Integer> readNumbers(String p) { return List.of(1); }\n");
		const said = await of(text, 6);
		expect(said).toContain("returns the type needed here, `sheetSizes`: change line 6 to `sizes = sheetSizes(args[0]);`");
		expect(said).not.toContain("readNumbers");
	}, 60_000);
	it("a method is not given a type its own return does not have", async () => {
		// Three callers want numbers; the cured message comes back at the return.
		const text = ROWS("sheetLines(args[0])", "    static List<Integer> a(String p) { return sheetLines(p); }\n    static List<Integer> b(String p) { return sheetLines(p); }\n").replace("{ return List.of(path); }", "{\n        List<String> out = new ArrayList<>();\n        return out;\n    }");
		expect((await of(text, 6)) ?? "").not.toContain("static List<Integer> sheetLines");
	}, 60_000);
	it("a variable that already holds the value", async () => {
		const said = await of(`public class Main {
    static void put(long bytes) { System.out.println(bytes); }
    public static void main(String[] args) {
        String sizeText = args[0];
        long sizeBytes = Long.parseLong(sizeText.replace("KB", "")) * 1024;
        int count = args.length;
        put(sizeText);
        System.out.println(sizeBytes + count);
    }
}
`, 7);
		expect(said).toMatch(/`sizeBytes` already holds a `long` here: change line 7 to `put\(sizeBytes\);`/);
		expect(said).not.toContain("parseLong");
	}, 60_000);
	it("but not the one the value is read from: that is the whole of it, not the part", async () => {
		const said = await of(`public class Main {
    public static void main(String[] args) {
        String text = args[0];
        System.out.println("open".concat(text.charAt(0)));
    }
}
`, 4);
		expect(said).toMatch(/String\.valueOf\(text\.charAt\(0\)\)/);
		expect(said).not.toContain("concat(text)");
	}, 60_000);
});

describe("an edit that ends with the line it began at", () => {
	it("is written without the second one", async () => {
		const root = dir("r43-edit-");
		writeFileSync(path.join(root, "Main.java"), "import java.util.Scanner;\n\npublic class Main {\n    int a;\n}\n");
		const tool = createFileTools({ root, syntax: parserOf } as never).find((t) => t.name === "edit_file")!;
		const said = String(await tool.execute({ path: "Main.java", edits: [{ old_text: "import java.util.Scanner;\n\npublic class Main {", new_text: "public class Main {\n    static class Scanner {\n        String mark;\n    }\n\npublic class Main {" }] } as never, { agentId: "t", iteration: 1 } as never));
		expect(readFileSync(path.join(root, "Main.java"), "utf8")).toBe("public class Main {\n    static class Scanner {\n        String mark;\n    }\n\n    int a;\n}\n");
		expect(said).toContain("a second time: the harness left that line out");
	}, 60_000);
});
