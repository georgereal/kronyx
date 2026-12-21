import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { boardOf } from "../../src/harness/core/runner";

const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "" }) };
const model: ModelPort = { complete: async () => ({ text: "ok", toolCalls: [] }) };

describe("harness controls (step 7)", () => {
	it("clearing context empties what the model sees on replay, and keeps the log", async () => {
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools });
		await loop.run("first task");
		expect(loop.projection.messages.length).toBeGreaterThan(0);
		await log.append({ type: "context.cleared", runId: "r" });
		const replayed = project(await log.read());
		expect(replayed.messages).toEqual([]);
		expect((await log.read()).some((e) => e.type === "user.input")).toBe(true);
	});

	it("compact now is refused when no run is active", () => {
		const loop = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model, tools });
		expect(loop.requestCompact()).toBe(false);
	});
});

describe("task board (step 8)", () => {
	it("snapshots tasks in creation order with their steps", async () => {
		const log = new MemoryEventLog(() => 1);
		let turn = 0;
		const scripted: ModelPort = {
			complete: async () => {
				turn++;
				return turn === 1
					? { text: "", toolCalls: [{ callId: "c", name: "task_create", input: { id: "a", title: "Parser", acceptance: { kind: "command", command: "npm test" }, steps: [{ id: "s1", text: "write it" }] } }] }
					: { text: "", toolCalls: [] };
			},
		};
		const loop = new HarnessLoop({ runId: "r", log, model: scripted, tools });
		await loop.run("x");
		// No verifier exists here, so acceptance can never pass; unfinished work
		// remains open rather than being laundered into a completed blocked run.
		expect(boardOf(loop.projection)).toEqual([
			{ id: "a", title: "Parser", status: "in_progress", steps: [{ id: "s1", text: "write it", status: "in_progress", callIds: [] }] },
		]);
	});
});

describe("identical write calls (R8): identity is the full input against the same file state", () => {
	const rec = (fingerprint: string, extra: Record<string, unknown> = {}, i = 0) => ({ fingerprint, resultHash: "h", callId: `c${i}`, ...extra });
	const X = 'edit_file:{"edits":[{"new_text":"A"}],"path":"src/A.java"}';
	const Y = 'edit_file:{"edits":[{"new_text":"B"}],"path":"src/A.java"}';

	it("the same edit re-sent after a DIFFERENT landed edit to that file is not a repeat", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const history = [rec(X, {}, 0), rec(X, {}, 1), rec(Y, {}, 2)];
		expect(detect(history, X, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});

	it("a different edit that FAILED changed nothing, so the identical write still repeats", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const history = [rec(X, {}, 0), rec(Y, { failSig: "no match" }, 1), rec(X, {}, 2), rec(X, {}, 3)];
		expect(detect(history, X, DEFAULT_LOOP_DETECTOR)).toBe("repeat");
	});

	it("identical writes with nothing landed in between repeat", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		expect(detect([rec(X, {}, 0), rec(X, {}, 1)], X, DEFAULT_LOOP_DETECTOR)).toBe("repeat");
	});

	it("a write to a DIFFERENT file does not reset the repeat", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const other = 'edit_file:{"edits":[{"new_text":"B"}],"path":"src/Other.java"}';
		expect(detect([rec(X, {}, 0), rec(X, {}, 1), rec(other, {}, 2)], X, DEFAULT_LOOP_DETECTOR)).toBe("repeat");
	});
});

describe("intervening writes reset command-repeat detection", () => {
	it("re-running a test command after edits is iteration, not a repeat", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const cmd = "run_command:mvn clean test";
		const write = "edit_file:src/Foo.java";
		// 4 identical command fingerprints but writes intervened — no repeat verdict.
		const history = [
			{ fingerprint: cmd }, { fingerprint: write }, { fingerprint: cmd },
			{ fingerprint: write }, { fingerprint: cmd }, { fingerprint: write }, { fingerprint: cmd },
		].map((r, i) => ({ ...r, resultHash: "h", callId: `c${i}` }));
		expect(detect(history, cmd, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});

	it("the same command with no intervening writes still repeats", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const cmd = "run_command:mvn clean test";
		const history = [{ fingerprint: cmd, resultHash: "h" }, { fingerprint: cmd, resultHash: "h" }, { fingerprint: cmd, resultHash: "h" }].map((r, i) => ({ ...r, callId: `c${i}` }));
		expect(detect(history, cmd, DEFAULT_LOOP_DETECTOR)).toBe("repeat");
	});

	it("a read after an edit to the same file is not a repeat (ThreadEstimator run: edit then re-read flagged)", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const read = `read_file:{"path":"src/ExcelReader.java"}`;
		const edit = `file_editor:{"command":"str_replace","path":"src/ExcelReader.java"}`;
		const history = [
			{ fingerprint: read, resultHash: "h1" }, { fingerprint: read, resultHash: "h1" },
			{ fingerprint: edit, resultHash: "e" },
		].map((r, i) => ({ ...r, callId: `c${i}` }));
		expect(detect(history, read, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});

	it("an edit to a different file does not clear the re-read count", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const read = `read_file:{"path":"src/ExcelReader.java"}`;
		const other = `file_editor:{"command":"str_replace","path":"src/Config.java"}`;
		const history = [
			{ fingerprint: read, resultHash: "h1" }, { fingerprint: read, resultHash: "h1" }, { fingerprint: other, resultHash: "e" },
		].map((r, i) => ({ ...r, callId: `c${i}` }));
		expect(detect(history, read, DEFAULT_LOOP_DETECTOR)).toBe("repeat");
	});

	it("write loops themselves are still detected — writes don't reset write fingerprints", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const w = "write_file:scratch/x.txt";
		const history = [{ fingerprint: w, resultHash: "h" }, { fingerprint: w, resultHash: "h" }, { fingerprint: w, resultHash: "h" }].map((r, i) => ({ ...r, callId: `c${i}` }));
		expect(detect(history, w, DEFAULT_LOOP_DETECTOR)).toBe("repeat");
	});
});

describe("file-reread detection (the inkling production loop shape)", () => {
	const rec = (fingerprint: string, i: number) => ({ fingerprint, resultHash: `h${i}`, callId: `c${i}` });

	it("repeated reads of the same file across cat/sed/read_file with drifting ranges are a loop", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const f = "src/main/java/com/threadestimator/ThreadEstimatorService.java";
		// The exact shape from the inkling production run: never identical commands,
		// so exact-fingerprint repeat is blind — but the same file 5+ times.
		const history = [
			`read_file:{"end_line":120,"path":"${f}"}`,
			`run_command:cat -n ${f}`,
			`run_command:sed '1,40p' ${f} -n`,
			`run_command:sed '14,88p' ${f} -n`,
			`run_command:cat ${f}`,
		].map((fp, i) => rec(fp, i));
		const next = `run_command:sed '44,88p' ${f} -n`;
		expect(detect(history, next, DEFAULT_LOOP_DETECTOR)).toBe("repeat");
	});

	it("progressive reading is protected by volume, and writes to the file reset the count", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const f = "src/Big.java";
		// Only 3 reads — under the looser threshold, no verdict.
		const few = [`run_command:cat ${f}`, `run_command:sed '1,100p' ${f} -n`, `run_command:sed '100,200p' ${f} -n`].map((fp, i) => rec(fp, i));
		expect(detect(few, `run_command:sed '200,300p' ${f} -n`, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
		// 5 reads but a write to the file intervened — re-reading after editing is verification.
		const withWrite = [
			`run_command:cat ${f}`, `run_command:cat ${f}`, `run_command:cat ${f}`,
			`file_editor:{"command":"str_replace","path":"${f}"}`,
			`run_command:cat ${f}`,
		].map((fp, i) => rec(fp, i));
		expect(detect(withWrite, `run_command:cat ${f}`, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});

	it("compound commands with echo separators still resolve their read target", async () => {
		const { readTargetOf } = await import("../../src/harness/defaults/loopControl");
		expect(readTargetOf("run_command:cat src/Config.java ; echo X ; cat src/Other.java")).toBeUndefined(); // two different files — not a single-file read
		expect(readTargetOf("run_command:cat src/A.java ; echo == ; sed '1,40p' src/A.java -n")).toBe("src/A.java");
		expect(readTargetOf("run_command:git status ; git diff --stat")).toBeUndefined();
		expect(readTargetOf('read_file:{"path":"src/A.java"}')).toBe("src/A.java");
	});

	it("repeat prescriptions distinguish exact repeats from same-target rereads", async () => {
		const { prescriptionFor } = await import("../../src/harness/defaults/loopControl");
		expect(prescriptionFor("repeat", "file_editor", true)).toContain("exact call");
		expect(prescriptionFor("repeat", "file_editor", false)).toContain("different read tools, commands, or ranges");
		expect(prescriptionFor("repeat", "file_editor", false)).not.toContain("exact call");
	});

	it("recovery tools are exempt: recall_context and log_slice never verdict as repeats", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		// The production bug: inkling recalled compressed content exactly as the
		// system prompt teaches, and loop control blocked the third recall as a
		// "repeat" — pushing it back to cat/sed re-reads. Recovery is never a loop.
		const recall = 'recall_context:{"toolCallId":"abc123"}';
		const history = [recall, recall, recall].map((fp, i) => rec(fp, i));
		expect(detect(history, recall, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
		const slice = 'log_slice:{"from":100,"to":200}';
		const h2 = [slice, slice, slice].map((fp, i) => rec(fp, i));
		expect(detect(h2, slice, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});
});

describe("shell-write tracking (the inkling sed -i gap)", () => {
	const rec = (fingerprint: string, i: number) => ({ fingerprint, resultHash: `h${i}`, callId: `c${i}` });

	it("shellWriteTargets: unambiguous writes extracted, noise excluded", async () => {
		const { shellWriteTargets } = await import("../../src/harness/core/canonical");
		expect(shellWriteTargets("sed -i 's/a/b/' src/Foo.java")).toEqual(["src/Foo.java"]);
		expect(shellWriteTargets("cat src/A.java > src/B.java")).toEqual(["src/B.java"]);
		expect(shellWriteTargets("cp src/A.java src/B.java")).toEqual(["src/B.java"]);
		expect(shellWriteTargets("cat > src/New.java")).toEqual(["src/New.java"]);
		// negative controls — every write-shaped command in the real inkling log targeted /tmp
		expect(shellWriteTargets("sed -n '1,60p' src/C.java > /tmp/cfg.txt")).toEqual([]);
		expect(shellWriteTargets("mkdir -p /tmp/tr && cp src/A.java /tmp/tr/")).toEqual([]);
		expect(shellWriteTargets("grep -rn x . > /tmp/out")).toEqual([]);
		expect(shellWriteTargets("mvn test")).toEqual([]);
		expect(shellWriteTargets("sed -n '1,40p' src/Foo.java")).toEqual([]);
	});

	it("edit via sed -i then re-reads is verification, not a loop — shell writes reset the reread counter", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const f = "src/Foo.java";
		const history = [
			`run_command:cat ${f}`, `run_command:cat ${f}`, `run_command:cat ${f}`, `run_command:cat ${f}`,
			`run_command:sed -i s/a/b/ ${f}`,  // the shell edit — must reset
			`run_command:cat ${f}`,
		].map((fp, i) => rec(fp, i));
		expect(detect(history, `run_command:cat ${f}`, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});

	it("re-running a test command after a shell edit is iteration, not a repeat", async () => {
		const { detect } = await import("../../src/harness/defaults/loopControl");
		const { DEFAULT_LOOP_DETECTOR } = await import("../../src/harness/core/contracts");
		const cmd = "run_command:mvn clean test";
		const edit = "run_command:sed -i s/a/b/ src/Foo.java";
		const history = [
			{ fingerprint: cmd }, { fingerprint: edit }, { fingerprint: cmd },
			{ fingerprint: edit }, { fingerprint: cmd }, { fingerprint: edit }, { fingerprint: cmd },
		].map((r, i) => ({ ...r, resultHash: "h", callId: `c${i}` }));
		expect(detect(history, cmd, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});
});

describe("strike escalation is alternation-proof (the 1c46484f meta-loop)", () => {
	it("flagged/clean alternation still escalates — jitter no longer launders the ladder", async () => {
		const { project } = await import("../../src/harness/core/projections");
		const { MemoryEventLog } = await import("../../src/harness/core/eventLog");
		// The exact production pattern: every flagged call separated by one clean
		// call pinned the ladder at warn for hundreds of turns. Now: warn(+1),
		// none(no decay — previous verdict was flagged), warn(+1) → strikes 2 → block.
		const log = new MemoryEventLog(() => 1);
		let seq = 0;
		for (const e of [
			{ type: "loop.verdict", level: "warn", fingerprint: "a" },
			{ type: "loop.verdict", level: "none", fingerprint: "b" },
			{ type: "loop.verdict", level: "warn", fingerprint: "a" },
			{ type: "loop.verdict", level: "none", fingerprint: "b" },
			{ type: "loop.verdict", level: "block", fingerprint: "a" },
		]) {
			seq++;
			await log.append({ ...e, seq, runId: "r" } as never);
		}
		const state = project(await log.read());
		expect(state.strikes).toBe(3);
	});

	it("genuine recovery still decays — consecutive clean calls erode strikes", async () => {
		const { project } = await import("../../src/harness/core/projections");
		const { MemoryEventLog } = await import("../../src/harness/core/eventLog");
		const log = new MemoryEventLog(() => 1);
		let seq = 0;
		for (const e of [
			{ type: "loop.verdict", level: "warn", fingerprint: "a" },
			{ type: "loop.verdict", level: "warn", fingerprint: "a" },
			{ type: "loop.verdict", level: "none", fingerprint: "b" },
			{ type: "loop.verdict", level: "none", fingerprint: "c" },
			{ type: "loop.verdict", level: "none", fingerprint: "d" },
		]) {
			seq++;
			await log.append({ ...e, seq, runId: "r" } as never);
		}
		const state = project(await log.read());
		expect(state.strikes).toBe(0);
	});
});
