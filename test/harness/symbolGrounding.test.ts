import { describe, expect, it } from "vitest";
import { emptyLedger } from "../../src/harness/core/taskLedger";
import { SteeringRegistry, type SteerContext } from "../../src/harness/defaults/steering";
import { symbolGroundingRules } from "../../src/harness/defaults/symbolGrounding";

const registry = () => {
	const reg = new SteeringRegistry();
	for (const { point, rule } of symbolGroundingRules()) reg.add(point, rule);
	return reg;
};

const before = (name: string, input: unknown, turn = 1): SteerContext["beforeTool"] => ({
	call: { callId: "c", name, input },
	ledger: emptyLedger(),
	outcomes: {},
	turn,
});

const after = (name: string, input: unknown, ok: boolean, output = "", turn = 1): SteerContext["afterTool"] => ({
	call: { callId: "c", name, input },
	ok,
	output,
	ledger: emptyLedger(),
	turn,
});

const write = (content: string, path = "src/main/java/App.java") => before("write_file", { path, content });
const shell = (command: string) => ({ command });

describe("symbolGrounding", () => {
	it("notes a write referencing a never-confirmed external symbol", async () => {
		const reg = registry();
		const result = await reg.run("beforeTool", write("class App { void go() { Workbook wb = new XSSFWorkbook(); } }"));
		const note = result.notes.find((n) => n.rule === "implementation.symbol-grounding");
		expect(note?.text).toContain("XSSFWorkbook");
		expect(note?.text).toContain("get_symbol_context");
	});

	it("does not note builtin or locally declared symbols", async () => {
		const reg = registry();
		const content = "import java.util.*;\nclass LocalHelper {}\nclass App { StringBuilder sb = new StringBuilder(); LocalHelper h = new LocalHelper(); System.out.println(sb); }";
		const result = await reg.run("beforeTool", write(content));
		expect(result.notes.find((n) => n.rule === "implementation.symbol-grounding")).toBeUndefined();
	});

	it("does not note a symbol confirmed by search_symbols", async () => {
		const reg = registry();
		await reg.run("afterTool", after("search_symbols", { query: "XSSFWorkbook" }, true, "XSSFWorkbook  class  org.apache.poi.xssf.usermodel.XSSFWorkbook  src/x.java:1"));
		const result = await reg.run("beforeTool", write("class App { Object o = new XSSFWorkbook(); }"));
		expect(result.notes.find((n) => n.rule === "implementation.symbol-grounding")).toBeUndefined();
	});

	it("does not note symbols harvested from get_completions output", async () => {
		const reg = registry();
		await reg.run("afterTool", after("get_completions", { path: "a.java", line: 1, character: 1 }, true, "XSSFReader  method  [method]\nXSSFWorkbook  class  [class]"));
		const result = await reg.run("beforeTool", write("class App { void go() { XSSFReader r = new XSSFReader(null); } }"));
		expect(result.notes.find((n) => n.rule === "implementation.symbol-grounding")).toBeUndefined();
	});

	it("emits a one-shot grounding note with file:line on symbol-error verification failures", async () => {
		const reg = registry();
		const fail = "mvn test";
		const out = "[ERROR] /src/main/java/App.java:[42,13] cannot find symbol\n[ERROR] symbol:   class FakeApi\n[ERROR] location: class App";
		const r1 = await reg.run("afterTool", after("run_command", shell(fail), false, out));
		const note = r1.notes.find((n) => n.rule === "implementation.symbol-grounding.state");
		expect(note?.text).toContain("App.java:42");
		expect(note?.text).toContain("get_symbol_context");
		// Second identical failure: no repeat note, but owed stays armed.
		const r2 = await reg.run("afterTool", after("run_command", shell(fail), false, out));
		expect(r2.notes.find((n) => n.rule === "implementation.symbol-grounding.state")).toBeUndefined();
	});

	it("does not emit the grounding note for non-symbol failures", async () => {
		const reg = registry();
		const out = "Tests run: 3, Failures: 1\nexpected:<5> but was:<4>";
		const r = await reg.run("afterTool", after("run_command", shell("npm test"), false, out));
		expect(r.notes.find((n) => n.rule === "implementation.symbol-grounding.state")).toBeUndefined();
	});

	it("a green compile disarms notes until the next failure", async () => {
		const reg = registry();
		// First write notes FakeWidget.
		const r1 = await reg.run("beforeTool", write("class App { Object o = new FakeWidget(); }"));
		expect(r1.notes.find((n) => n.rule === "implementation.symbol-grounding")).toBeDefined();
		// Green compile.
		await reg.run("afterTool", after("run_command", shell("mvn test"), true, "BUILD SUCCESS"));
		// Post-green write with a new unverified symbol: disarmed.
		const r2 = await reg.run("beforeTool", write("class App { Object p = new OtherWidget(); }", "src/main/java/Other.java"));
		expect(r2.notes.find((n) => n.rule === "implementation.symbol-grounding")).toBeUndefined();
		// Failed verify re-arms.
		await reg.run("afterTool", after("run_command", shell("mvn test"), false, "[ERROR] cannot find symbol\n[ERROR] symbol: class OtherWidget"));
		const r3 = await reg.run("beforeTool", write("class App { Object q = new ThirdWidget(); }", "src/main/java/Third.java"));
		expect(r3.notes.find((n) => n.rule === "implementation.symbol-grounding")?.text).toContain("ThirdWidget");
	});

	it("a successful intel probe clears the owed symbol-error state", async () => {
		const reg = registry();
		await reg.run("afterTool", after("run_command", shell("mvn test"), false, "[ERROR] App.java:[9,5] cannot find symbol\n[ERROR] symbol: class FakeApi"));
		// Owed armed: the next unverified write carries the stronger suffix.
		const owed = await reg.run("beforeTool", write("class App { Object o = new FakeApi(); }"));
		expect(owed.notes.find((n) => n.rule === "implementation.symbol-grounding")?.text).toContain("already failing");
		// A successful intel probe clears owed — the same write now notes without it.
		const reg2 = registry();
		await reg2.run("afterTool", after("run_command", shell("mvn test"), false, "[ERROR] App.java:[9,5] cannot find symbol\n[ERROR] symbol: class FakeApi"));
		await reg2.run("afterTool", after("get_symbol_context", { path: "App.java", line: 9, character: 5 }, true, "Definitions:\nFakeApi  method  src/FakeApi.java:10"));
		const r = await reg2.run("beforeTool", write("class App { Object p = new OtherApi(); }"));
		const note = r.notes.find((n) => n.rule === "implementation.symbol-grounding");
		expect(note?.text).toContain("OtherApi");
		expect(note?.text).not.toContain("already failing");
	});

	it("notes each unverified symbol at most once per run", async () => {
		const reg = registry();
		await reg.run("beforeTool", write("class App { Object a = new FakeWidget(); Object b = new OtherWidget(); }"));
		const r2 = await reg.run("beforeTool", write("class App { Object c = new FakeWidget(); Object d = new OtherWidget(); }", "src/main/java/Again.java"));
		expect(r2.notes.find((n) => n.rule === "implementation.symbol-grounding")).toBeUndefined();
	});
});

describe("symbolGrounding error location", () => {
	it("takes the first error location from compiler output, not the harness annotation", async () => {
		const reg = registry();
		const out = "[harness: removed 1 IDE-compiled class file(s) with baked-in compile errors (target/test-classes/com/x/CSVReaderTest.class)]\ntool error: exit 1\n[ERROR] /ws/src/test/java/com/x/CSVReaderTest.java:[30,17] cannot find symbol\n[ERROR] symbol:   method writeBytes(byte[])\n[ERROR] location: class java.io.File";
		const r = await reg.run("afterTool", after("run_command", shell("mvn test"), false, out));
		const text = r.notes.find((n) => n.rule === "implementation.symbol-grounding.state")?.text ?? "";
		expect(text).toContain("CSVReaderTest.java:30");
		expect(text).not.toContain("target/test-classes");
	});
});
