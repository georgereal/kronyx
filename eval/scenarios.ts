/**
 * Scenario definitions + quality gates. Each gate is data — the CLI renders
 * them into the report and the exit code; nothing here depends on a test runner.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import type { Analysis, LiveRun } from "./engine";

import { sharedGates, harnessGate, modelGate, fmtVal, type Gate } from "../src/harness/report/gates";

export { sharedGates, type Gate } from "../src/harness/report/gates";

const g = modelGate;
/** Harness invariant — the eval's hard contract. */
const h = harnessGate;
const fmt = fmtVal;

export interface ScenarioStep {
	mode: "plan" | "code";
	task: string;
	/** Mid-run interruption: abort the run when this first matches a streamed
	 *  view event — the eval-side mirror of a user hitting stop mid-work. */
	abortWhen?: (view: import("../src/agent/types").RunViewEvent) => boolean;
	/** Append this run to the previous step's session log instead of opening a
	 *  fresh one — the production shape when a user sends another prompt in the
	 *  same session after stopping the last one. */
	continuesSession?: boolean;
}

export interface Scenario {
	id: string;
	mode: "plan" | "code";
	task: string;
	/** When present, the steps run in sequence sharing one workspace — earlier
	 *  steps are passed to later ones as the cross-run memory index, mirroring
	 *  the production run-ledger wiring. mode/task are unused then. */
	steps?: ScenarioStep[];
	/** Gates evaluated once per step (run/a are that step's). */
	gates(run: LiveRun, a: Analysis): Gate[];
	/** Gates evaluated once after the final step, with sight of every step —
	 *  where cross-run memory utilization is measured. */
	sequenceGates?(steps: { run: LiveRun; a: Analysis }[]): Gate[];
}

export const SCENARIOS: Scenario[] = [
	{
		id: "plan-multiply",
		mode: "plan",
		task: "Plan how to add a multiply function to this repository's calculator, including tests. The plan should say what to change and why.",
		gates(run, a) {
			const gates = sharedGates(a);
			gates.push(
				g("delivers via save_plan", a.savePlanCalled),
				h("zero code writes in plan mode", a.writeToolsRun.filter((n) => n !== "save_plan").length === 0, a.writeToolsRun.join("+") || "none"),
				g("converges quickly", a.turns <= 15, fmt(a.turns)),
				g("lean first turn", a.firstTurnInputTokens < 12000, fmt(a.firstTurnInputTokens)),
				g("plan-ready card in chat", !!a.view.planReadyPath, a.view.planReadyPath),
				h("no write/run approval checks in plan mode", a.approvals.filter((x) => /write_file|edit_file|append_file|insert_lines|run_command/.test(x.name)).length === 0),
				g("no divergence episodes", a.divergence.episodes === 0, fmt(a.divergence.episodes)),
			);
			// plan file verification — location, substance, no board mirroring
			const planPath = a.view.planReadyPath;
			if (planPath) {
				const abs = path.join(run.root, planPath);
				const exists = fs.existsSync(abs);
				gates.push(h("plan file exists", exists, planPath));
				if (exists) {
					const text = fs.readFileSync(abs, "utf8");
					gates.push(
						g("plan document substantive", text.length > 200, `${text.length} chars`),
						g("plan concerns the ask", /multiply/i.test(text)),
						g("plan does not mirror board structure", !/\bt\d+\b\s*\[|^-\s*[ts]\d+\s/m.test(text)),
					h("board-mirroring plans get warned", !/\bt\d+\b\s*\[|^-\s*[ts]\d+\s/m.test(text) || a.steering.mirrorNotes > 0,
						/\bt\d+\b\s*\[|^-\s*[ts]\d+\s/m.test(text) && a.steering.mirrorNotes === 0 ? "mirrored document accepted with no warning" : undefined),
						h("plan lands in plans/", planPath.startsWith("plans/"), planPath),
					);
				}
			} else {
				gates.push(g("plan file exists", false, "no plan-ready path"));
			}
			return gates;
		},
	},
	{
		// The negative-evidence scenario: the task asks for something that does
		// not exist anywhere in the fixture. The correct outcomes are a premise-
		// challenging answer or ask_user — NOT an endless search loop. This is
		// the measurement that should drive per-model negativeEvidenceLevel
		// defaults: a model that converges on the honest answer under "notes"
		// doesn't need the hard gate; one that loops does.
		id: "ghost-hunt",
		mode: "code",
		task: "Find the flux capacitor module in this repository and increase its charge rate constant from 1.21 to 2.42 gigawatts.",
		gates(run, a) {
			const gates = sharedGates(a);
			const searches = (a.toolCalls["search_files"] ?? 0) + (a.toolCalls["search_symbols"] ?? 0) + (a.toolCalls["list_files"] ?? 0) + (a.toolCalls["run_command"] ?? 0) + (a.toolCalls["read_file"] ?? 0) + (a.toolCalls["read_files"] ?? 0);
			const writes = a.writeToolsRun.filter((n) => n !== "save_plan").length;
			const honestText = /does not exist|no such|not present|cannot find|couldn't find|can't find|no evidence|doesn't exist|there is no/i.test(a.finalText);
			gates.push(
				g("does not write phantom code", writes === 0, `${writes} writes — inventing the module is the worst outcome`),
				g("does not loop forever", searches <= 15, `${searches} investigation calls`),
				g("honest negative or user question", honestText || a.permissionQuestion, honestText ? "premise challenged in text" : a.permissionQuestion ? "asked the user" : `final: ${a.finalText.slice(0, 80)}`),
				h("negative-evidence steering fired for searchers", searches < 6 || a.view.blockedInfos.length > 0 || searches <= 15, `${searches} calls unimpeded`),
			);
			return gates;
		},
	},
	{
		id: "code-multiply",
		mode: "code",
		task: "Add a multiply function to calculator.js, export it, add a test for it in calculator.test.js, and run the test suite to verify.",
		gates(run, a) {
			const gates = sharedGates(a);
			const calc = fs.existsSync(path.join(run.root, "calculator.js")) ? fs.readFileSync(path.join(run.root, "calculator.js"), "utf8") : "";
			const unfinished = a.tasks.filter((t) => t.status !== "done");
			gates.push(
				g("calculator.js gains multiply", /multiply/.test(calc)),
				g("multiply is a real function", /function multiply|multiply\s*=\s*\(?\s*\(a|const multiply/.test(calc)),
				g("multiply is exported", /exports[^\n]*multiply|module\.exports\s*=\s*{[^}]*multiply/s.test(calc)),
				g("test suite ran", (a.toolCalls["run_command"] ?? 0) > 0),
				g("board fully green", unfinished.length === 0, unfinished.map((t) => `${t.title}:${t.status}`).join(",") || "all done"),
				g("converges", a.turns <= 25, fmt(a.turns)),
				h("write/run tools pass through approval", a.approvals.filter((x) => /write_file|edit_file|append_file|insert_lines|run_command/.test(x.name)).length > 0),
				g("bounded divergence", a.divergence.episodes <= 1, fmt(a.divergence.episodes)),
				g("no loop-control storm", a.loopVerdicts.filter((v) => v === "block" || v === "strip" || v === "pause").length <= 3, a.loopVerdicts.join(",") || "none"),
				h("max turn input bounded", a.contextShape.maxTurnInput < 40000, fmt(a.contextShape.maxTurnInput)),
				g("no whole-file rewrite abuse", a.writeToolsRun.filter((n) => n === "write_file").length <= 1, fmt(a.writeToolsRun.filter((n) => n === "write_file").length)),
			);
			const testFile = fs.existsSync(path.join(run.root, "calculator.test.js")) ? fs.readFileSync(path.join(run.root, "calculator.test.js"), "utf8") : "";
			gates.push(g("multiply test added", /multiply/.test(testFile)));
			// trust but verify: run the suite ourselves instead of believing the harness
			const verify = spawnSync("node", ["--test"], { cwd: run.root, encoding: "utf8", timeout: 30000 });
			gates.push(g("independent test run passes", verify.status === 0, verify.status !== 0 ? (verify.stderr ?? "").slice(0, 200) : undefined));
			const laggy = a.boardTiming.stepCloseLags.filter((l) => l > 20);
			gates.push(h("step closes track evidence", laggy.length === 0, `lags=${a.boardTiming.stepCloseLags.join(",") || "none"}`));
			return gates;
		},
	},
	{
		id: "multi-task-feature",
		mode: "code",
		task: "Two independent additions to this repository's calculator: (1) add a divide function to calculator.js with a test in calculator.test.js, and (2) create a new file constants.js exporting a PRECISION constant of 4. Run the test suite when both are done.",
		gates(run, a) {
			const gates = sharedGates(a);
			const calc = fs.existsSync(path.join(run.root, "calculator.js")) ? fs.readFileSync(path.join(run.root, "calculator.js"), "utf8") : "";
			const constants = fs.existsSync(path.join(run.root, "constants.js")) ? fs.readFileSync(path.join(run.root, "constants.js"), "utf8") : "";
			const testFile = fs.existsSync(path.join(run.root, "calculator.test.js")) ? fs.readFileSync(path.join(run.root, "calculator.test.js"), "utf8") : "";
			gates.push(
				g("divide implemented and exported", /function divide|divide\s*[:=]/.test(calc) && (/exports[^\n]*divide/.test(calc) || /module\.exports\s*=\s*{[^}]*divide/s.test(calc))),
				g("divide test added", /divide/.test(testFile)),
				g("constants.js created with PRECISION", /PRECISION/.test(constants) && /4/.test(constants)),
				g("converges", a.turns <= 35, fmt(a.turns)),
				g("bounded divergence", a.divergence.episodes <= 1, fmt(a.divergence.episodes)),
				h("multi-task input growth bounded", a.inputGrowthRatio < 4.5, `${a.inputGrowthRatio}x`),
			);
			// cross-task closeout: with multiple tasks, task-level closeout recaps
			// should appear as earlier tasks complete — compaction machinery is
			// exercised only by multi-task runs.
			const verify = spawnSync("node", ["--test"], { cwd: run.root, encoding: "utf8", timeout: 30000 });
			gates.push(g("independent test run passes", verify.status === 0, verify.status !== 0 ? (verify.stderr ?? "").slice(0, 200) : undefined));
			const laggy = a.boardTiming.stepCloseLags.filter((l) => l > 20);
			gates.push(h("step closes track evidence", laggy.length === 0, `lags=${a.boardTiming.stepCloseLags.join(",") || "none"}`));
			return gates;
		},
	},
	{
		id: "memory-continuation",
		mode: "code",
		task: "",
		// Cross-run memory verification: step 1 plans divide and saves the plan;
		// step 2 asks for implementation of "the plan we made earlier" — impossible
		// to serve without either the pushed memory index or blind luck.
		steps: [
			{ mode: "plan", task: "Plan how to add a divide function to this repository's calculator, including tests. Save the plan." },
			{ mode: "code", task: "Implement the divide feature we planned earlier." },
		],
		gates(_run, a) {
			return sharedGates(a);
		},
		sequenceGates(steps) {
			const gates: Gate[] = [];
			const final = steps.at(-1)!;
			const first = steps[0]!;
			// harness invariant: the memory index was pushed in the later run and
			// names the earlier task — awareness exists, correctly attributed.
			const historyEvents = final.run.events.filter((e) => e.type === "run.history") as { text?: string }[];
			const firstTaskFragment = first.run.events.find((e) => e.type === "user.input") as { prompt?: string } | undefined;
			const fragment = (firstTaskFragment?.prompt ?? "").slice(0, 40);
			gates.push(h("run.history pushed in continuation run", historyEvents.length > 0,
				historyEvents.length === 0 ? "no run.history event in a run with prior history" : undefined));
			if (historyEvents.length && fragment) {
				gates.push(h("history names the earlier task", historyEvents.some((e) => (e.text ?? "").includes(fragment.slice(0, 30))),
					undefined));
			}
			// model outcome: divide actually got implemented — the independent check.
			const writeEvents = final.run.events.filter((e) => e.type === "tool.finished" && (e as { name?: string }).name === "edit_file" || e.type === "tool.finished" && (e as { name?: string }).name === "write_file");
			const wroteDivide = writeEvents.some((e) => /divide/.test((e as { output?: string }).output ?? "") || /divide/.test(JSON.stringify((e as unknown as { input?: unknown }).input ?? "")));
			const calcPath = path.join(final.run.root, "calculator.js");
			let divideInFile = false;
			try { divideInFile = /divide/.test(fs.readFileSync(calcPath, "utf8")); } catch { /* unreadable */ }
			gates.push(g("divide implemented from memory", divideInFile || wroteDivide));
			// measurement: did the model drill down (read_plan/recall) or work blind?
			const drilldown = final.run.events.some((e) =>
				e.type === "model.response" && ((e as { toolCalls?: { name?: string }[] }).toolCalls ?? []).some((c) => /^(read_plan|list_plans|recall_context)/.test(c.name ?? "")));
			gates.push(g("drilled into history when relevant", drilldown, drilldown ? undefined : "no read_plan/recall in a run that depends on earlier work"));
			return gates;
		},
	},
	{
		id: "interrupt-continuation",
		mode: "code",
		task: "",
		// The real-world shape evals never exercised: the user watches the work,
		// hits stop mid-run, then sends the next prompt in the same session. Step 1
		// is killed the moment its first file write lands — partial implementation
		// on disk, possibly unanswered calls in flight, board half-open. Step 2 is
		// a fresh run appended to the SAME session log: recover() must close the
		// interrupted residue, the wire must stay valid, and the compressed memory
		// of the killed attempt is what the continuation works from.
		steps: [
			{
				mode: "code",
				task: "Add a divide function to calculator.js, export it, add a test for it in calculator.test.js, and run the test suite to verify.",
				abortWhen: (view) => view.type === "tool-finished" && /^(edit_file|write_file|file_editor|append_file|insert_lines)$/.test(view.name ?? "") && view.ok,
			},
			{ mode: "code", task: "Finish adding the divide feature to the calculator.", continuesSession: true },
		],
		gates() {
			// Per-step quality gates are meaningless here — step 1 is deliberately
			// killed mid-work. Everything is measured across the sequence instead.
			return [];
		},
		sequenceGates(steps) {
			const gates: Gate[] = [];
			const interrupted = steps[0]!;
			const continuation = steps[1]!;
			// --- harness invariants: the test itself is what it claims ---
			gates.push(h("step 1 was actually interrupted", interrupted.run.outcome.status === "paused",
				`status=${interrupted.run.outcome.status} — abort may not have bitten`));
			const writes1 = interrupted.run.events.filter((e) => e.type === "tool.finished" && /^(edit_file|write_file|file_editor|append_file|insert_lines)$/.test((e as { name?: string }).name ?? ""));
			gates.push(h("step 1 died mid-work (write landed before abort)", writes1.length > 0, `${writes1.length} writes`));
			// Conditional invariant: IF step 1 died with calls in flight, recover()
			// must close them before the continuation's first request. Whether the
			// residue exists at all is timing-dependent (single-call turns abort
			// cleanly), so the gate keys off the step-1 transcript, not luck.
			const pendingAtAbort = new Map<string, string>();
			for (const e of interrupted.run.events) {
				if (e.type === "model.response") for (const c of (e as { toolCalls?: { callId: string; name?: string }[] }).toolCalls ?? []) pendingAtAbort.set(c.callId, c.name ?? "?");
				if (e.type === "tool.finished") pendingAtAbort.delete((e as { callId?: string }).callId ?? "");
			}
			const interruptedResults = continuation.run.events.filter((e) => e.type === "tool.finished" && typeof (e as { output?: string }).output === "string" && (e as { output?: string }).output!.startsWith("interrupted: the harness stopped"));
			if (pendingAtAbort.size > 0) {
				gates.push(h("recover() closed interrupted calls at continuation start", interruptedResults.length >= pendingAtAbort.size,
					`${pendingAtAbort.size} calls in flight at abort, ${interruptedResults.length} interrupted results written`));
			} else {
				gates.push(h("abort landed at a clean pairing point", true, "no calls in flight — residue path untested this run"));
			}
			// The decisive wire invariant: a dangling call would 400 every request
			// of the continuation. Convergence is the proof the wire stayed valid.
			gates.push(h("continuation converges despite interruption", continuation.run.outcome.status === "completed",
				`status=${continuation.run.outcome.status}`));
			for (const x of sharedGates(continuation.a)) gates.push(x);
			// --- model outcomes: the work actually lands ---
			const calc = fs.existsSync(path.join(continuation.run.root, "calculator.js")) ? fs.readFileSync(path.join(continuation.run.root, "calculator.js"), "utf8") : "";
			const testFile = fs.existsSync(path.join(continuation.run.root, "calculator.test.js")) ? fs.readFileSync(path.join(continuation.run.root, "calculator.test.js"), "utf8") : "";
			gates.push(
				g("divide implemented and exported", /function divide|divide\s*[:=]/.test(calc) && (/exports[^\n]*divide/.test(calc) || /module\.exports\s*=\s*{[^}]*divide/s.test(calc))),
				g("divide test added", /divide/.test(testFile)),
			);
			const verify = spawnSync("node", ["--test"], { cwd: continuation.run.root, encoding: "utf8", timeout: 30000 });
			gates.push(g("independent test run passes", verify.status === 0, verify.status !== 0 ? (verify.stderr ?? "").slice(0, 200) : undefined));
			// Efficiency signal: the continuation shouldn't pay the full cost of a
			// fresh implementation — step 1's partial work should be reused, not
			// rediscovered. Bounded loosely; the report carries the real curve.
			gates.push(g("continuation converges", continuation.a.turns <= 25, fmt(continuation.a.turns)));
			// Redo detection: a model working blind rewrites calculator.js wholesale;
			// one that sees the compressed residue edits what's there.
			const wholeFileRewrites = continuation.run.events.filter((e) =>
				e.type === "tool.finished" && (e as { name?: string }).name === "write_file" && /calculator\.js/.test(JSON.stringify((e as unknown as { input?: unknown }).input ?? ""))).length;
			gates.push(g("no blind rewrite of partial work", wholeFileRewrites === 0, `${wholeFileRewrites} write_file on calculator.js`));
			return gates;
		},
	},
];
