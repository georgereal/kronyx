/**
 * r36 (2026-12-20): a failed edit changes nothing on disk, yet the projection dropped the pinned copy.
 * The model then had no copy of the file in context and kept editing from memory (four of ten failures).
 */
import { describe, expect, it } from "vitest";
import { initialState, type HarnessState, type Message } from "../../src/harness/core/projections";
import { collectWorkingFiles } from "../../src/context/adapters/harnessProjection";

const BUDGET = { maxFiles: 3, maxChars: 40_000, maxFileChars: 25_000 };
const user = (text: string, seq: number): Message => ({ kind: "user", text, seq });
const ask = (callId: string, name: string, input: unknown, seq: number): Message =>
	({ kind: "assistant", text: "", toolCalls: [{ callId, name, input }], seq }) as Message;
const result = (callId: string, name: string, output: string, seq: number, ok = true): Message =>
	({ kind: "tool", callId, name, ok, output, seq }) as Message;
const readOut = (path: string, body: string[]) =>
	`${path} (lines 1-${body.length} of ${body.length}).\n${body.map((l, i) => `${i + 1}| ${l}`).join("\n")}`;
const stateWith = (messages: Message[]): HarnessState => ({ ...initialState(), messages });

describe("a failed edit does not unpin a current copy", () => {
	it("the pinned copy survives an edit whose old_text did not match", () => {
		const state = stateWith([
			user("fix a.java", 1),
			ask("c1", "read_file", { path: "a.java" }, 2),
			result("c1", "read_file", readOut("a.java", ["class A {", "  int x = 1;", "}"]), 3),
			ask("c2", "edit_file", { path: "a.java", edits: [{ old_text: "  int x = 2;", new_text: "  int x = 3;" }] }, 4),
			result("c2", "edit_file", "tool error: Edit 1 NOT applied: old_text was not found in a.java.", 5, false),
		]);
		const inputs = new Map<string, unknown>([
			["c1", { path: "a.java" }],
			["c2", { path: "a.java", edits: [{ old_text: "  int x = 2;", new_text: "  int x = 3;" }] }],
		]);
		const pinned = collectWorkingFiles(state, inputs, BUDGET);
		expect(pinned.map((f) => f.path)).toEqual(["a.java"]);
	});
});
