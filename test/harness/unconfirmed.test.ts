/** A requirement nobody confirmed is not met: it holds no run, and it is said to the model and to the user as what it is. */
import { describe, expect, it } from "vitest";
import { finishMove, triedAt } from "../../src/context/adapters/harnessProjection";
import type { HarnessState } from "../../src/harness/core/projections";
import { isSettled } from "../../src/harness/tools/requirements";
import { plan, play, STACKS, write } from "./play";

describe("a requirement that is not confirmed", () => {
	it("is settled, and the last message names it with its reason", () => {
		expect((["open", "unmet", "met", "unconfirmed"] as const).map(isSettled)).toEqual([false, false, true, true]);
		const state = (status: string, reason: string) => ({ requirements: { items: [{ id: "r1", text: "All exporters use Pricing." }, { id: "done", text: "tests pass" }], status: { r1: { status, reason, seq: 1 }, done: { status, reason: "waits", seq: 1 } } } }) as unknown as HarnessState;
		const open = finishMove(state("unconfirmed", "the tests pass, but `TextExport.java` does not have `Pricing`"));
		expect(open).toContain("No check and no test confirms this yet:\n- r1 \"All exporters use Pricing.\": `TextExport.java` does not have `Pricing`");
		expect(open).toContain("tell the user that in plain words");
		expect(open).not.toContain("Every requirement is shown met");
		expect(finishMove(state("met", "the tests pass"))).toContain("Every requirement is shown met");
	});
	it.each(STACKS.map((s) => [s.name, s] as const))("%s: a general done ends the question and confirms nothing; the requirement's own word does", async (_, s) => {
		const ask = `1. Write \`span\` in ${s.code}; it must work for zero, and for large values.\nDone means: \`${s.command}\` passes.`;
		const ends = async (word: string) => {
			const r = await play(s, [plan(s), write(s.code, s.good), write(s.test, s.tests), { text: word }, { text: word }, { text: word }, { text: word }], () => ({ ok: true, detail: "passed\n# tests 2\n# pass 2\n# fail 0" }), 14, ask);
			return r.met;
		};
		expect((await ends("The change is made and the tests pass."))!.status).not.toBe("met");
		expect((await ends("r1 is right: zero and large values are both handled. DONE r1"))!.status).toBe("met");
	}, 60_000);
});

describe("tries at one error", () => {
	const w = (seq: number, path: string) => ({ seq, path });
	it("are edits of its file or of one edited before; a further file of the change is none", () => {
		const writes = [w(1, "src/A.java"), w(3, "src/B.java"), w(5, "src/A.java")];
		expect(triedAt(writes, 2, 4, "src/A.java")).toBe(false);
		expect(triedAt(writes, 4, 6, "src/C.java")).toBe(true);
		expect(triedAt(writes, 2, 4, "src/B.java")).toBe(true);
		expect(triedAt(writes, 6, 8, "src/C.java")).toBe(true);
	});
});
