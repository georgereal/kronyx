/** The ten-item follow-up list on nemotron adv-v10-plan-r25 (2026-12-25). */
import { describe, expect, it } from "vitest";
import type { Message } from "../../src/harness/core/projections";
import type { CompletionCheck } from "../../src/harness/core/contracts";
import { cleanedWriteCalls, elideSupersededWrites, failingCheckOf, replacedWrites, wholeCallsOnly } from "../../src/context/adapters/harnessProjection";
import { toResponsesItems } from "../../src/harness/adapters/openai/responses";
import { checkRequirement } from "../../src/harness/tools/completionChecks";
import { initialState } from "../../src/harness/core/projections";

const P = "src/main/java/a/T.java";
const big = Array.from({ length: 50 }, (_, i) => `// line ${i}`).join("\n");

describe("old write copies leave the request", () => {
	it("a write leaves once a later whole copy of the file is in the request", () => {
		const messages: Message[] = [
			{ kind: "assistant", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: P, content: big } }], seq: 1 },
			{ kind: "tool", callId: "w1", name: "write_file", ok: true, output: "Overwrote T.java (50 lines).", seq: 2 },
			{ kind: "assistant", text: "", toolCalls: [{ callId: "e1", name: "edit_file", input: { path: P } }], seq: 3 },
			{ kind: "tool", callId: "e1", name: "edit_file", ok: true, output: `Edited ${P}.\n${P} (lines 1-2 of 2)\n1| class T {\n2| }`, seq: 4 },
		];
		const out = wholeCallsOnly(elideSupersededWrites(messages));
		expect(out[0]).toEqual({ kind: "system", seq: 2, text: `[earlier call, seq 1: write_file ${P} — wrote the whole file (50 lines), changed since. Applied.]` });
		expect(out.slice(1)).toEqual(messages.slice(2));
		// The newest copy stays: without a later copy nothing changes.
		expect(elideSupersededWrites(messages.slice(0, 2))).toEqual(messages.slice(0, 2));
	});
	it("a write that a copy replaced stays out when that copy goes stale (nemotron adv-focus-r44 T19)", () => {
		const messages: Message[] = [
			{ kind: "assistant", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: P, content: big } }], seq: 1 },
			{ kind: "tool", callId: "w1", name: "write_file", ok: true, output: "Overwrote T.java (50 lines).", seq: 2 },
			{ kind: "assistant", text: "", toolCalls: [{ callId: "e1", name: "edit_file", input: { path: P } }], seq: 3 },
			{ kind: "tool", callId: "e1", name: "edit_file", ok: true, output: `Edited ${P}.\n${P} (lines 1-2 of 2)\n1| class T {\n2| }`, seq: 4 },
		];
		const stale = messages.map((m) => (m.kind === "tool" && m.callId === "e1" ? { ...m, output: "[earlier copy]" } : m));
		const content = (out: Message[]) => (out[0] as Extract<Message, { kind: "assistant" }>).toolCalls[0]!.input;
		expect(content(elideSupersededWrites(stale))).toEqual({ path: P, content: big });
		expect(content(elideSupersededWrites(stale, replacedWrites(messages, new Map([[P, 6]]))))).not.toHaveProperty("content");
		// The file is still what the write made: its content may be the only copy left.
		expect(replacedWrites(messages, new Map([[P, 2]])).size).toBe(0);
		// Changed, but nothing ever showed the whole file again.
		expect(replacedWrites(stale, new Map([[P, 6]])).size).toBe(0);
	});
	it("a failed later write is not a copy", () => {
		const messages: Message[] = [
			{ kind: "assistant", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: P, content: big } }], seq: 1 },
			{ kind: "tool", callId: "w1", name: "write_file", ok: true, output: "ok", seq: 2 },
			{ kind: "assistant", text: "", toolCalls: [{ callId: "w2", name: "write_file", input: { path: P, content: "x" } }], seq: 3 },
			{ kind: "tool", callId: "w2", name: "write_file", ok: false, output: "refused", seq: 4 },
		];
		expect((elideSupersededWrites(messages)[0] as Extract<Message, { kind: "assistant" }>).toolCalls[0]!.input).toEqual({ path: P, content: big });
	});
	it("a call the projection left out is not on the wire either", () => {
		const item = (id: string) => ({ type: "function_call", call_id: id, name: "write_file", arguments: JSON.stringify({ path: P, content: big }) });
		const messages: Message[] = [
			{ kind: "user", text: "go", seq: 0 },
			{ kind: "assistant", text: "", toolCalls: [{ callId: "w2", name: "write_file", input: { path: P, content: big } }], seq: 1, providerItems: { providerId: "openrouter", modelId: "m", items: [item("w1"), item("w2")] } },
			{ kind: "tool", callId: "w2", name: "write_file", ok: true, output: "ok", seq: 2 },
		];
		const wire = toResponsesItems(messages, { providerId: "openrouter", modelId: "m" });
		expect(wire.filter((i) => i.type === "function_call").map((i) => i.call_id)).toEqual(["w2"]);
	});
});

it("the wire sends every argument the projection changed, (nemotron adv-focus-r31)", () => {
	const item = (input: object) => ({ providerId: "openrouter", modelId: "m", items: [{ type: "function_call", call_id: "w1", name: "write_file", arguments: JSON.stringify(input) }] });
	const messages = (sent: object, shown: object): Message[] => [
		{ kind: "user", text: "go", seq: 0 },
		{ kind: "assistant", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: shown }], seq: 1, providerItems: item(sent) },
		{ kind: "tool", callId: "w1", name: "write_file", ok: true, output: "ok", seq: 2 },
	];
	const wire = (m: Message[]) => (toResponsesItems(m, { providerId: "openrouter", modelId: "m" }).find((i) => i.type === "function_call") as { arguments: string }).arguments;
	expect(JSON.parse(wire(messages({ path: P, content: "// Let me think\nclass T {}" }, { path: P, content: "class T {}" })))).toEqual({ path: P, content: "class T {}" });
	// Unchanged but for a null the tool drops: the stored text goes out byte for byte.
	const stored = { path: P, content: "class T {}", start: null };
	expect(wire(messages(stored, { path: P, content: "class T {}" }))).toBe(JSON.stringify(stored));
});

describe("a write's working-out is not replayed", () => {
	it("the call shows the text that was written", () => {
		const messages: Message[] = [
			{ kind: "assistant", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: P, content: `${big}\nclass T {}` } }], seq: 1 },
			{ kind: "tool", callId: "w1", name: "write_file", ok: true, output: "Overwrote T.java (1 lines). [harness: 50 lines of working-out comments were left out of what was written]", seq: 2 },
		];
		const { messages: out, ids } = cleanedWriteCalls(messages, [{ seq: 3, callId: "w1", changes: [{ path: P, kind: "modified", content: "class T {}" }] }]);
		expect((out[0] as Extract<Message, { kind: "assistant" }>).toolCalls[0]!.input).toEqual({ path: P, content: "class T {}" });
		expect([...ids]).toEqual(["w1"]);
		// Without the observer's read-back the call stays as sent.
		expect(cleanedWriteCalls(messages, undefined).messages).toEqual(messages);
	});
});

describe("one check judges one requirement", () => {
	const reqs = [
		{ id: "r1", text: "main accepts input paths; .csv uses a CSV reader", checks: [] },
		{ id: "r4", text: "--sort=size sorts by byte size descending, --sort=name by reponame", checks: [] },
		{ id: "r5", text: "--format=csv prints a header line githuburl,reponame,filesize", checks: [] },
	];
	it("a check is tied to the requirement whose feature it uses", () => {
		expect(checkRequirement({ kind: "run", command: "java a.T in.csv --sort=size", expect: ["x"] }, reqs)).toBe("r4");
		expect(checkRequirement({ kind: "run", command: "java a.T in.csv --format=csv", expect: ["githuburl,reponame,filesize"] }, reqs)).toBe("r5");
		expect(checkRequirement({ kind: "run", command: "java a.T in.csv", expect: ["row"] }, reqs)).toBeUndefined();
	});
	it("Next names one failing check of the requirement", () => {
		const state = { ...initialState(), requirements: { checks: { "t1#0": { seq: 5, ok: false, detail: "output lacks \"line 3\"", command: "java a.T bad.csv" }, "t1#1": { seq: 6, ok: false, detail: "output lacks \"Gamma\"", command: "java a.T in.csv --sort=size" } } } } as never;
		const checks: CompletionCheck[] = [{ kind: "run", command: "java a.T bad.csv", expect: ["line 3"], for: "r3" }, { kind: "run", command: "java a.T in.csv --sort=size", expect: ["Gamma"] }];
		const f = failingCheckOf(state, [{ id: "t1", covers: ["r3", "r4"], checks }], { id: "r4", text: reqs[1]!.text });
		expect(f).toEqual({ key: "t1#1", command: "java a.T in.csv --sort=size", reason: "output lacks \"Gamma\"", others: 0 });
	});
});

describe("r26: a right row from another input proves nothing when another class prints it", () => {
	it("names the run's own print line instead of the reader", async () => {
		const { mismatchCause, renderMismatch, rowPrinters } = await import("../../src/harness/tools/valueMismatch");
		const want = "[beta](https://github.com/acme/beta),beta,1.50 MB";
		const cause = mismatchCause(
			{ command: "java com.x.T repos.csv", missing: [want], printed: ["[beta](https://github.com/acme/beta),beta,1536.00 KB"] },
			[{ command: "java com.x.T tech_debt.xlsx", output: want }],
		)!;
		const printers = rowPrinters(want, [
			{ path: "src/T.java", own: true, lines: ['        System.out.printf("[%s](%s),%s,%.2f %s\\n", r.name, r.url, r.name, r.size / 1024, "KB"); // simplified for now'] },
			{ path: "src/ExcelReader.java", own: false, lines: ['        System.out.printf("[%s](%s),%s,%s\\n", name, url, name, size);'] },
		]);
		const text = renderMismatch(cause, [], printers);
		expect(text).toContain("ExcelReader.java prints those rows itself (unchanged)");
		expect(text).toContain("T.java line 1:");
		expect(text).toContain("which is marked as a placeholder");
		expect(text).toContain("the same 1572864 bytes: the value is right, the unit is wrong");
		expect(text).not.toContain("so the print code is right");
		// No print call known: only what was measured.
		expect(renderMismatch(cause, [], [])).not.toContain("print code");
	});
	it("distinguishes a saturated signed integer from a different unit", async () => {
		const { sameSize, renderMismatch } = await import("../../src/harness/tools/valueMismatch");
		const diff = { got: "2147483647", want: "2147483648" };
		const result = renderMismatch({ ...diff, diffs: [diff] });
		expect(result).toContain("signed 32-bit maximum");
		expect(result).not.toContain("the unit is wrong");
		expect(sameSize("999 KB", "1000 KB")).toBeUndefined();
		expect(sameSize("1023", "1.00 KB")).toBeUndefined();
		expect(sameSize("1024", "1.00 KB")).toBe(1024);
	});
	it("names a shared print call as right only for a value that differs, not a unit", async () => {
		const { mismatchCause, renderMismatch } = await import("../../src/harness/tools/valueMismatch");
		const want = "[alpha](https://github.com/acme/alpha),alpha,512.00 KB";
		const cause = mismatchCause(
			{ command: "java com.x.T tech_debt.xlsx", missing: [want], printed: ["[alpha]](https://github.com/acme/alpha),alpha],512.00 KB"] },
			[{ command: "java com.x.T repos.csv", output: want }],
		)!;
		const own = [{ file: "src/T.java", line: 9, text: 'System.out.printf("[%s](%s),%s,%s%n", n, u, n, s);', own: true }];
		expect(renderMismatch(cause, [], own)).toContain("through the same code, so the print code is right");
	});
});

describe("r26: long reasoning keeps its conclusion", () => {
	it("an earlier long reply keeps its last paragraph; the latest stays whole", async () => {
		const { compactHistory, conclusionOf } = await import("../../src/context/adapters/harnessProjection");
		const long = `${"Wait, actually let me trace this again. ".repeat(100)}\n\nThe printing code always divides by 1024 (line 109).`;
		const messages: Message[] = [
			{ kind: "assistant", text: long, toolCalls: [], seq: 1 },
			{ kind: "assistant", text: long, toolCalls: [], seq: 2 },
		];
		const out = compactHistory(messages) as Array<Extract<Message, { kind: "assistant" }>>;
		expect(out[0]!.text).toMatch(/^\[\d+ chars of reasoning at seq 1 left out; log_slice from 1 to 1 recovers them\. Its conclusion:\]\nThe printing code always divides by 1024 \(line 109\)\.$/);
		expect(out[1]!.text).toBe(long);
		expect(conclusionOf("short", 3)).toContain("short");
	});
});
