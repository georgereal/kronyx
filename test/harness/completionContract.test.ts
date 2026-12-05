import { describe, expect, it } from "vitest";
import { withCompletionContract, type Gate } from "../../src/harness/report/gates";

const run = (pass: boolean): Gate => ({ name: "run completes", pass, kind: "model", detail: "status" });
const work = (name: string, pass: boolean): Gate => ({ name, pass, kind: "model" });

describe("completion contract (run completes only when its work does)", () => {
	it("passes when the loop completed and every work gate passed", () => {
		const out = withCompletionContract([run(true), work("project compiles after the run", true)], "completed");
		expect(out.find((g) => g.name === "run completes")?.pass).toBe(true);
	});

	it("fails a completed loop whose build is broken (solar fix-then-run)", () => {
		const out = withCompletionContract([run(true), work("project compiles after the run", false)], "completed");
		const g = out.find((g) => g.name === "run completes");
		expect(g?.pass).toBe(false);
		expect(g?.detail).toMatch(/project compiles/);
	});

	it("fails a completed loop whose non-superseded board is not green", () => {
		const out = withCompletionContract([run(true), work("non-superseded board is green", false)], "completed");
		expect(out.find((g) => g.name === "run completes")?.pass).toBe(false);
	});

	it("leaves a non-completed status failing", () => {
		const out = withCompletionContract([run(false), work("project compiles after the run", true)], "paused");
		expect(out.find((g) => g.name === "run completes")?.pass).toBe(false);
	});
});
