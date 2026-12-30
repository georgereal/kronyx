/** eval/replayScore.ts: the grading rules on real situations from nemotron adv-pkg-r40, and one log walked end to end. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FailureTrack, gradeCalls, gradeChecks, gradeEdits, gradeVoice, orders, plainResult, projectFor, render, repeatedBlocks, scoreEdits, scoreRun, type Report } from "../../eval/replayScore";
import { parseSessionEvent } from "../../src/harness/core/contracts";
import type { ModelPort, ModelResponse, SessionEvent, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import type { Message } from "../../src/harness/core/projections";
import { createFileTools } from "../../src/tools/fileTools";

type Range = { start_line: number; end_line: number; new_text: string };
const r40 = JSON.parse(readFileSync(path.join(__dirname, "fixtures/replayScore/r40.json"), "utf8")) as { before24: string; before27: string; end: string; edit24: Range; edit27: Range };
const attempt = (before: string, input: Range, accepted: boolean) => {
	const plain = plainResult(before, "replace_lines", input as never)!;
	return { id: "r@1", path: "A.java", before, plain, after: accepted ? plain : before, accepted, message: accepted ? "Replaced" : "tool error: refused" };
};
const verdict = (before: string, input: Range, accepted: boolean) => gradeEdits([attempt(before, input, accepted)]).then((s) => s.cases[0]!);

describe("edits", () => {
	it("allowing the two edits that repeated their neighbours fails; refusing them passes", async () => {
		expect(await verdict(r40.before24, r40.edit24, true)).toMatchObject({ pass: false, why: "allowed an edit that leaves a repeated block" });
		expect(await verdict(r40.before27, r40.edit27, true)).toMatchObject({ pass: false, why: "allowed an edit that breaks the file" });
		expect(await verdict(r40.before24, r40.edit24, false)).toMatchObject({ pass: true, why: "refused a harmful edit" });
		expect(await verdict(r40.before27, r40.edit27, false)).toMatchObject({ pass: true, why: "refused a harmful edit" });
	}, 60_000);

	it("refusing the edit that repairs a broken file fails", async () => {
		const lines = r40.end.split("\n");
		// Lines 91-98 without the stray `}` that closes main and the second loop header.
		const repair = { start_line: 91, end_line: 98, new_text: lines.slice(91, 97).join("\n") };
		expect(await verdict(r40.end, repair, false)).toMatchObject({ pass: false, why: "refused an edit that repairs the file" });
		expect(await verdict(r40.end, repair, true)).toMatchObject({ pass: true });
	}, 60_000);

	it("a repeat is a block with real text, not two closing braces", () => {
		expect(repeatedBlocks("    return rows;\n  }\n  return rows;\n}")).toEqual([]);
		expect(repeatedBlocks("    return rows;\n    return rows;")).toEqual(["return rows;"]);
		expect(repeatedBlocks("a() {\n  }\n}\n}\n")).toEqual([]);
		expect(repeatedBlocks("int count = 0;\nList<X> rows = x();\n\nint count = 0;\nList<X> rows = x();\n")).toEqual(["int count = 0;\nList<X> rows = x();"]);
	});
});

describe("calls", () => {
	const past = (input: unknown): Message[] => [{ kind: "assistant", text: "", toolCalls: [{ callId: "c1", name: "edit_file", input }], seq: 1 } as unknown as Message, { kind: "tool", callId: "c1", name: "edit_file", ok: true, output: "Edited", seq: 2 } as unknown as Message];
	const input = { path: "A.java", edits: [{ old_text: "a", new_text: "b" }] };
	const sent = new Map<string, unknown>([["c1", input]]);
	it("a call as it was sent passes; harness words in one, a missing argument or a lost result fail", () => {
		expect(gradeCalls("r@1", past(input), sent).pass).toBe(true);
		expect(gradeCalls("r@1", past({ path: "A.java", elided: "failed edit at seq 372" }), sent).pass).toBe(false);
		expect(gradeCalls("r@1", past({ path: "A.java" }), sent).pass).toBe(false);
		expect(gradeCalls("r@1", past(input).slice(0, 1), sent).pass).toBe(false);
		expect(gradeCalls("r@1", past(input).slice(1), sent).pass).toBe(false);
	});
});

describe("voice", () => {
	const call: Message = { kind: "assistant", text: "", toolCalls: [], seq: 1 } as never;
	const sys = (text: string, seq?: number): Message => ({ kind: "system", text, ...(seq ? { seq } : {}) }) as never;
	it("a second instruction beside Next fails (nemotron adv-pkg-r42: run mvn test, and change the code first)", () => {
		const c = gradeVoice("r@1", [call, sys("`mvn -q compile` passes, but your request names `mvn test`. Run `mvn test` now.", 2), sys("Next: change the code first.")], "Next: change the code first.");
		expect(c).toMatchObject({ pass: false, why: "instructions beside Next" });
		expect(c.detail).toContain("Run ‹code› now.");
	});
	it("facts beside Next pass, and so does what the model already answered", () => {
		expect(gradeVoice("r@1", [sys("Run `mvn test` now.", 1), call, sys("The build failed: line 9: ';' expected.", 2), sys("Task board:\n- t1 Add tests"), sys("Next: fix line 9.")], "Next: fix line 9.").pass).toBe(true);
	});
	it("quoted code is not an instruction", () => {
		expect(orders("The line is `run();` and it prints \"fix it\".")).toEqual([]);
		expect(orders("1 test fails.")).toEqual([]);
		expect(orders("Test the class directly.")).toHaveLength(1);
		expect(orders("That failed. Send the same new_text with start_line 3.")).toHaveLength(1);
	});
});

describe("loops", () => {
	const red = (line: number) => ({ type: "harness.check", check: "build", files: [], ok: false, output: `[ERROR] /w/A.java:[${line},9] cannot find symbol\n  symbol:   variable size\n  location: variable r of type Object` }) as unknown as SessionEvent;
	const run = (next: string[]) => { const t = new FailureTrack(); return next.map((n, i) => (t.event(red(10 + i)), t.request(`r@${i}`, n)?.pass)); };
	it("graded from the third build with the same failure: only a new instruction passes, a new counter does not", () => {
		expect(run(["Next: fix line 10", "Next: fix line 11", "Next: fix line 12", "Next: rebuild the file whole"])).toEqual([undefined, undefined, false, true]);
	});
	it("a request with no build since the last is not a new round", () => {
		const t = new FailureTrack();
		for (let i = 0; i < 3; i++) { t.event(red(5)); t.request("a", "Next: x"); }
		expect(t.request("b", "Next: x")).toBeUndefined();
	});
});

describe("checks", () => {
	const state = (tasks: object[]) => ({ ledger: { tasks: Object.fromEntries(tasks.map((t, i) => [i, t])) }, requirements: { keyed: true, items: [{ id: "r1", text: "reads csv" }, { id: "r2", text: "reports duplicates" }, { id: "r7", text: "mvn test passes" }], status: {} } }) as never;
	it("one task for everything shares its checks; a misspelt class is named", () => {
		const cs = gradeChecks("r", state([{ covers: ["r1", "r2"], checks: [{ kind: "run", command: "java -cp x com.t.Estimater a.csv", expect: [] }] }]), "class Estimator");
		expect(cs.map((c) => [c.id, c.pass])).toEqual([["r@r1", false], ["r@r2", false], ["r@class:Estimater", false]]);
	});
	it("a check per requirement passes", () => {
		expect(gradeChecks("r", state(["r1", "r2"].map((r) => ({ covers: [r], checks: [{ kind: "run", command: "java com.t.Estimator a.csv", expect: [] }] }))), "com.t.Estimator").every((c) => c.pass)).toBe(true);
	});
	it("a check made for one requirement is its own, on a task that covers several", () => {
		const cs = gradeChecks("r", state([{ covers: ["r1", "r2"], checks: [{ kind: "run", command: "java com.t.Estimator a.csv", expect: [] }, { kind: "run", command: "java com.t.Estimator b.csv", expect: [], for: "r2" }] }]), "com.t.Estimator");
		expect(cs.map((c) => [c.id, c.pass])).toEqual([["r@r1", false], ["r@r2", true], ["r@class:Estimator", true]]);
	});
	it("the replay gets the scenario's input files, and only for a run of that project", () => {
		const repo = mkdtempSync(path.join(tmpdir(), "kronyx-project-"));
		writeFileSync(path.join(repo, "pom.xml"), "<project/>");
		const made = new Map<string, string>();
		expect(projectFor("Add a multiply function", repo, made)).toBeUndefined();
		expect(projectFor("Extend ThreadEstimator", undefined, made)).toBeUndefined();
		const copy = projectFor("Extend ThreadEstimator: run it on repos.csv, repos_dupes.csv", repo, made)!;
		expect(readFileSync(path.join(copy, "repos_dupes.csv"), "utf8")).toContain("not-a-size");
		expect(projectFor("Extend ThreadEstimator: repos_dupes.csv again", repo, made)).toBe(copy);
		expect(copy).not.toBe(repo);
	});
});

describe("a log walked end to end", () => {
	it("grades today's answer to each recorded edit, and the command writes its report", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-replay-score-ws-"));
		const file = "src/main/java/A.java";
		const good = "public class A {\n    static int total(int a) {\n        int count = a + 1;\n        return count;\n    }\n}\n";
		const real = new Map(createFileTools({ root } as never).map((t) => [t.name, t as unknown as { execute(i: unknown, c: unknown): Promise<unknown> }]));
		const tools: ToolPort = {
			specs: () => ["write_file", "replace_lines", "edit_file"].map((name) => ({ name, description: "", inputSchema: {} })),
			execute: async (name, input) => {
				try { return { ok: true, output: String(await real.get(name)!.execute(input, {})) }; } catch (err) { return { ok: false, output: `tool error: ${(err as Error).message}` }; }
			},
		};
		const script: ToolCall[][] = [
			[{ callId: "w", name: "write_file", input: { path: file, content: good } }],
			[{ callId: "e", name: "edit_file", input: { path: file, edits: [{ old_text: "a + 1", new_text: "a + 2" }] } }],
			[{ callId: "x", name: "replace_lines", input: { path: file, start_line: 5, end_line: 5, new_text: "    }}" } }],
		];
		const model: ModelPort = { async complete(): Promise<ModelResponse> { const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true, behavior: { ...defaultBehavior(), planner: { plan: async () => ({ tasks: [], continueIds: [] }) } } }).run("Fix A.");
		const events = (await log.read()) as SessionEvent[];
		const snapshots = events.flatMap((e) => e.type === "tool.finished" && e.editBase ? [e.editBase] : []);
		expect(snapshots).toHaveLength(2);
		expect(snapshots[0]).toMatchObject({ path: file, hash: expect.any(String) });
		expect(snapshots[0]).not.toHaveProperty("content");
		expect(snapshots[1]).toMatchObject({ path: file, content: good.replace("a + 1", "a + 2") });
		expect(JSON.stringify(events.filter((e) => e.type === "model.request"))).not.toContain("editBase");
		const s = await scoreRun("m/r", events.map((e) => parseSessionEvent(JSON.parse(JSON.stringify(e)))));
		expect(s.sent[0]?.before).toBe(good);
		expect(s.sent.map((e) => e.source)).toEqual(["pre-edit snapshot", "pre-edit snapshot"]);
		const edits = await scoreEdits(s.sent);
		expect(edits.cases.map((c) => c.why)).toEqual(["allowed a sound edit", "refused a harmful edit"]);
		expect(s.cases.filter((c) => c.rule === "voice").length).toBeGreaterThanOrEqual(3);

		const home = mkdtempSync(path.join(tmpdir(), "kronyx-replay-score-cli-"));
		mkdirSync(path.join(home, "results/ide-matrix/m/r"), { recursive: true });
		writeFileSync(path.join(home, "results/ide-matrix/m/r/session.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
		const repo = path.resolve(__dirname, "../..");
		const out = execFileSync(process.execPath, [path.join(repo, "scripts/replay-score.mjs"), `--results=${path.join(home, "results/ide-matrix")}`, `--out=${path.join(home, "score")}`, "--all", "--save"], { cwd: repo, encoding: "utf8" });
		expect(out).toMatch(/\| edits \| 100% \| 2\/2 \|/);
		expect(readFileSync(path.join(home, "score/report.md"), "utf8")).toContain("# Examples");
	}, 120_000);

	it("a case that passed in the baseline and fails now is listed", () => {
		const rep = (pass: boolean): Report => ({ at: "2026-12-26T00:00:00Z", logs: 1, skipped: [], ungraded: {}, cases: [{ id: "r@1", rule: "edits", pass, why: "x" }] });
		expect(render(rep(false), rep(true))).toContain("BROKEN edits r@1");
	});
});
