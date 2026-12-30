import { describe, expect, it } from "vitest";
import { buildContext } from "../../src/harness/defaults/context";
import { initialState, type HarnessState, type Message } from "../../src/harness/core/projections";
import { collectWorkingFiles, rangeWorkingCopy } from "../../src/context/adapters/harnessProjection";

const BUDGET = { maxFiles: 3, maxChars: 40_000, maxFileChars: 25_000 };
const tools = [{ name: "read_file", description: "", inputSchema: {} }];

const user = (text: string, seq: number): Message => ({ kind: "user", text, seq });
const ask = (callId: string, name: string, input: unknown, seq: number): Message =>
	({ kind: "assistant", text: "", toolCalls: [{ callId, name, input }], seq }) as Message;
const result = (callId: string, name: string, output: string, seq: number, ok = true): Message =>
	({ kind: "tool", callId, name, ok, output, seq }) as Message;
const readOut = (path: string, a: number, b: number, n: number, body: string[]) =>
	`${path} (lines ${a}-${b} of ${n}).\n${body.map((l, i) => `${a + i}| ${l}`).join("\n")}`;

const stateWith = (messages: Message[]): HarnessState => ({ ...initialState(), messages });

const workingSection = (ctx: ReturnType<typeof buildContext>) =>
	ctx.messages.find((m) => m.kind === "system" && m.text.startsWith("Working files ("));

describe("working files", () => {
	it("a full read pins the file but is not repeated while the read itself is current and whole", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 3, 3, ["const a = 1;", "const b = 2;", "const c = 3;"]), 3),
		]);
		expect(collectWorkingFiles(state, new Map([["c1", { path: "a.ts" }]]), BUDGET).map((f) => f.path)).toEqual(["a.ts"]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		// One copy per file (nemotron adv-v10-plan-r4: every read file was in the request twice).
		expect(workingSection(ctx)).toBeUndefined();
		const read = ctx.messages.find((m) => m.kind === "tool" && (m as { callId?: string }).callId === "c1");
		// The read stays whole until the file changes: a pointer in its place sent solar back to re-read (v18).
		expect(read && read.kind === "tool" ? read.output : "").toContain("1| const a = 1;");
	});

	it("an edit without a whole echo puts the updated copy in Working files, after the history", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 2, 2, ["old();", "tail;"]), 3),
			ask("c2", "edit_file", { path: "a.ts", edits: [{ old_text: "old();", new_text: "new();" }] }, 4),
			result("c2", "edit_file", "Edited a.ts: applied 1 of 1 edits.\nEdit 1: replaced 1 match(es) at line 1 (exact).", 5),
		]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		const section = workingSection(ctx);
		expect(section!.kind === "system" && section!.text).toContain("1| new();");
		// It changes with every edit: ahead of the history it would end the cached start of the request there.
		expect(ctx.messages.indexOf(section!)).toBeGreaterThan(ctx.messages.findLastIndex((m) => m.kind === "tool"));
		const read = ctx.messages.find((m) => m.kind === "tool" && (m as { callId?: string }).callId === "c1");
		expect(read && read.kind === "tool" ? read.output : "").not.toContain("1| old();");
	});

	it("an edit echoing the whole updated file is that file's one copy", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 2, 2, ["old();", "tail;"]), 3),
			ask("c2", "edit_file", { path: "a.ts", edits: [{ old_text: "old();", new_text: "new();" }] }, 4),
			result("c2", "edit_file",
				`Edited a.ts: applied 1 of 1 edits.\nEdit 1: replaced 1 match(es) at line 1 (exact).\n\n` +
				`Current content of a.ts (lines 1-2 of 2):\n1| new();\n2| tail;`, 5),
		]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		expect(workingSection(ctx)).toBeUndefined();
		const echo = ctx.messages.find((m) => m.kind === "tool" && (m as { callId?: string }).callId === "c2");
		expect(echo && echo.kind === "tool" ? echo.output : "").toContain("1| new();");
	});

	it("a write_file call is the file's copy while nothing changed it since", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "write_file", { path: "a.ts", content: "const a = 1;\n" }, 2),
			result("c1", "write_file", "Created a.ts (1 lines).", 3),
		]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, { ...BUDGET, scope: "written" });
		expect(workingSection(ctx)).toBeUndefined();
	});

	it("a write whose result carries no full copy invalidates the pinned content", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 2, 2, ["x;", "y;"]), 3),
			ask("c2", "append_file", { path: "a.ts", content: "z;" }, 4),
			result("c2", "append_file", "Appended 1 line(s) to a.ts.", 5),
		]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		expect(workingSection(ctx)).toBeUndefined();
	});

	it("a shell write invalidates the pinned content", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 2, 2, ["x;", "y;"]), 3),
			ask("c2", "run_command", { command: "echo q > a.ts" }, 4),
			result("c2", "run_command", "exit 0", 5),
		]);
		expect(collectWorkingFiles(state, new Map([["c1", { path: "a.ts" }], ["c2", { command: "echo q > a.ts" }]]), BUDGET)).toHaveLength(0);
	});

	it("a range read of a pinned path stays as returned too", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 3, 3, ["a;", "b;", "c;"]), 3),
			ask("c2", "read_file", { path: "a.ts", start_line: 2, end_line: 2 }, 4),
			result("c2", "read_file", readOut("a.ts", 2, 2, 3, ["b;"]), 5),
		]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		const r2 = ctx.messages.find((m) => m.kind === "tool" && (m as { callId?: string }).callId === "c2");
		expect(r2 && r2.kind === "tool" ? r2.output : "").toContain("2| b;");
	});

	it("a read collapses once its file changes", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 2, 2, ["x;", "y;"]), 3),
			ask("c2", "write_file", { path: "a.ts", content: "z;\n" }, 4),
			result("c2", "write_file", "Overwrote a.ts", 5),
		]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		const r1 = ctx.messages.find((m) => m.kind === "tool" && (m as { callId?: string }).callId === "c1");
		expect(r1 && r1.kind === "tool" ? r1.output : "").not.toContain("1| x;");
	});

	it("caps files at maxFiles by most recent touch and honours maxChars", () => {
		const big = (n: number) => Array.from({ length: n }, (_, i) => `line ${i} xxxxxxxxxxxxxxxxxxxx`);
		const state = stateWith([
			user("work", 1),
			ask("c1", "read_file", { path: "one.ts" }, 2), result("c1", "read_file", readOut("one.ts", 1, 4, 4, big(4)), 3),
			ask("c2", "read_file", { path: "two.ts" }, 4), result("c2", "read_file", readOut("two.ts", 1, 4, 4, big(4)), 5),
			ask("c3", "read_file", { path: "three.ts" }, 6), result("c3", "read_file", readOut("three.ts", 1, 4, 4, big(4)), 7),
		]);
		const files = collectWorkingFiles(state, new Map(), { maxFiles: 2, maxChars: 40_000, maxFileChars: 25_000 });
		// Selected by recency; rendered in the order they were first pinned (stable bytes for the cache).
		expect(files.map((f) => f.path)).toEqual(["two.ts", "three.ts"]);
		const tiny = collectWorkingFiles(state, new Map(), { maxFiles: 3, maxChars: 120, maxFileChars: 25_000 });
		expect(tiny).toHaveLength(1);
		expect(tiny[0]!.path).toBe("three.ts");
	});

	it("off when the behavior field is absent — no section, reads keep their output", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 2, 2, ["x;", "y;"]), 3),
		]);
		const ctx = buildContext(state, tools, "sys");
		expect(workingSection(ctx)).toBeUndefined();
		const read = ctx.messages.find((m) => m.kind === "tool" && (m as { callId?: string }).callId === "c1");
		expect(read && read.kind === "tool" ? read.output : "").toContain("x;");
	});
});

describe("working files and the prompt cache", () => {
	const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`);
	const base = [
		user("work", 1),
		ask("c1", "read_file", { path: "one.ts" }, 2), result("c1", "read_file", readOut("one.ts", 1, 4, 4, lines(4)), 3),
		ask("c2", "read_file", { path: "two.ts" }, 4), result("c2", "read_file", readOut("two.ts", 1, 4, 4, lines(4)), 5),
	];

	it("a read of a file already pinned does not reorder the block", () => {
		const before = collectWorkingFiles(stateWith(base), new Map(), BUDGET).map((f) => f.path);
		const reread = [...base, ask("c3", "read_file", { path: "one.ts" }, 6), result("c3", "read_file", readOut("one.ts", 1, 4, 4, lines(4)), 7)];
		const after = collectWorkingFiles(stateWith(reread), new Map(), BUDGET).map((f) => f.path);
		expect(after).toEqual(before);
	});

	it("sits after history by default, and before it with placement front", () => {
		const edited = [
			...base,
			ask("c3", "edit_file", { path: "one.ts", edits: [{ old_text: "line 0", new_text: "line zero" }] }, 6),
			result("c3", "edit_file", "Edited one.ts: applied 1 of 1 edits.", 7),
		];
		const front = buildContext(stateWith(edited), tools, "sys", undefined, undefined, { ...BUDGET, placement: "front" }).messages;
		const tail = buildContext(stateWith(edited), tools, "sys", undefined, undefined, { ...BUDGET }).messages;
		const at = (ms: Message[]) => ms.findIndex((m) => m.kind === "system" && m.text.startsWith("Working files"));
		expect(at(front)).toBe(1);
		expect(front[at(front)]!.kind === "system" && (front[at(front)] as { text: string }).text).toContain("line zero");
		// two.ts is current and whole in its own read, so it is not repeated.
		expect((front[at(front)] as { text: string }).text).not.toContain("### two.ts");
		expect(at(tail)).toBeGreaterThan(at(front));
	});
});

describe("a range read of a file the model already holds returns those lines", () => {
	it("numbers the requested lines as the pinned copy numbers them", () => {
		const lines = ["a", "b", "c", "d", "e"];
		expect(rangeWorkingCopy("F.java", lines, 2, 4)).toBe("F.java (lines 2-4 of 5, current):\n2| b\n3| c\n4| d");
	});

	it("clamps bounds and treats a missing end as the end of the file", () => {
		const lines = ["a", "b", "c"];
		expect(rangeWorkingCopy("F.java", lines, 2, undefined)).toBe("F.java (lines 2-3 of 3, current):\n2| b\n3| c");
		expect(rangeWorkingCopy("F.java", lines, 0, 99)).toContain("(lines 1-3 of 3, current)");
	});
});
