import { describe, expect, it } from "vitest";
import { buildContext } from "../../src/harness/defaults/context";
import { initialState, type HarnessState, type Message } from "../../src/harness/core/projections";
import { collectWorkingFiles } from "../../src/context/adapters/harnessProjection";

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
	it("a full read pins the file; the next request carries it and collapses the read", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 3, 3, ["const a = 1;", "const b = 2;", "const c = 3;"]), 3),
		]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		const section = workingSection(ctx);
		expect(section).toBeTruthy();
		expect(section!.kind === "system" && section!.text).toContain("### a.ts (3 lines)");
		expect(section!.kind === "system" && section!.text).toContain("1| const a = 1;");
		// Last system message in the request (board position when a board exists).
		const systems = ctx.messages.filter((m) => m.kind === "system");
		expect(systems[systems.length - 1]).toBe(section);
		const read = ctx.messages.find((m) => m.kind === "tool" && (m as { callId?: string }).callId === "c1");
		expect(read && read.kind === "tool" ? read.output : "").toBe("[content of a.ts is current in Working files below]");
	});

	it("an edit echoing the updated content keeps the pinned copy current", () => {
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
		const section = workingSection(ctx);
		expect(section!.kind === "system" && section!.text).toContain("1| new();");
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

	it("a range read of a pinned path collapses too", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 3, 3, ["a;", "b;", "c;"]), 3),
			ask("c2", "read_file", { path: "a.ts", start_line: 2, end_line: 2 }, 4),
			result("c2", "read_file", readOut("a.ts", 2, 2, 3, ["b;"]), 5),
		]);
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		const r2 = ctx.messages.find((m) => m.kind === "tool" && (m as { callId?: string }).callId === "c2");
		expect(r2 && r2.kind === "tool" ? r2.output : "").toBe("[content of a.ts is current in Working files below]");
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
		expect(files.map((f) => f.path)).toEqual(["three.ts", "two.ts"]);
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
