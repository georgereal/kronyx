/** Context redesign: current state over history. Notes are shown once then become markers; facts
 *  collect in one deduplicated block; build memory carries the last verification and the distinct
 *  failures already hit; only the newest failed verification keeps its output; l1 pins written files only. */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce, type Message } from "../../src/harness/core/projections";
import { buildHarnessContextProjection, NOTE_KEEP_TURNS } from "../../src/context/adapters/harnessProjection";
import { inputBudgetForWindow } from "../../src/context/budget/allocate";

let seq = 0;
const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
const turn = (callId: string, name: string, input: unknown, output: string, ok = true): SessionEvent[] => [
	ev({ type: "model.response", text: `Let me run ${name}. ${"I will check carefully what happens next and then decide on the next step to take here. ".repeat(4)}`, toolCalls: [{ callId, name, input }] }),
	ev({ type: "tool.requested", callId, name, input }),
	ev({ type: "tool.finished", callId, name, ok, output }),
];
const note = (rule: string, text: string): SessionEvent => ev({ type: "steer.note", rule, text });
function project(events: SessionEvent[], wf?: { maxFiles: number; maxChars: number; maxFileChars: number; scope?: "written" | "all" }, history?: "task" | "recent") {
	const state = events.reduce(reduce, initialState());
	return buildHarnessContextProjection(state, [], "", "r", inputBudgetForWindow(256_000), wf, undefined, history).messages;
}
const systems = (ms: Message[]) => ms.filter((m): m is Extract<Message, { kind: "system" }> => m.kind === "system");

const mvnFail = (err: string) => `exit 1\n${"[INFO] Downloading and compiling module sources\n".repeat(12)}[ERROR] /tmp/ws/src/main/java/x/R.java:[44,66] ${err}\n[INFO] BUILD FAILURE`;

describe("context redesign", () => {
	it("a harness note is shown in full for its turns, then becomes a one-line marker naming its rule", () => {
		seq = 0;
		const long = `Verification failed. Do not redesign the whole implementation.\n${"detail ".repeat(200)}`;
		const base = [ev({ type: "user.input", text: "go" }), ...turn("c1", "run_command", { command: "mvn test" }, mvnFail("x")), note("implementation.verify-failure-repair", long)];
		const fresh = systems(project(base)).find((m) => m.rule === "implementation.verify-failure-repair")!;
		expect(fresh.text).toBe(long);
		const later = [...base];
		for (let i = 0; i < NOTE_KEEP_TURNS; i++) later.push(...turn(`r${i}`, "read_file", { path: `f${i}` }, "ok"));
		const old = systems(project(later)).find((m) => m.rule === "implementation.verify-failure-repair")!;
		expect(old.text).toMatch(/^\[earlier harness note \(implementation\.verify-failure-repair\), seq \d+: Verification failed\./);
		expect(old.text.length).toBeLessThan(220);
	});

	it("fact notes leave history and collect in one deduplicated Facts block at the end", () => {
		seq = 0;
		const sig = "org.apache.poi.xssf.eventusermodel.XSSFReader\n  public XSSFReader(org.apache.poi.openxml4j.opc.OPCPackage);";
		const ms = project([ev({ type: "user.input", text: "go" }), note("classpath.facts", `Real public API:\n${sig}`), ...turn("c1", "read_file", { path: "a" }, "ok"), note("classpath.facts", `Real public API:\n${sig}`)]);
		const sys = systems(ms);
		expect(sys.filter((m) => m.rule === "classpath.facts")).toHaveLength(0);
		const facts = sys.filter((m) => m.text.startsWith("Facts about this project"));
		expect(facts).toHaveLength(1);
		expect(facts[0]!.text.split("public XSSFReader(org.apache.poi.openxml4j.opc.OPCPackage);").length - 1).toBe(1);
	});

	it("current state carries the latest result; build memory the distinct failures already hit", () => {
		seq = 0;
		const ms = project([
			ev({ type: "user.input", text: "go" }),
			...turn("v1", "run_command", { command: "cd /tmp/ws && mvn compile" }, mvnFail("incompatible types: try-with-resources not applicable to variable type"), false),
			...turn("e1", "edit_file", { path: "src/main/java/x/R.java", edits: [] }, "Edited"),
			...turn("v2", "run_command", { command: "mvn compile" }, mvnFail("cannot find symbol"), false),
		]);
		// A failed build gets its next move after Current state, board or not.
		expect(systems(ms).at(-1)!.text).toMatch(/^Next: `mvn compile` failed/);
		const current = systems(ms).find((m) => m.text.startsWith("Current state"))!;
		expect(current.text).toContain("`mvn compile` (seq");
		expect(current.text).toContain("FAILED — after your latest change");
		expect(current.text).toContain("src/main/java/x/R.java:[44,66] cannot find symbol");
		const memory = systems(ms).find((m) => m.text.startsWith("Build memory"))!;
		expect(memory.text).toContain("do not repeat these mistakes");
		expect(memory.text).toContain("try-with-resources not applicable");
		expect(memory.text).not.toContain("/tmp/ws");
		// A small older failure stays whole inside the keep-whole budget; the memory and current state name it too.
		const v1 = ms.find((m) => m.kind === "tool" && m.callId === "v1") as Extract<Message, { kind: "tool" }>;
		expect(v1.output).not.toMatch(/^\[tool result (compressed|elided)/);
	});

	it("older narration keeps only its opening", () => {
		seq = 0;
		const events = [ev({ type: "user.input", text: "go" })];
		for (let i = 0; i < 20; i++) events.push(...turn(`r${i}`, "read_file", { path: `f${i}` }, "ok"));
		const narr = project(events, undefined, "recent").filter((m) => m.kind === "assistant").map((m) => (m as { text: string }).text);
		expect(narr[0]!.length).toBeLessThanOrEqual(161);
		expect(narr.at(-1)!.length).toBeGreaterThan(161);
	});

	it("a written-only pin keeps the file being changed and leaves read-only files out", () => {
		seq = 0;
		const spec = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
		const ms = project(
			[
				ev({ type: "user.input", text: "go" }),
				...turn("r1", "read_file", { path: "src/test/T.java" }, `src/test/T.java (lines 1-30 of 30).\n${spec.split("\n").map((l, i) => `${i + 1}| ${l}`).join("\n")}`),
				...turn("w1", "write_file", { path: "src/main/R.java", content: "class R {}\n" }, "Created src/main/R.java (1 lines)."),
				// The edit result shows no whole copy, so the write's arguments are no longer the file's text.
				...turn("e1", "edit_file", { path: "src/main/R.java", edits: [{ old_text: "class R {}", new_text: "class R { int a; }" }] }, "Edited src/main/R.java: applied 1 of 1 edits."),
			],
			{ maxFiles: 3, maxChars: 30_000, maxFileChars: 20_000, scope: "written" },
		);
		const pin = systems(ms).find((m) => m.text.startsWith("Working files"))!;
		expect(pin.text).toContain("### src/main/R.java");
		expect(pin.text).toContain("class R { int a; }");
		expect(pin.text).not.toContain("src/test/T.java");
	});
});

describe("the working-file pin survives region-only edit echoes", () => {
	it("applies exact edits to the pinned copy, and unpins whenever that is not provably exact", async () => {
		const { applyEditsExactly } = await import("../../src/context/adapters/harnessProjection");
		const lines = ["class R {", "  int a = 1;", "  int b = 2;", "}"];
		expect(applyEditsExactly(lines, { edits: [{ old_text: "int a = 1;", new_text: "int a = 10;" }] }, "Edited")).toEqual(["class R {", "  int a = 10;", "  int b = 2;", "}"]);
		expect(applyEditsExactly(lines, { edits: [{ old_text: "int", new_text: "long" }] }, "Edited")).toBeUndefined(); // ambiguous → nothing applied
		expect(applyEditsExactly(["  int a=1;"], { edits: [{ old_text: "int a=1;", new_text: "int a=2;" }] }, "Edited")).toEqual(["  int a=2;"]);
		expect(applyEditsExactly(lines, { edits: [{ old_text: "missing", new_text: "x" }] }, "Edited")).toBeUndefined();
		// A partly-applied batch mirrors the tool: the unmatched edit is skipped, the matched one applied.
		expect(applyEditsExactly(lines, { edits: [{ old_text: "missing", new_text: "x" }, { old_text: "int a = 1;", new_text: "int a = 10;" }] }, "applied 1 of 2 edits. Edit 1 NOT applied")?.[1]).toBe("  int a = 10;");
		expect(applyEditsExactly(lines, { edits: [{ old_text: "int a = 1;", new_text: "int a = 10;" }] }, "Current content of R.java (lines 1-4 of 9):")).toBeUndefined(); // count disagrees
		expect(applyEditsExactly(lines, { old_str: "int b = 2;", new_str: "int b = 3;" }, "Current content of R.java (lines 1-4 of 4):")?.[2]).toBe("  int b = 3;");
	});

	it("a 450-line file stays pinned and current after an edit whose echo shows only the region", () => {
		seq = 0;
		const body = Array.from({ length: 450 }, (_, i) => `  int f${i} = ${i};`);
		const content = ["class R {", ...body, "}"].join("\n");
		const ms = project(
			[
				ev({ type: "user.input", text: "go" }),
				...turn("w1", "write_file", { path: "src/main/R.java", content }, "Created src/main/R.java (452 lines)."),
				...turn("e1", "edit_file", { path: "src/main/R.java", edits: [{ old_text: "  int f200 = 200;", new_text: "  int f200 = 9999;" }] }, "Edited src/main/R.java: applied 1 of 1 edits.\n\nCurrent content of src/main/R.java (lines 186-216 of 452):\n..."),
			],
			{ maxFiles: 3, maxChars: 30_000, maxFileChars: 20_000, scope: "written" },
		);
		const pin = systems(ms).find((m) => m.text.startsWith("Working files"));
		expect(pin?.text).toContain("int f200 = 9999;");
		expect(pin?.text).not.toContain("int f200 = 200;");
	});
});
