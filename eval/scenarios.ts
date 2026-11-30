/**
 * Scenario definitions + quality gates. Each gate is data — the CLI renders
 * them into the report and the exit code; nothing here depends on a test runner.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import type { Analysis, LiveRun } from "./engine";

export interface Gate {
	name: string;
	pass: boolean;
	detail?: string;
	/** harness = invariant the harness itself controls — hard-fails the eval.
	 *  model = competence outcome the model controls — measured, reported,
	 *  folded into the profile store, but never a harness regression. */
	kind: "harness" | "model";
}

export interface Scenario {
	id: string;
	mode: "plan" | "code";
	task: string;
	gates(run: LiveRun, a: Analysis): Gate[];
}

const g = (name: string, pass: boolean, detail?: string): Gate => ({ name, pass, detail, kind: "model" });
/** Harness invariant — the eval's hard contract. */
const h = (name: string, pass: boolean, detail?: string): Gate => ({ name, pass, detail, kind: "harness" });
const fmt = (v: unknown) => (typeof v === "number" ? String(v) : JSON.stringify(v));

/** Shared gates every scenario must pass — chat alignment, approval shape, context health. */
function sharedGates(a: Analysis): Gate[] {
	return [
		g("run completes", a.status === "completed", `status=${a.status}${a.reason ? ` reason=${a.reason.slice(0, 100)}` : ""}`),
		g("user sees a final summary", a.view.finalAssistantText.trim().length > 40, `len=${a.view.finalAssistantText.trim().length}`),
		h("no unpaired tool cards in chat", a.view.unpairedToolStarts === 0, fmt(a.view.unpairedToolStarts)),
		h("no board echo leaks in chat", a.view.boardEchoLeaks === 0, fmt(a.view.boardEchoLeaks)),
		h("no ledger ids in final chat text", !/\bt\d+\b|\bs\d+\b/.test(a.view.finalAssistantText)),
		g("no permission-seeking ending", !a.permissionQuestion),
		h("planner board exists before first turn", a.boardTiming.createdBeforeFirstTurn),
		h("context never over budget", !a.contextShape.overBudget),
		h("wire inputs captured", a.contextShape.modelRequestEvents > 0, fmt(a.contextShape.modelRequestEvents)),
		h("every tool result enveloped", a.envelopes.withEnvelope === a.envelopes.finished, `${a.envelopes.withEnvelope}/${a.envelopes.finished}`),
		h("no oversized tool outputs", a.envelopes.oversizedOutputs === 0, fmt(a.envelopes.oversizedOutputs)),
		h("input growth bounded", a.inputGrowthRatio < 4, `${a.inputGrowthRatio}x`),
		// Conditional invariants — they assert the harness responded correctly
		// to whatever the model did, so they hold in successful AND failed runs.
		h("finish refused while work open", a.finishRefusalCorrect, a.finishRefusalCorrect ? undefined : "model finished with open work, no refusal"),
		h("text-tool-calls detected and steered", a.textToolCallSteered, a.textToolCallSteered ? undefined : "model wrote tool syntax as text, no steer"),
		// The intelligence layer's firing contract — every advisory rule must
		// fire when its evidence condition holds and never before it.
		h("momentum fires when board green + work continues", a.steering.momentumFiresWhenGreen,
			a.steering.momentumFiresWhenGreen ? undefined : `green at seq ${a.steering.boardGreenSeq}, ${a.steering.turnsAfterGreen} turns after, no note`),
		h("momentum never fires before green", a.steering.momentumNoFalseFire),
	];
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
];
