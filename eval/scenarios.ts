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
];
