/** nemotron adv-focus-r32 (29 of 36): 300k tokens on a line that must not print without the rule that says so, 250k on an
 *  if/else chain without a last `else`, and a summary on stderr that read as met. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextMoveLine, noBranchFor, regressionMove, sameFailureMove, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { preferredUpstream, UpstreamPin } from "../../src/harness/adapters/openai/upstreamPin";
import { parseCompletionCheck, type SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { byStream, runCheckOutcome } from "../../src/harness/tools/completionChecks";
import { shellExec } from "../../src/harness/tools/exec";
import { runJavaCheck } from "../../src/languages/java/javaCheck";

const SUMMARY = "Processed 7 repos, total size 2.01 GB";
const RUN = "java -cp target/classes com.x.Main";
const run = (o: object) => ({ kind: "run" as const, command: `${RUN} a.csv`, expect: [] as string[], ...o });

describe("stdout and stderr are told apart", () => {
	const summary = run({ expect: [SUMMARY], stdout: [SUMMARY] });
	it("a summary printed with System.err does not pass", () => {
		const r = runCheckOutcome(summary, true, `row\n${SUMMARY}`, 0, SUMMARY);
		expect(r).toEqual({ ok: false, reason: `printed on stderr, and it belongs on stdout: "${SUMMARY}"` });
		expect(runCheckOutcome(summary, true, `row\n${SUMMARY}\nbad row`, 0, "bad row").ok).toBe(true);
	});
	it("nothing is said when the streams are not known, or the command joins them", () => {
		expect(runCheckOutcome(summary, true, `row\n${SUMMARY}`, 0).ok).toBe(true);
		expect(runCheckOutcome({ ...summary, command: `${RUN} a.csv 2>&1 | cat` }, true, `row\n${SUMMARY}`, 0, SUMMARY).ok).toBe(true);
		expect(byStream(`${RUN} a.csv 2>&1`, "a\nb", "b")).toEqual({ stdout: ["a"], stderr: ["b"] });
	});
	it("a message the request sends to stderr does not pass on stdout", () => {
		const check = run({ expect: ["bad"], message: { has: ["bad", "a.csv"], number: 3, stderr: true } });
		expect(runCheckOutcome(check, true, "a.csv line 3: bad", 0, "").reason).toBe('printed on stdout, and the request sends it to stderr: "a.csv line 3: bad"');
		expect(runCheckOutcome(check, true, "a.csv line 3: bad", 0, "a.csv line 3: bad").ok).toBe(true);
	});
	it("a line on both streams is on stdout", () => {
		expect(byStream(RUN, "x\ny\nx", "x")).toEqual({ stdout: ["x", "y"], stderr: ["x"] });
	});
	it("the shell keeps them, and the check survives the log", async () => {
		const v = await new CommandVerifier(shellExec(tmpdir())).check({ acceptance: { kind: "command", command: "echo out; echo err >&2" } } as never);
		expect(v).toMatchObject({ ok: true, stderr: "err" });
		expect(v.detail).toContain("out\nerr");
		const kept = { ...summary, message: { has: ["bad"], number: 3, stderr: true } };
		expect(parseCompletionCheck(JSON.parse(JSON.stringify(kept)), "c", true)).toEqual(kept);
	});
});

const MAIN = "src/main/java/com/x/Main.java";
const R1 = "Each path is chosen by extension: .csv uses a CSV reader, .xlsx the existing one. Any other extension is a clear error with non-zero exit.";
const R6 = 'A trailing summary line "Processed <N> repos, total size <human-readable>" counts only the printed rows (default format only).';
function log(...more: object[]) {
	let seq = 0;
	const task = { id: "t1", title: "All", acceptance: { kind: "none" }, dependsOn: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "Write Main.java", status: "pending", callIds: [] }], covers: ["r1", "r6"], checks: [run({ for: "r1", command: `${RUN} input.txt`, expect: ["txt"], exit: "nonzero", any: true }), run({ for: "r6", command: `${RUN} a.csv --format=csv`, expect: ["url,name"] })], runId: "run" };
	const events = [
		{ type: "user.input", text: "go" },
		{ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: R1, checks: [], protects: [] }, { id: "r6", text: R6, checks: [], protects: [] }] },
		{ type: "task.created", task },
		{ type: "task.updated", id: "t1", to: "in_progress" },
		{ type: "requirement.status", id: "r1", status: "met", reason: "ok" },
		{ type: "model.response", text: "", toolCalls: [{ callId: "w", name: "write_file", input: { path: MAIN, content: "class Main {}" } }] },
		{ type: "tool.requested", callId: "w", name: "write_file", input: { path: MAIN, content: "class Main {}" } },
		{ type: "tool.finished", callId: "w", name: "write_file", ok: true, output: `Overwrote ${MAIN}` },
		{ type: "harness.check", check: "build", command: "mvn -q test-compile", ok: true, output: "", files: [MAIN] },
		...more,
	].map((e) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent);
	const state = events.reduce(reduce, initialState());
	return { state, inputs: toolInputsByCallId(state) };
}

describe("a line that must not print", () => {
	const fails = [
		{ type: "check.result", taskId: "t1", check: 1, command: `${RUN} a.csv --format=csv`, ok: false, detail: `printed a line it should not: "${SUMMARY}"\nurl,name\n${SUMMARY}`, stderr: SUMMARY },
		{ type: "requirement.status", id: "r6", status: "unmet", reason: `\`${RUN} a.csv --format=csv\`: printed a line it should not: "${SUMMARY}"` },
	];
	it("comes with the requirement that says when it does, the run's options and the stream it came on (T26-T38)", () => {
		const { state, inputs } = log(...fails);
		const next = nextMoveLine(state, inputs, "run")!;
		expect(next).toContain(`r6 says when "${SUMMARY}" is printed: "A trailing summary line`);
		expect(next).toContain("(default format only)");
		expect(next).toContain("This run has `--format=csv`, so that line must not be printed in it, on either stream.");
		expect(next).toContain(`It printed on stdout: "url,name"; and on stderr: "${SUMMARY}".`);
	});
});

describe("a branch for everything else", () => {
	const source = (tail: string) => `package com.x;
class Main {
    public static void main(String[] args) {
        for (String arg : args) {
            String ext = arg.contains(".") ? arg.substring(arg.lastIndexOf('.')) : null;
            if (ext == null) {
                System.err.println("Error: unknown extension " + arg);
                System.exit(1);
            } else if (".xlsx".equals(ext)) {
                System.out.println("xlsx");
            } else if (".csv".equals(ext.toLowerCase())) {
                System.out.println("csv");
            }${tail}
        }
    }
}
`;
	const findings = async (text: string) => {
		const root = mkdtempSync(path.join(tmpdir(), "r32-"));
		mkdirSync(path.dirname(path.join(root, MAIN)), { recursive: true });
		writeFileSync(path.join(root, MAIN), text);
		return (await runJavaCheck(root, [MAIN]))!;
	};
	const silent = { type: "check.result", taskId: "t1", check: 0, command: `${RUN} input.txt`, ok: false, detail: "it prints no error saying what is wrong with the file (its name, its extension or the supported ones; any wording)\n" };
	it("its absence is found, with the lines and the texts", async () => {
		expect(await findings(source(""))).toEqual([{ path: MAIN, line: 6, kind: "no-else", name: "ext", members: [".xlsx", ".csv"], lines: [6, 13] }]);
		expect(await findings(source(' else { System.err.println("Error: " + ext); }'))).toEqual([]);
	}, 60_000);
	it("two conditions on different variables, or one text, are not such a chain", async () => {
		expect(await findings('class Main { void m(String a, String b) { if (a.equals("x")) { b = a; System.out.print(b); } else if (b.equals("y")) { System.out.print(1); } if (a.equals("z")) System.out.print(2); } }')).toEqual([]);
	}, 60_000);
	it("is named for the run whose input fits no branch, and the old lines are not asked for (T23-T47)", async () => {
		const found = { type: "java.findings", files: [MAIN], findings: await findings(source("")) };
		const { state, inputs } = log(found, silent, { type: "requirement.status", id: "r1", status: "unmet", reason: `\`${RUN} input.txt\`: it prints no error` });
		const next = nextMoveLine(state, inputs, "run")!;
		expect(next).toContain('In Main.java, the branches at lines 6-13 compare `ext` with ".xlsx" and ".csv", and there is no last `else`');
		expect(next).toContain("`input.txt` fits none of them");
		expect(next).not.toMatch(/took away|Put back/);
		expect(regressionMove(state, inputs)).toBeUndefined();
		// The task comes up again: the known failure leads, not the whole task afresh (T45-T47).
		const other = { id: "t2", title: "Tests", acceptance: { kind: "none" }, dependsOn: ["t1"], status: "pending", evidence: [], steps: [{ id: "s1", text: "Write MainTest.java", status: "pending", callIds: [] }], covers: ["r6"], runId: "run" };
		const back = log({ type: "task.created", task: other }, found, silent, { type: "task.updated", id: "t1", to: "pending" }, { type: "task.updated", id: "t1", to: "in_progress" }, { type: "requirement.status", id: "r1", status: "unmet", reason: "it prints no error" });
		expect(nextMoveLine(back.state, back.inputs, "run")!).toMatch(/t1, the task that is up now, is not done yet\.[\s\S]*Add a last `else` there/);
		// The same failure after more edits says it too, on the code as it is then (T23-T44 gave only "compare the output").
		const edit = (n: number) => [
			{ type: "model.response", text: "", toolCalls: [{ callId: `e${n}`, name: "write_file", input: { path: MAIN, content: `class Main { int n = ${n}; }` } }] },
			{ type: "tool.requested", callId: `e${n}`, name: "write_file", input: { path: MAIN, content: `class Main { int n = ${n}; }` } },
			{ type: "tool.finished", callId: `e${n}`, name: "write_file", ok: true, output: `Overwrote ${MAIN}` },
		];
		const again = log(silent, ...edit(1), ...edit(2), found, silent);
		const repeated = sameFailureMove(again.state, again.inputs)!;
		expect(repeated).toContain("the same check failed the same way after your last 2 edits");
		expect(repeated).toContain("Add a last `else` there");
		expect(repeated).not.toContain("Compare the actual output");
		// An input that has a branch is not explained by the missing one.
		expect(noBranchFor(state, inputs, { ...silent, command: `${RUN} a.csv` }, [])).toBe("");
	}, 60_000);
});

describe("one host from the first request", () => {
	it("nemotron starts on it, and goes to whichever answers when it fails", async () => {
		const pin = new UpstreamPin(true, preferredUpstream("nvidia/nemotron-3.5-lightning"));
		const sent: Array<Record<string, unknown>> = [];
		const post = async (b: Record<string, unknown>) => { sent.push(b); if ((b.provider as { order?: string[] } | undefined)?.order?.[0] === "CoreWeave") throw new Error("503"); return "ok"; };
		await pin.send({}, post);
		expect(sent.map((b) => b.provider)).toEqual([{ order: ["CoreWeave"], allow_fallbacks: false }, undefined]);
		pin.answered("CoreWeave");
		expect(pin.current).toBeUndefined();
		pin.answered("Fireworks");
		await pin.send({}, post);
		expect(sent.at(-1)!.provider).toEqual({ order: ["Fireworks"], allow_fallbacks: false });
		expect(preferredUpstream("qwen/qwen3")).toBeUndefined();
	});
});
