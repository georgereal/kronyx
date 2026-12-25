import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileTools } from "../../src/tools/fileTools";
import { identicalEditMessage } from "../../src/tools/matching";
import { optionsReadAsInput } from "../../src/harness/tools/completionChecks";
import { renderMismatch, traceValue } from "../../src/harness/tools/valueMismatch";
import { optionMisreadMove, runtimeErrorHint, testedElsewhere } from "../../src/context/adapters/harnessProjection";

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "r30-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const tool = (name: string) => createFileTools({ root }).find((t) => t.name === name)!;
const exec = async (name: string, input: Record<string, unknown>) => {
	try { return String(await tool(name).execute(input as never, { agentId: "t", iteration: 1 } as never)); } catch (err) { return (err as Error).message; }
};

const PRINT = [
	"class T {",
	"    void p(Row row) {",
	"        for (Row r : rows) {",
	'            System.out.printf("[%s](%s),%s,%.2f %s\\n", row.reponame, row.githuburl, row.reponame, size, "KB");',
	"        }",
	"    }",
	"}",
].join("\n");

describe("r30: an edit cut at a quote is not a no-op (T4–T7)", () => {
	it("says the text was cut and gives the line numbered for replace_lines", async () => {
		writeFileSync(path.join(root, "T.java"), PRINT);
		const cut = "System.out.printf([%s](%s),%s,%.2f %s\\n";
		const out = await exec("edit_file", { path: "T.java", edits: [{ old_text: cut, new_text: cut }] });
		expect(out).toContain("arrived identical, and both lack the `\"` characters of line 4");
		expect(out).toContain("this is not a no-op on your side");
		expect(out).toMatch(/4\| +System\.out\.printf/);
		// The shown line is accepted by replace_lines.
		const replaced = await exec("replace_lines", { path: "T.java", start_line: 4, end_line: 4, new_text: '            System.out.printf("[%s](%s),%s,%s\\n", row.reponame, row.githuburl, row.reponame, formatSize(size));' });
		expect(replaced).toContain("Replaced lines 4-4");
		expect(readFileSync(path.join(root, "T.java"), "utf8")).toContain("formatSize(size)");
	});

	it("a real no-op keeps its message", () => {
		expect(identicalEditMessage("Edit 1", "int a = 1;\n", "int a = 1;").message).toContain("are identical, so this edit changes nothing");
	});
});

describe("r30: an option read as a file is the next move (T4 on)", () => {
	it("'unknown file extension' counts as a path the program could not use", () => {
		expect(optionsReadAsInput("java x.Main repos.csv --sort=size --top=3", "Error: unknown file extension: --top=3")).toHaveLength(1);
		expect(runtimeErrorHint("Error: unknown file extension: --top=3")).toContain("read the option `--top=3` as an input file");
	});

	it("leads Next with the printed line and the case that takes the option only whole", () => {
		const state = {
			messages: [
				{ kind: "tool", seq: 5, callId: "w", name: "write_file", ok: true, output: "Wrote T.java" },
			],
			requirements: { example: { seq: 9, command: "mvn -q compile && java -cp target/classes x.Main repos.csv --sort=size --top=3", ok: false, output: "Error: unknown file extension: --top=3" } },
			ledger: { tasks: {}, order: [] },
		} as never;
		const inputs = new Map<string, unknown>([["w", { path: "src/main/java/x/Main.java", content: ['switch (arg) {', '    case "--top":', '        top = Integer.parseInt(args[++i]);', '}'].join("\n") }]]);
		const move = optionMisreadMove(state, inputs, 5)!;
		expect(move).toContain("printed `Error: unknown file extension: --top=3`: the program read the option `--top=3` as an input file");
		expect(move).toContain('Main.java line 2 (`case "--top":`) takes `--top` only as a whole argument');
	});
});

describe("r30: the value trace follows a field into the failing input's branch (T14–T27)", () => {
	const file = [
		"class T {",
		"    static void main() {",
		"        for (Row row : rows) {",
		'            System.out.printf("[%s](%s),%s,%s\\n", row.reponame, row.githuburl, row.reponame, formatSize(row.filesizeBytes));',
		"        }",
		"    }",
		"    static List<Row> readCsv(String p) {",
		"        row.filesizeBytes = parseSize(parts[2]);",
		"    }",
		"    static List<Row> readXlsx(String p) {",
		"        ExcelReader excelReader = new ExcelReader(p);",
		"        String rest = rowLine.substring(end + 2);",
		"        String filesizePart = rest.substring(commaIdx + 1);",
		"        row.filesizeBytes = formatSizeToBytes(filesizePart);",
		"    }",
		"    static String formatSize(long b) {",
		"        return \"\";",
		"    }",
		"    static long formatSizeToBytes(String s) {",
		"        return 0;",
		"    }",
		"}",
	];
	it("reaches the line that sets the .xlsx value", () => {
		const t = traceValue(file, 4, "[alpha](https://github.com/acme/alpha),alpha,512 B", "512 B", /ExcelReader|\.xlsx/i)!;
		expect(t.steps.map((s) => s.line)).toEqual([14, 13]);
		expect(t.source?.method).toBe("formatSizeToBytes");
	});

	it("keeps 'prints right from .csv' in front of the trace", () => {
		const text = renderMismatch(
			{ want: "[alpha](u),alpha,512.00 KB", got: "[alpha](u),alpha,512 B", diffs: [{ want: "512.00 KB", got: "512 B" }], rightIn: { command: "mvn -q compile && java -cp \"target/classes:x\" com.x.Main repos.csv", ext: "csv" }, wrongExt: "xlsx" } as never,
			[], [{ file: "T.java", line: 4, text: "System.out.printf(…)", own: true }], true, " `512 B` comes from line 14.",
		);
		expect(text).toContain("`java com.x.Main repos.csv` prints this row right from .csv input; the failure is with .xlsx input");
		expect(text).toContain("comes from line 14");
	});
});

describe("r30: a run that does not show the failure is named", () => {
	it("repos.csv run while the failing check reads tech_debt.xlsx (T14–T26)", () => {
		const state = {
			messages: [
				{ kind: "tool", seq: 5, callId: "w", name: "edit_file", ok: true, output: "ok" },
				{ kind: "tool", seq: 9, callId: "r", name: "run_command", ok: true, output: "exit 0\n[alpha](u),alpha,512.00 KB" },
			],
			requirements: { checks: { "t1#1": { seq: 7, ok: false, detail: "output lacks …", command: "java -cp target/classes com.x.Main src/main/resources/tech_debt.xlsx" } } },
		} as never;
		const inputs = new Map<string, unknown>([["w", { path: "T.java", edits: [] }], ["r", { command: "java -cp target/classes com.x.Main repos.csv" }]]);
		expect(testedElsewhere(state, inputs)).toContain("Your run of `repos.csv` does not show the failure: the failing check runs `java com.x.Main src/main/resources/tech_debt.xlsx`");
	});
});
