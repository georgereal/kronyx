/** context/ingest/oneVoice.ts, on the notes and refusals recorded runs held beside Next (replay-score, 2026-12-26). */
import { describe, expect, it } from "vitest";
import { isOrder, oneVoice, splitOrders } from "../../src/context/ingest/oneVoice";
import { initialState, project, reduce } from "../../src/harness/core/projections";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { buildHarnessContextProjection } from "../../src/context/adapters/harnessProjection";
import { inputBudgetForWindow } from "../../src/context/budget/allocate";

const turn = { kind: "assistant", text: "", toolCalls: [] };
const note = (text: string, rule = "loop.warn") => ({ kind: "system", text, rule, seq: 2 });
const failed = (name: string, output: string) => ({ kind: "tool", name, callId: "c", ok: false, output });
const NEXT = "Next: change line 114 of ThreadEstimator.java.";
const texts = (r: { messages: object[] }) => r.messages.map((m) => (m as { text?: string; output?: string }).output ?? (m as { text: string }).text);

describe("notes keep what they state and lose what they order", () => {
	it("nemotron adv-pkg-r42: `Run mvn test now` beside `Change the code first`", () => {
		const r = oneVoice([turn, note("`mvn -q compile` passes, but your request names `mvn test` as the done check, and it has not run since your last change. Run `mvn test` now. Open step: \"Analyze\".")], NEXT);
		expect(texts(r)[1]).toBe("`mvn -q compile` passes, but your request names `mvn test` as the done check, and it has not run since your last change. Open step: \"Analyze\".");
		expect(r.next).toBe(NEXT);
	});
	it("a note that only orders is gone", () => {
		expect(oneVoice([turn, note("Do not redesign the whole implementation. Make the edit now, or say what is blocking it.")], NEXT).messages).toEqual([turn]);
	});
	it("an order after a colon goes, unless it holds the exact fix", () => {
		expect(splitOrders("- r4 has no check with those flags: add a run check whose command passes them.").facts).toBe("- r4 has no check with those flags.");
		const exact = "Line 9 has no value: change it to `int n = 0;`.";
		expect(splitOrders(exact)).toEqual({ facts: exact, orders: [] });
	});
	it("a computed fix stays, as how to do it", () => {
		const r = oneVoice([turn, failed("replace_lines", "tool error: Lines 103-126 close 1 `{` opened above them, so nothing was written. Send the same new_text with start_line 103 and end_line 125 instead: that keeps line 126. Lines 100-101 as they are now:\nCurrent content of A.java (lines 100-101 of 290):\n100| run();\n101| }")], NEXT);
		expect(texts(r)[1]).toContain("To fix this edit: send the same new_text with start_line 103 and end_line 125 instead: that keeps line 126. Lines 100-101");
		expect(texts(r)[1]).toMatch(/100\| run\(\);\n101\| }$/);
	});
	it("an instruction with nothing exact in it goes, the reason stays", () => {
		const r = oneVoice([turn, failed("edit_file", "tool error: Edit 1 NOT applied: Edit 1: old_text and new_text are identical, so this edit changes nothing. Put the corrected text in new_text.")], NEXT);
		expect(texts(r)[1]).toBe("tool error: Edit 1 NOT applied: Edit 1: old_text and new_text are identical, so this edit changes nothing.");
	});
});

describe("Next speaks for what must come first", () => {
	it("a gate's order opens Next, and the work's own Next follows", () => {
		const r = oneVoice([turn, failed("run_command", "Refused by implementation.verify-before-reconstruction: This verification already failed and no successful edit has landed since. Do not rerun it unchanged: make the smallest edit against the first error, then rerun the same command.")], NEXT);
		expect(r.next).toBe("Next: your last call was refused. First: Do not rerun it unchanged: make the smallest edit against the first error, then rerun the same command. What the work needs: change line 114 of ThreadEstimator.java.");
		expect(texts(r)[1]).toBe("Refused by implementation.verify-before-reconstruction: This verification already failed and no successful edit has landed since.");
	});
	it("an answered gate no longer does", () => {
		expect(oneVoice([turn, failed("run_command", "Refused by x: it failed. Run the build."), turn], NEXT).next).toBe(NEXT);
	});
	it("how to send the reply follows Next while it is new", () => {
		const cut = note("Your reply was cut off at 8000 tokens. Send the file in two smaller writes.", "provider.output-truncated");
		expect(oneVoice([turn, cut], NEXT).next).toBe(`${NEXT}\nHow to send it: Send the file in two smaller writes.`);
		expect(oneVoice([turn, cut, turn], NEXT).next).toBe(NEXT);
	});
});

describe("what is not the harness ordering something", () => {
	it("no Next: every note stays whole", () => {
		const m = [turn, note("Run `mvn test` now.")];
		expect(oneVoice(m, undefined)).toEqual({ messages: m, next: undefined });
	});
	it("program output, the board and the state are untouched", () => {
		const m = [turn, failed("run_command", "tool error: exit 1\nRun 3 failed. Fix the size."), { kind: "system", text: "Task board:\n- t1\nAdd JUnit tests." }, { kind: "system", text: "Current state:\nRun `x`." }];
		expect(oneVoice(m, NEXT).messages).toEqual(m);
	});
	it("statements that open with the same words", () => {
		for (const s of ["Edit 1 NOT applied: x", "Build memory — failures already hit", "Build failed.", "Next write-signaled step t1/s2 targets A.java.", "Reads are fine", "`run()` is called", "Use: java A", "try-with-resources not applicable to variable type"]) expect(isOrder(s), s).toBe(false);
		for (const s of ["Run `mvn test` now.", "- Do not guess another class.", "2. Fix that before anything else", "Then rerun it"]) expect(isOrder(s), s).toBe(true);
	});
	it("a full stop inside code does not split a sentence", () => {
		expect(splitOrders("The line is `a. Run b.` here. It fails.")).toEqual({ facts: "The line is `a. Run b.` here. It fails.", orders: [] });
	});
});

it("the request a model gets holds one instruction; the log keeps the note", () => {
	let seq = 0;
	const ev = (e: object) => ({ ...e, seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
	const events = [
		ev({ type: "user.input", text: "go" }),
		ev({ type: "task.created", task: { id: "t1", title: "Build it", acceptance: { kind: "none" }, dependsOn: [], covers: [], checks: [], status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write A.java", status: "pending", callIds: [], signal: { tool: "write_file", path: "A.java" } }] } }),
		ev({ type: "model.response", text: "ok", toolCalls: [] }),
		ev({ type: "steer.note", rule: "loop.warn", text: "The approach is exhausted. Stop and pick a different mechanism." }),
	];
	const state = project(events);
	const sent = buildHarnessContextProjection(state, [], "", "r", inputBudgetForWindow(256_000)).messages.filter((m) => m.kind === "system").map((m) => (m as { text: string }).text);
	expect(sent.at(-1)).toMatch(/^Next: /);
	expect(sent.join("\n")).toContain("The approach is exhausted.");
	expect(sent.join("\n")).not.toContain("pick a different mechanism");
	expect(JSON.stringify(state.messages)).toContain("pick a different mechanism");
	expect(events.reduce(reduce, initialState()).lastSeq).toBe(4);
});

it("the harness goes on speaking after build output and numbered lines", () => {
	const note = "The build failed after this round of edits (A.java):\n[ERROR] /w/A.java:[2,3] cannot find symbol\n  2| foo();\n   ⋮\nFix all 3 errors in one edit_file call (it takes several edits; each the smallest change), then the build will be rerun.";
	const { facts, orders } = splitOrders(note);
	expect(facts).toContain("[ERROR] /w/A.java:[2,3] cannot find symbol\n  2| foo();");
	expect(facts).not.toContain("Fix all 3 errors");
	expect(orders.join(" ")).toContain("Fix all 3 errors");
});

it("an order after a quoted code line that holds quotes of its own is still an order (csv-nemotron-r41, 2026-12-27)", () => {
	const flip = splitOrders('Existing tests pin behavior this write touches: src/test/java/x/T.java:9 (states "main" verbatim) "m = X.class.getMethod("main", String[].class);". Keep those expectations true, or change the test deliberately; do not flip the code back and forth between them.');
	expect(flip.facts).toContain('getMethod("main", String[].class);"');
	expect(flip.facts).not.toMatch(/flip|Keep those/);
	const inside = splitOrders('It printed: "Error. Run it again; do not stop." and exited 1.');
	expect(inside.orders).toEqual([]);
});

it("a code fence quotes to its end, not to the end of the message", () => {
	const text = "Harness research from the web.\n```\nrun the thing;\n```\nThe test pins one form. Do not flip the code back and forth.";
	expect(splitOrders(text)).toEqual({ facts: "Harness research from the web.\n```\nrun the thing;\n```\nThe test pins one form.", orders: ["Do not flip the code back and forth."] });
	expect(splitOrders("It says:\n```\nrun it now").facts).toContain("run it now");
});

it("separates test instructions from test status", () => {
	expect(isOrder("Test the class that does the work directly.")).toBe(true);
	expect(isOrder("Test fails.")).toBe(false);
	expect(isOrder("Test results are pending.")).toBe(false);
});
