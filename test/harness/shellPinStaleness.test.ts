import { describe, expect, it } from "vitest";
import { buildContext } from "../../src/harness/defaults/context";
import { initialState, type HarnessState, type Message } from "../../src/harness/core/projections";
import { collectWorkingFiles } from "../../src/context/adapters/harnessProjection";
import { shellWriteUnknown } from "../../src/harness/core/canonical";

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

// r27 (2026-12-19): a python script wrote the file through a variable path; the pin kept the
// pre-edit copy as "current" and the model rewrote a correct file.
const PY_VARIABLE_WRITE = `python3 - <<'EOF'
p='src/a.ts'
s=open(p).read()
open(p,'w').write(s.replace('old','new'))
EOF`;

describe("shell writes with dynamic targets", () => {
	it("detects scripted writes whose target is a variable", () => {
		expect(shellWriteUnknown(PY_VARIABLE_WRITE)).toBe(true);
		expect(shellWriteUnknown("node -e \"require('fs').writeFileSync(f, s)\"")).toBe(true);
		expect(shellWriteUnknown("python3 -c \"open(p,'w').write('x')\"")).toBe(true);
		expect(shellWriteUnknown("Path(p).write_text(s)")).toBe(true);
	});

	it("does not flag reads or static-target commands", () => {
		expect(shellWriteUnknown("cat src/a.ts")).toBe(false);
		expect(shellWriteUnknown("python3 -c \"print(open('a.txt').read())\"")).toBe(false);
		expect(shellWriteUnknown("echo q > a.ts")).toBe(false);
		expect(shellWriteUnknown("mvn -q test")).toBe(false);
	});

	it("a scripted write with a variable target drops every pinned copy", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 2, 2, ["old();", "tail;"]), 3),
			ask("c2", "run_command", { command: PY_VARIABLE_WRITE }, 4),
			result("c2", "run_command", "exit 0", 5),
		]);
		const inputs = new Map<string, unknown>([["c1", { path: "a.ts" }], ["c2", { command: PY_VARIABLE_WRITE }]]);
		expect(collectWorkingFiles(state, inputs, BUDGET)).toHaveLength(0);
	});

	it("after such a write, the pinned copy is the re-read content, never the stale one", () => {
		const state = stateWith([
			user("fix a.ts", 1),
			ask("c1", "read_file", { path: "a.ts" }, 2),
			result("c1", "read_file", readOut("a.ts", 1, 2, 2, ["old();", "tail;"]), 3),
			ask("c2", "run_command", { command: PY_VARIABLE_WRITE }, 4),
			result("c2", "run_command", "exit 0", 5),
			ask("c3", "read_file", { path: "a.ts" }, 6),
			result("c3", "read_file", readOut("a.ts", 1, 2, 2, ["new();", "tail;"]), 7),
		]);
		expect(collectWorkingFiles(state, new Map<string, unknown>([["c1", { path: "a.ts" }], ["c2", { command: PY_VARIABLE_WRITE }], ["c3", { path: "a.ts" }]]), BUDGET)[0]?.lines).toEqual(["new();", "tail;"]);
		// The request carries one copy: the re-read, whole and current (Working files does not repeat it), never the old text.
		const ctx = buildContext(state, tools, "sys", undefined, undefined, BUDGET);
		const request = JSON.stringify(ctx.messages);
		expect(request).toContain("1| new();");
		expect(request).not.toContain("1| old();");
	});
});
