import { describe, expect, it } from "vitest";
import type { Message } from "../../src/harness/core/projections";
import { breakCause, prefixStability, type TurnComposition } from "../../eval/contextReplay";

const a = (seq: number, text: string): Message => ({ kind: "assistant", text, toolCalls: [], seq }) as Message;
const t = (seq: number, output: string): Message => ({ kind: "tool", callId: `c${seq}`, name: "read_file", ok: true, output, seq }) as Message;
const state = (text: string): Message => ({ kind: "system", text }) as Message;

describe("prefix stability", () => {
	it("names the first change between consecutive requests", () => {
		const prev = [a(1, "reading"), t(2, "x".repeat(50)), state("board")];
		expect(breakCause(prev, [...prev.slice(0, 2), a(3, "next"), state("board")], 2)).toBe("trailing state (ideal)");
		expect(breakCause(prev, [a(1, "read"), ...prev.slice(1)], 0)).toBe("narration trimmed");
		expect(breakCause(prev, [prev[0]!, t(2, "[superseded tool result: read_file at seq 2]"), state("b")], 1)).toBe("superseded read → pointer");
		expect(breakCause(prev, [prev[0]!, t(2, "A.java (lines 1-2 of 2) — updated: changed on disk at seq 9"), state("b")], 1)).toBe("observed file change");
		expect(breakCause(prev.slice(0, 2), [...prev.slice(0, 2), a(3, "x")], 2)).toBe("append (ideal)");
	});

	it("sums reusable tokens and the tokens re-sent after each cause", () => {
		const rows: TurnComposition[] = [
			{ turn: 1, tokens: 100 } as TurnComposition,
			{ turn: 2, tokens: 200, stableTokens: 150, breakCause: "trailing state (ideal)" } as TurnComposition,
			{ turn: 3, tokens: 300, stableTokens: 100, breakCause: "narration trimmed" } as TurnComposition,
		];
		const s = prefixStability(rows);
		expect(s).toMatchObject({ total: 500, stable: 250 });
		expect(s.causes[0]).toEqual({ cause: "narration trimmed", turns: 1, resent: 200 });
	});
});
