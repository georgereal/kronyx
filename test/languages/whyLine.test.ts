import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { placesIn } from "../../eval/faultScore";
import { readTrace, shellWords, tracePlan } from "../../src/languages/java/runTrace";
import { whyWrong, type Wanted } from "../../src/languages/java/whyLine";

/** Compiles and records a program, and asks why its output is not what was wanted. */
async function why(text: string, args: string, want: Wanted): Promise<string | undefined> {
	const root = mkdtempSync(path.join(tmpdir(), "why-line-"));
	try {
		mkdirSync(path.join(root, "out"));
		writeFileSync(path.join(root, "Main.java"), text);
		execFileSync("javac", ["-g", "-d", "out", "Main.java"], { cwd: root });
		const plan = (await tracePlan(`java -cp out Main ${args}`))!;
		spawnSync("bash", ["-c", plan.command], { cwd: root, timeout: 30_000 });
		return whyWrong(readTrace(plan.file)!, want, [{ path: "Main.java", text }]);
	} finally { rmSync(root, { recursive: true, force: true }); }
}

const SUM = `import java.util.*;
public class Main {
    public static void main(String[] args) {
        List<Integer> kept = new ArrayList<>();
        for (String a : args) {
            int n = Integer.parseInt(a);
            if (n > 10) continue;
            kept.add(n);
        }
        int total = 0;
        for (int k : kept) total += k * 2;
        System.out.println("rows " + kept.size());
        System.out.println("total " + total);
    }
}
`;

describe("a wrong output is followed back through the run", () => {
	it("to the empty method the run went through, when nothing prints the line yet", async () => {
		const text = `public class Main {
    public static void main(String[] args) {
        if (args.length == 0) one("a");
        else System.out.println(args[0]);
    }
    static void one(String p) {
        // later
    }
}
`;
		expect(await why(text, "", { lines: ["Harbour open"], data: "" })).toMatch(/Main\.java line 3 calls `one\(…\)`, and that method \(Main\.java lines 6-8\) holds no code/);
		expect((await why(text, "x", { lines: ["Harbour open"], data: "" })) ?? "").not.toContain("holds no code");
		// Overriding a method with nothing in it can be the point.
		const quiet = `public class Main {
    interface Log { void say(String s); }
    public static void main(String[] args) {
        Log log = new Log() {
            @Override public void say(String s) {
            }
        };
        log.say(args[0]);
        System.out.println("open");
    }
}
`;
		expect((await why(quiet, "x", { lines: ["Harbour open"], data: "" })) ?? "").not.toContain("holds no code");
	}, 60_000);
	it("to the line that computed the value", async () => {
		const said = await why(SUM, "1 2 3", { lines: ["rows 3", "total 6"], exact: true });
		expect(said).toMatch(/line 11\b/);
	}, 60_000);
	it("to the test that kept an item out", async () => {
		const said = await why(SUM.replace("k * 2", "k"), "1 2 30", { lines: ["rows 3", "total 33"], exact: true });
		expect(said).toMatch(/line 7\b/);
	}, 60_000);
	it("to the list that still holds the row when nothing prints that list (adv-focus-r42)", async () => {
		const text = `import java.util.*;
public class Main {
    static List<String> bad = new ArrayList<>();
    static void read(String a) {
        String[] parts = a.split(",");
        if (!parts[1].matches("\\\\d+")) bad.add("bad size " + parts[1] + " of " + parts[0]);
    }
    public static void main(String[] args) {
        List<String> bad = new ArrayList<>();
        for (String a : args) read(a);
        for (String b : bad) System.out.println(b);
        System.out.println("done");
    }
}
`;
		const said = await why(text, "ann,12 eta,none", { lines: ["bad size none of eta", "done"], exact: true });
		expect(said).toMatch(/line 6\b/);
		expect(said).toMatch(/`bad`/);
		expect(said).not.toMatch(/nothing held it any more/);
	}, 60_000);
	it("to a main that never reads its arguments", async () => {
		const deaf = SUM.replace("for (String a : args)", 'for (String a : new String[] { "4" })');
		expect(await why(deaf, "1 2", { lines: ["rows 2", "total 6"], exact: true })).toMatch(/`main` \(Main\.java line 3\) never reads `args`/);
		expect(await why(deaf, "", { lines: ["rows 1", "total 4"], exact: true })).not.toMatch(/never reads/);
	}, 60_000);
	it("to the print, when the right rows came out in another form", async () => {
		const text = `import java.util.*;
public class Main {
    record Row(String name, String town, int size) {
        void print() { System.out.printf("[%s](%s) %d bytes%n", name, town, size); }
    }
    public static void main(String[] args) {
        List<Row> rows = new ArrayList<>();
        for (String line : List.of("name,town,size", "ann,Oslo,12", "bob,Rome,7")) {
            String[] c = line.split(",");
            if (c[2].equals("size")) continue;
            rows.add(new Row(c[0], c[1], Integer.parseInt(c[2])));
        }
        for (Row r : rows) {
            r.print();
        }
    }
}
`;
		const said = await why(text, "--csv", { lines: ["name,town,size", "ann,Oslo,12", "bob,Rome,7"], exact: true });
		expect(said).toMatch(/never reads `args`|line 4: `void print/);
		const reads = await why(text.replace("List<Row> rows", "boolean csv = args.length > 0;\n        List<Row> rows"), "--csv", { lines: ["name,town,size", "ann,Oslo,12", "bob,Rome,7"], exact: true });
		expect(reads).toContain('"[ann](Oslo) 12 bytes" was printed where "ann,Oslo,12" belongs');
		expect(reads).toContain('No line of the program prints "name,town,size" either');
		expect(reads).toMatch(/Main\.java line 4: `void print/);
		expect(reads).not.toContain("leaves this one out");
		// A row with a wrong value is no other form.
		const wrong = await why(text.replace("List<Row> rows", "boolean csv = args.length > 0;\n        List<Row> rows"), "--csv", { lines: ["[ann](Oslo) 13 bytes", "[bob](Rome) 8 bytes"], exact: true });
		expect(wrong).not.toContain("the form of the rows");
	}, 60_000);
	it("past a line that printed right, when only a part of it was asked for", async () => {
		const said = await why(SUM, "1 2 3", { lines: ["total 6"], fine: ["rows 3"] });
		expect(said).toMatch(/line 11\b/);
		expect(said).not.toContain('"rows 3", which');
	}, 60_000);
	it("to the filter of a chain that turned a row away, with what it went by", async () => {
		const text = `import java.util.*;
public class Main {
    record Row(String line, int size) { }
    public static void main(String[] args) {
        List<Row> rows = new ArrayList<>();
        for (String a : args) rows.add(new Row(a, a.length()));
        int least = 4;
        rows.stream()
                .filter(r -> r.size() > least)
                .forEach(r -> System.out.println("row " + r.line()));
    }
}
`;
		const said = await why(text, "alpha beta gamma", { lines: ["row alpha", "row beta", "row gamma"], exact: true });
		expect(said).toMatch(/line 9\b[\s\S]*This filter turned it away/);
		// A field called line is not the word line of a missing text.
		const told = await why(text.replace("int least = 4;", "int least = 4; String told = \"line 7 is odd\"; told.strip();"), "alpha", { lines: ["row alpha", "line 7 is odd"], exact: true });
		expect(told).not.toContain("filter turned it away");
	}, 60_000);
	it("to the line that put a row in the wrong place, when each row has its place's number", async () => {
		const text = `import java.util.*;
public class Main {
    public static void main(String[] args) {
        List<String> order = new ArrayList<>();
        for (String a : args) {
            order.add(0, a);
        }
        int n = 1;
        for (String a : order) {
            System.out.println(n++ + ". " + a);
        }
    }
}
`;
		const said = await why(text, "ann bob cid", { lines: ["1. ann", "2. bob", "3. cid"], exact: true });
		expect(said).toMatch(/order of the rows[\s\S]*line 6\b/);
	}, 60_000);
	it("to the line that read a text with its blanks", async () => {
		const text = `public class Main {
    public static void main(String[] args) {
        int eq = args[0].indexOf('=');
        String key = args[0].substring(0, eq);
        String value = args[0].substring(eq + 1).strip();
        System.out.println(key + "=" + value);
    }
}
`;
		const said = await why(text, "'host = db'", { lines: ["host=db"], exact: true });
		expect(said).toMatch(/line 4\b[\s\S]*`key` got "host "/);
	}, 60_000);
	// The program of nemotron adv-focus-r40 T43-T77, without its reader: rows right, form wrong, one skipped row said on stderr.
	const REPORT = `import java.util.*;
public class Main {
    record Row(String url, String name, long bytes) { }
    public static void main(String[] args) {
        List<Row> rows = new ArrayList<>();
        for (String line : List.of("https://github.com/acme/alpha,alpha,524288", "https://github.com/acme/beta,beta,not-a-size", "https://github.com/acme/delta,delta,1024")) {
            String[] c = line.split(",");
            try {
                rows.add(new Row(c[0], c[1], Long.parseLong(c[2])));
            } catch (NumberFormatException e) {
                System.err.println("File a.csv, line 3: bad value '" + c[2] + "'");
            }
        }
        boolean csv = args.length > 0 && args[0].equals("--format=csv");
        for (Row r : rows) {
            System.out.printf("[%s](%s),%s,%.2f KB%n", r.name(), r.url(), r.name(), r.bytes() / 1024.0);
        }
    }
}
`;
	it("to the print, for the rows of adv-focus-r40 in the form of the default output", async () => {
		const said = (await why(REPORT, "--format=csv", { lines: ["githuburl,reponame,filesize", "https://github.com/acme/alpha,alpha,524288", "https://github.com/acme/delta,delta,1024"], exact: true }))!;
		expect(said).toMatch(/the same row, written another way, and so for 2 rows/);
		expect(said).toMatch(/line 16\b/);
		expect(said).toContain('No line of the program prints "githuburl,reponame,filesize"');
		expect(said).not.toMatch(/line 11\b/);
	}, 60_000);
	it("to nothing, when no line of the program prints what is missing; a right message on stderr is not blamed", async () => {
		const said = (await why(REPORT, "", { lines: ["Processed 2 repos, total size 513.00 KB"] }))!;
		expect(said).toMatch(/no line of the program prints "Processed 2 repos.*The word "Processed" is in no text of its code.*still to be written/s);
		expect(said).not.toContain("bad value");
	}, 60_000);
	it("to the last message of a run that gave up, not the first", async () => {
		const text = `public class Main {
    public static void main(String[] args) {
        System.err.println("File a.csv, line 3: bad value 'x'");
        int left = args.length - 1;
        if (left == 0) {
            System.err.println("No rows to print");
            System.exit(2);
        }
        System.out.println("total " + left);
    }
}
`;
		const said = (await why(text, "a", { lines: ["total 1"], exit: "zero" }))!;
		expect(said).toMatch(/line [4567]\b/);
		expect(said).not.toMatch(/line 3\b/);
	}, 60_000);
	it("and says nothing about a run that printed what was wanted", async () => {
		expect(await why(SUM, "1", { lines: ["rows 1", "total 2"], exact: true })).toBeUndefined();
	}, 60_000);
});

describe("reading commands and answers", () => {
	it("splits a command as a shell does, and gives up on what only a shell can do", () => {
		expect(shellWords(`java -cp "a b" Main 'x y' z`)).toEqual(["java", "-cp", "a b", "Main", "x y", "z"]);
		expect(shellWords("java Main $(ls)")).toBeUndefined();
	});
	it("reads the places a message names", () => {
		expect(placesIn("Next: Main.java line 7 keeps it out.", "Main.java")).toContainEqual({ file: "Main.java", from: 7, to: 7 });
	});
});
