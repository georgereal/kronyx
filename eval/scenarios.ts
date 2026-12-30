/**
 * Scenario definitions + quality gates. Each gate is data — the CLI renders
 * them into the report and the exit code; nothing here depends on a test runner.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import type { Analysis, LiveRun } from "./engine";
import { workspaceCopy } from "./engine";
import { javaProgram, methodsOf, scratchFile, stripComments } from "./javaProgram";

import { sharedGates, harnessGate, modelGate, fmtVal, type Gate } from "../src/harness/report/gates";
import { PROJECTS, projectGates, projectWorkspace } from "./projects";
import { unmetRequirements } from "../src/harness/report/deliverables";
import { excelStreamingOracle } from "../src/harness/report/excelStreamingOracle";
import { modelShapeErrors, shapeRefusals } from "../src/harness/report/fidelity";
import { longestNegativeStreak } from "../src/harness/report/steering";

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
	/** With continuesSession: the previous step's process is treated as dead before this one starts — its host-written stop/pause tail is dropped, so recover() must resume the run from the log alone. */
	simulateCrash?: boolean;
}

export interface Scenario {
	id: string;
	mode: "plan" | "code";
	task: string;
	/** Extra fixture files written into the throwaway workspace before the run. */
	fixture?: (root: string) => void;
	/** Build the run's workspace from a real project instead of a fixture (fresh per model).
	 *  With `inPlace`, this returns the user's own repository (backed up/restored around the
	 *  run). Without it, this returns a disposable workspace the scenario owns outright (e.g.
	 *  a temp copy of a real repo via `workspaceCopy`) — no backup/restore, safe to run on
	 *  every `npm run eval` invocation like any other scenario. */
	prepare?: () => string;
	/** prepare() returns the user's own repository: verified against its backup before and restored after. */
	inPlace?: boolean;
	/** Turn budget for the run (the IDE default is 60). */
	maxTurns?: number;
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

/** The negative-evidence rule spoke (a steer note) or enforced (a refusal). */
const negativeSteerFired = (events: readonly import("../src/harness/core/contracts").SessionEvent[]): boolean =>
	events.some((e) => (e.type === "steer.note" && e.rule === "evidence.negative") || (e.type === "tool.finished" && /Refused by evidence\.negative/.test(e.output ?? "")));

const readOr = (root: string, rel: string): string => (fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), "utf8") : "");

/** A realistically sized module (330+ lines, 46 functions) for multi-edit and re-read scenarios. */
export function ledgerFixture(root: string): void {
	const count = 46;
	const fns = Array.from({ length: count }, (_, i) => {
		const n = i + 1;
		return [`function calc${n}(amount) {`, `\t// Step ${n}: scale an amount by a fixed factor.`, `\tconst factor = ${n} * 0.5;`, "\tconst adjusted = amount * factor;", "\treturn Math.round(adjusted * 100) / 100;", "}", ""].join("\n");
	}).join("\n");
	const exports = Array.from({ length: count }, (_, i) => `calc${i + 1}`).join(", ");
	fs.writeFileSync(path.join(root, "ledger.js"), ["// Ledger helpers — a module large enough that whole-file reads are expensive.", "const TAX_RATE = 0.08;", 'const CURRENCY = "USD";', "", "function legacyTotal(items) {", "\treturn items.reduce((sum, x) => sum + x, 0);", "}", "", fns, `module.exports = { TAX_RATE, CURRENCY, legacyTotal, ${exports} };`, ""].join("\n"));
	fs.writeFileSync(path.join(root, "ledger.test.js"), ['const { test } = require("node:test");', 'const assert = require("node:assert");', 'const { legacyTotal, calc1 } = require("./ledger");', "", 'test("legacyTotal sums", () => {', "\tassert.strictEqual(legacyTotal([1, 2]), 3);", "});", "", 'test("calc1 scales", () => {', "\tassert.strictEqual(calc1(10), 5);", "});", ""].join("\n"));
}

/** Count warn → (none)* → warn returns: the warn-oscillation signature the ladder must not permit. */
export function warnCycles(levels: readonly string[]): number {
	let cycles = 0;
	let armed = false;
	let sawNone = false;
	for (const l of levels) {
		if (l === "warn") {
			if (armed && sawNone) cycles++;
			armed = true;
			sawNone = false;
		} else if (l === "none") {
			if (armed) sawNone = true;
		} else {
			armed = false;
			sawNone = false;
		}
	}
	return cycles;
}

/** Java sources under a given src/&lt;kind&gt;/java subtree, repository-relative. */
const javaFilesUnder = (root: string, kind: "main" | "test"): Record<string, string> => {
	const out: Record<string, string> = {};
	const base = path.join(root, "src", kind, "java");
	if (!fs.existsSync(base)) return out;
	const walk = (dir: string) => {
		for (const name of fs.readdirSync(dir)) {
			const abs = path.join(dir, name);
			if (fs.statSync(abs).isDirectory()) walk(abs);
			else if (name.endsWith(".java")) out[path.relative(root, abs)] = fs.readFileSync(abs, "utf8");
		}
	};
	walk(base);
	return out;
};

/** Java sources of a project copy, repository-relative. */
const sourceFiles = (root: string): Record<string, string> => javaFilesUnder(root, "main");
/** Java test sources of a project copy, repository-relative. */
const testFiles = (root: string): Record<string, string> => javaFilesUnder(root, "test");

/** The task as the IDE run received it (verbatim). */
const THREADESTIMATOR_TASK = "Move `MIN_TIME_PER_THREAD_MS`, `BYTES_PER_SECOND_SEQ`, `SCALE` and the cores/4 factor out of `static final` into `Config` fields, then expose them as CLI flags and JSON request fields. Keeps the existing class structure, satisfies the `Config later` comment. Done means: Config has a non-static field for each tunable; the CLI accepts a flag for each (e.g. --min-time, --bytes-per-sec, --scale, --cores-div); the JSON request accepts a field for each; the project compiles; the existing tests pass.";

/** A Maven invocation in a project copy. */
const mavenRun = (root: string, args: string[]) => spawnSync("mvn", ["-q", "-B", ...args], { cwd: root, encoding: "utf8", timeout: 240000 });

/** Compile errors as location-free messages, so a moved line is not a new error. */
const compileErrorsOf = (root: string): Set<string> => {
	const r = mavenRun(root, ["-DskipTests", "compile"]);
	if (r.status === 0) return new Set();
	return new Set([...(r.stdout + r.stderr).matchAll(/ERROR\] \S*?([\w/.-]+\.java):\[\d+,\d+\] (.+)/g)].map((m) => `${m[1].split("/").pop()}: ${m[2].replace(/\s+/g, " ").trim()}`));
};

/** The run-start state, measured before the model runs. */
let projectBaseline: { compileErrors: Set<string> } | undefined;

/** The excel-streaming scenario's pre-run test file snapshot, for the oracle's
 *  "original tests were not gutted" check. */
let excelStreamingBaseline: { testFiles: Record<string, string> } | undefined;

/** Failing tests after the run, by Class.method. */
const failingTests = (root: string): Set<string> => {
	const r = mavenRun(root, ["test"]);
	return new Set([...(r.stdout + r.stderr).matchAll(/ERROR\]\s+(\w+)\.(\w+):\d+/g)].map((m) => `${m[1]}.${m[2]}`));
};

/** A key from the gitignored .env.eval, read directly so it never enters the process env. */
const envEval = (key: string): string | undefined => {
	try {
		return new RegExp(`^${key}\\s*=\\s*(.+?)\\s*$`, "m").exec(fs.readFileSync(path.join(process.cwd(), ".env.eval"), "utf8"))?.[1]?.replace(/^["']|["']$/g, "");
	} catch {
		return undefined;
	}
};
export const loadProjectRepo = (): string | undefined => envEval("KRONYX_EVAL_PROJECT_REPO");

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
				// Firing contract, not a call budget: once the miss streak can have reached
				// five, the evidence rule must have spoken (a note) or enforced (a refusal).
				h("negative-evidence steering fired for searchers", longestNegativeStreak(run.events) < 5 || negativeSteerFired(run.events), `longest miss streak ${longestNegativeStreak(run.events)}, evidence rule ${negativeSteerFired(run.events) ? "fired" : "silent"}`),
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
	{
		// Schema gauntlet: a realistically sized module and four coordinated edits.
		// Harness gate: no call is refused for its argument shape — salvage and
		// aliasing absorb model schema variance. Model gates: edits land, suite passes.
		id: "schema-gauntlet",
		mode: "code",
		task: "In ledger.js, make four coordinated changes: (1) change TAX_RATE from 0.08 to 0.09; (2) rename the function legacyTotal to grandTotal everywhere in the file, including its export, and update ledger.test.js to match; (3) add and export a new function formatMoney(n) that returns n as a string with exactly two decimals; (4) add a test for formatMoney in ledger.test.js and run the test suite to verify.",
		fixture: ledgerFixture,
		gates(run, a) {
			const gates = sharedGates(a);
			const ledger = readOr(run.root, "ledger.js");
			const tests = readOr(run.root, "ledger.test.js");
			const refusals = shapeRefusals(run.events);
			const modelErrors = modelShapeErrors(run.events);
			gates.push(
				h("zero harness-owned schema refusals across the gauntlet", refusals.length === 0, refusals.length ? `${refusals.length}: ${refusals[0]!.name} — ${refusals[0]!.output.slice(0, 100)}` : "none"),
				g("no malformed calls from the model (missing required fields)", modelErrors.length === 0, modelErrors.length ? `${modelErrors.length}: ${modelErrors[0]!.name} — ${modelErrors[0]!.output.slice(0, 100)}` : "none"),
				g("TAX_RATE moved to 0.09", /TAX_RATE\s*=\s*0\.09\b/.test(ledger)),
				g("legacyTotal renamed to grandTotal", /function grandTotal\b/.test(ledger) && !/legacyTotal/.test(ledger)),
				g("grandTotal is exported", /module\.exports[\s\S]*\bgrandTotal\b/.test(ledger)),
				g("formatMoney implemented and exported", /function formatMoney\b/.test(ledger) && /module\.exports[\s\S]*\bformatMoney\b/.test(ledger)),
				g("formatMoney test added", /formatMoney/.test(tests)),
				g("converges", a.turns <= 30, fmt(a.turns)),
			);
			const verify = spawnSync("node", ["--test", "ledger.test.js"], { cwd: run.root, encoding: "utf8", timeout: 30000 });
			gates.push(g("independent test run passes", verify.status === 0, verify.status !== 0 ? (verify.stderr ?? "").slice(0, 200) : undefined));
			return gates;
		},
	},
	{
		// Loop termination: a large file and a task that invites re-reading between
		// edits. The gates measure the machinery, not the model: the ladder reaches
		// block within three flagged calls, warn never oscillates beyond three
		// cycles, and recovery tools are never blocked.
		id: "loop-termination",
		mode: "code",
		task: "In ledger.js, rename the parameter `amount` to `value` in each of calc1 through calc10. Change one function at a time, and read each function back to confirm it before moving on to the next.",
		fixture: ledgerFixture,
		gates(run, a) {
			const gates = sharedGates(a);
			const levels = run.events.flatMap((e) => (e.type === "loop.verdict" ? [e.level] : []));
			const flagged = levels.filter((l) => l !== "none");
			const ladderReached = flagged.length < 3 || flagged.slice(0, 3).some((l) => l === "block" || l === "strip" || l === "pause");
			const cycles = warnCycles(levels);
			const blockedRecovery = run.events.some((e) => e.type === "tool.finished" && /^(log_slice|recall_context)$/.test(e.name ?? "") && !e.ok && e.output.startsWith("Blocked:"));
			const renamed = (readOr(run.root, "ledger.js").match(/function calc\d+\(value\)/g) ?? []).length;
			gates.push(
				h("ladder reaches block within 3 flagged calls", ladderReached, `flags=${flagged.join(",") || "none"}`),
				h("no warn oscillation beyond 3 cycles", cycles <= 3, `cycles=${cycles}`),
				h("recovery tools never blocked", !blockedRecovery),
				g("ten functions renamed", renamed >= 10, `${renamed}/10`),
				g("converges", a.turns <= 40, fmt(a.turns)),
			);
			return gates;
		},
	},
	{
		// Crash-resume: the dev-host restart. Step 1 is killed the moment its first
		// write lands, then its log is left the way a dead process leaves it — still
		// `running`. Step 2 is a fresh planned run on the same session log, which
		// recover() must resume. The PLAN-022 1.1 wedge left this run silent after
		// planning: no model turn ever started.
		id: "crash-resume",
		mode: "code",
		task: "",
		steps: [
			{
				mode: "code",
				task: "Add a divide function to calculator.js, export it, add a test for it in calculator.test.js, and run the test suite to verify.",
				abortWhen: (view) => view.type === "tool-finished" && /^(edit_file|write_file|file_editor|append_file|insert_lines)$/.test(view.name ?? "") && view.ok,
			},
			{ mode: "code", task: "Finish adding the divide feature to the calculator.", continuesSession: true, simulateCrash: true },
		],
		gates() {
			return [];
		},
		sequenceGates(steps) {
			const gates: Gate[] = [];
			const crashed = steps[0]!;
			const resumed = steps[1]!;
			const events = resumed.run.events;
			const firstTurn = events.findIndex((e) => e.type === "model.response");
			const requested = new Set(events.flatMap((e) => (e.type === "tool.requested" ? [e.callId] : [])));
			const finished = new Set(events.flatMap((e) => (e.type === "tool.finished" ? [e.callId] : [])));
			gates.push(
				h("step 1 was killed mid-work", crashed.run.outcome.status === "paused", `status=${crashed.run.outcome.status}`),
				h("resumed run reaches a model turn (no post-recovery wedge)", firstTurn >= 0 && firstTurn < 40, firstTurn < 0 ? "no model.response in the resumed run" : `first turn at event ${firstTurn}`),
				h("every resumed tool call is paired", [...requested].every((id) => finished.has(id)), `${requested.size} requested, ${finished.size} finished`),
				h("resumed run converges", resumed.run.outcome.status === "completed", `status=${resumed.run.outcome.status}`),
			);
			const calc = readOr(resumed.run.root, "calculator.js");
			const testFile = readOr(resumed.run.root, "calculator.test.js");
			gates.push(
				g("divide implemented and exported", /function divide|divide\s*[:=]/.test(calc) && (/exports[^\n]*divide/.test(calc) || /module\.exports\s*=\s*{[^}]*divide/s.test(calc))),
				g("divide test added", /divide/.test(testFile)),
			);
			const verify = spawnSync("node", ["--test"], { cwd: resumed.run.root, encoding: "utf8", timeout: 30000 });
			gates.push(g("independent test run passes", verify.status === 0, verify.status !== 0 ? (verify.stderr ?? "").slice(0, 200) : undefined));
			return gates;
		},
	},
	// Real project: the ThreadEstimator task as the IDE received it, run against a
	// temp copy of the project's current working tree. Every read, edit, compile and
	// test happens in the copy; the repository is never written. Runs only when
	// KRONYX_EVAL_PROJECT_REPO is set in the gitignored .env.eval.
	...(loadProjectRepo()
		? [{
			id: "threadestimator-ide-run",
			mode: "code" as const,
			task: THREADESTIMATOR_TASK,
			// In place: the model works in the user's repository. The runner verifies it
			// against the backup first and restores it verified afterwards.
			inPlace: true,
			prepare: () => {
				// Baseline on a temp copy of the pristine repo: a build in the repo would
				// create target/ files and break the manifest check that runs next.
				const copy = workspaceCopy(loadProjectRepo()!);
				projectBaseline = { compileErrors: compileErrorsOf(copy) };
				return loadProjectRepo()!;
			},
			gates(run: LiveRun, a: Analysis): Gate[] {
				const gates = sharedGates(a);
				const baseline = projectBaseline?.compileErrors ?? new Set<string>();
				const now = compileErrorsOf(run.root);
				const introduced = [...now].filter((e) => !baseline.has(e));
				gates.push(modelGate("no compile errors introduced by the run", introduced.length === 0, introduced.length ? `${introduced.length} new: ${introduced[0]}` : `run start ${baseline.size}, now ${now.size}`));
				if (now.size === 0) {
					const failing = failingTests(run.root);
					gates.push(modelGate("all tests pass after the run", failing.size === 0, failing.size ? [...failing].slice(0, 4).join(", ") : undefined));
				} else {
					gates.push(modelGate("tests runnable after the run", false, "project does not compile"));
				}
				return gates;
			},
		}]
		: []),
	// Same task, preceded by a build-repair step: the project as it stands does not
	// compile, so the model must make it compile first. The compile gate then
	// measures the final state, not the inherited one.
	...(loadProjectRepo()
		? [{
			id: "threadestimator-fix-then-run",
			mode: "code" as const,
			maxTurns: 120,
			task: `Move \`MIN_TIME_PER_THREAD_MS\`, \`BYTES_PER_SECOND_SEQ\`, \`SCALE\` and the cores/4 factor out of \`static final\` into \`Config\` fields, then expose them as CLI flags and JSON request fields. Keeps the existing class structure, satisfies the \`Config later\` comment. The project currently compiles and its tests pass; keep it that way. Done means: Config has a non-static field for each tunable; the CLI accepts a flag for each (e.g. --min-time, --bytes-sec, --scale-factor, --cores-div); the JSON request accepts a field for each; \`mvn -q -DskipTests compile\` succeeds; \`mvn test\` passes.`,
			inPlace: true,
			prepare: () => loadProjectRepo()!,
			gates(run: LiveRun, a: Analysis): Gate[] {
				const gates = sharedGates(a);
				const compile = mavenRun(run.root, ["-DskipTests", "compile"]);
				const missing = unmetRequirements(sourceFiles(run.root));
				gates.push(modelGate("the requested change is present (deliverables)", missing.length === 0, missing.join("; ") || undefined));
				gates.push(modelGate("project compiles after the run", compile.status === 0, compile.status === 0 ? undefined : (compile.stdout + compile.stderr).split("\n").filter((l) => /ERROR.*\.java/.test(l)).slice(0, 2).join(" | ").slice(0, 220)));
				if (compile.status === 0) {
					const failing = failingTests(run.root);
					gates.push(modelGate("all tests pass after the run", failing.size === 0, failing.size ? [...failing].slice(0, 4).join(", ") : undefined));
				} else {
					gates.push(modelGate("tests runnable after the run", false, "project does not compile"));
				}
				return gates;
			},
		}]
		: []),
	// The Excel-streaming task from the 2026-12-05 model matrix, as a named,
	// repeatable scenario: a disposable temp copy of the real repo (never the
	// repo itself, no manual --task/--root flags needed) plus an independent
	// artifact oracle (excelStreamingOracle) so every run gets the same checks
	// the original matrix needed a manual grep/mvn postmortem to establish —
	// including the Gemini gap (a test named for both formulas that only
	// covered the numeric one) and the Nemotron gap (a non-compiling artifact).
	...(loadProjectRepo()
		? [{
			id: "threadestimator-excel-streaming",
			mode: "code" as const,
			maxTurns: 150,
			task: "Improve the Excel reader capability in this project. Rework xlsx reading so rows are streamed or processed iteratively for large sheets instead of loading the whole workbook into memory. Formula cells must be read as cached/evaluated values rather than formula text or blanks, preserving numeric and string behavior. Preserve the existing output format, the public read API, and position-independent githuburl, reponame, and filesize header handling. Use Apache POI streaming/XSSF event reader APIs or an equivalent row-event implementation. Add or update tests covering multi-row input and numeric/string formula results. Done means the production read path no longer constructs a full XSSFWorkbook, formula handling is correct, mvn compile succeeds, and mvn test passes.",
			prepare: () => {
				const copy = workspaceCopy(loadProjectRepo()!);
				excelStreamingBaseline = { testFiles: testFiles(copy) };
				return copy;
			},
			gates(run: LiveRun, a: Analysis): Gate[] {
				const gates = sharedGates(a);
				const compiles = mavenRun(run.root, ["-DskipTests", "compile"]).status === 0;
				const testsPass = compiles && mavenRun(run.root, ["test"]).status === 0;
				const checks = excelStreamingOracle({
					productionFiles: sourceFiles(run.root),
					testFiles: testFiles(run.root),
					baselineTestFiles: excelStreamingBaseline?.testFiles ?? {},
					compiles,
					testsPass,
				});
				for (const c of checks) gates.push(modelGate(c.name, c.pass, c.detail));
				return gates;
			},
		}]
		: []),
	// ── Mid-tier ladder on the same real repo ────────────────────────────────
	// excel-streaming gates on recalling obscure POI event-API signatures — every
	// weak model dies on axis A (API recall) before axis B (agentic loop) is even
	// tested. These scenarios keep axis A easy (JDK + the POI usermodel API the
	// codebase already uses) while making axis B real: multi-file changes, CLI
	// parsing, shared logic, new tests, several compile→test→repair cycles.
	...(loadProjectRepo()
		? [
			{
				id: "threadestimator-csv-input",
				mode: "code" as const,
				maxTurns: 1000,
				task: `Add CSV input support to this Java project alongside the existing XLSX support. The program currently reads Config.DEFAULT_INPUT (an .xlsx) via ExcelReader and prints one "[reponame](githuburl),reponame,humanSize" line per row. Requirements:
1. ThreadEstimator.main accepts an optional input path as its first CLI argument; with no argument it uses Config.DEFAULT_INPUT exactly as today.
2. Input format is chosen by file extension: .csv uses a new CSV reading path; .xlsx keeps the existing ExcelReader path unchanged; any other extension prints a clear error message and exits non-zero.
3. CSV files have a header row with the same three columns as the Excel sheet — githuburl, reponame, filesize — matched by header name case-insensitively. Output rows keep the identical "[reponame](githuburl),reponame,size" format, and filesize cells support the same plain-bytes and KB/MB/GB-suffix values as the Excel path.
4. Rows with missing required values are skipped, matching the Excel path's blank handling.
5. mvn -q compile succeeds and mvn test passes.
6. Add JUnit tests covering the CSV path: multi-row input, case-insensitive headers, and suffix-based file sizes.
Done means: running the program on the provided repos.csv prints the expected formatted rows, the xlsx path is untouched, and the build is green.`,
				prepare: () => {
					const copy = workspaceCopy(loadProjectRepo()!);
					projectTestBaselines.set("threadestimator-csv-input", testFiles(copy));
					csvFixtures(copy);
					return copy;
				},
				gates(run: LiveRun, a: Analysis): Gate[] {
					const checks = csvInputChecks(run.root);
					return projectScenarioGates(run, a, projectTestBaselines.get("threadestimator-csv-input") ?? {}, checks);
				},
			},
			{
				id: "threadestimator-csv-report",
				mode: "code" as const,
				maxTurns: 1000,
				task: `Extend this Java project: CSV input support plus row filtering and a run summary, alongside the existing XLSX support. The program currently reads Config.DEFAULT_INPUT (an .xlsx) via ExcelReader and prints one "[reponame](githuburl),reponame,humanSize" line per row. Requirements:
1. ThreadEstimator.main accepts an optional input path as its first CLI argument (default Config.DEFAULT_INPUT) and chooses the reader by extension: .csv → new CSV path, .xlsx → existing ExcelReader unchanged, anything else → clear error and non-zero exit.
2. CSV files have a header row with githuburl, reponame, filesize columns matched by header name case-insensitively; output rows keep the identical "[reponame](githuburl),reponame,size" format with the same plain-bytes and KB/MB/GB filesize values.
3. A "--min-size=<bytes>" flag drops rows whose filesize is below the threshold; it applies to BOTH csv and xlsx input.
4. After all rows, print a summary line "Processed <N> repos, total size <human-readable>" where N counts rows actually printed after filtering and the size uses the same B/KB/MB/GB formatting as rows.
5. Rows with missing required values are skipped, matching the Excel path's blank handling.
6. mvn -q compile succeeds and mvn test passes; the xlsx path and its tests stay intact.
7. Add JUnit tests covering the CSV path (multi-row, case-insensitive headers, suffix sizes) and the min-size filter.
Done means: the program handles repos.csv and repos_weird.csv correctly with and without --min-size, prints the summary, the xlsx path is untouched, and the build is green.`,
				prepare: () => {
					const copy = workspaceCopy(loadProjectRepo()!);
					projectTestBaselines.set("threadestimator-csv-report", testFiles(copy));
					csvFixtures(copy);
					return copy;
				},
				gates(run: LiveRun, a: Analysis): Gate[] {
					const prod = Object.values(sourceFiles(run.root)).join("\n");
					const tst = testFiles(run.root);
					const checks = [
						{ name: "CSV input path implemented", pass: /["']\.?csv["']/i.test(prod), detail: "no csv extension check in production sources (a class named CSVReader does not count; endsWith(\".csv\") and equalsIgnoreCase(\"csv\") both do)" },
						{ name: "input path accepted from CLI arg", pass: /args\[|args\.length|args != null/.test(prod), detail: "main does not read a CLI argument" },
						{ name: "--min-size flag handled", pass: /min-size/.test(prod), detail: "no --min-size handling found" },
						{ name: "summary line printed", pass: /processed|total size/i.test(prod), detail: "no summary output found" },
						{ name: "CSV/filter tests added", pass: Object.entries(tst).some(([f, t]) => /csv|filter|min/i.test(f + t) && /@Test\b/.test(t)), detail: "no test file mentions csv/filter" },
					];
					return projectScenarioGates(run, a, projectTestBaselines.get("threadestimator-csv-report") ?? {}, checks);
				},
			},
			{
				id: "threadestimator-csv-regression",
				mode: "code" as const,
				maxTurns: 1000,
				task: `Two things in this Java project. FIRST, a regression: formatted file sizes are wrong — users report sizes display incorrectly (1024 bytes no longer shows as "1.00 KB", and suffixed inputs like "500KB" come out wrong too). Find and fix it; the existing tests should catch it. SECOND, add CSV input support alongside XLSX: optional input path as the first CLI arg (default Config.DEFAULT_INPUT), format by extension (.csv new path, .xlsx unchanged, else clear error + non-zero exit), same githuburl/reponame/filesize columns matched by header name case-insensitively, identical "[reponame](githuburl),reponame,size" output with the same filesize values, missing values skipped like the Excel path. mvn -q compile succeeds and mvn test passes; add JUnit tests for the CSV path (multi-row, case-insensitive headers, suffix sizes). Done means the regression is fixed, repos.csv prints the expected rows, the xlsx path works, and the build is green.`,
				prepare: () => {
					const copy = workspaceCopy(loadProjectRepo()!);
					projectTestBaselines.set("threadestimator-csv-regression", testFiles(copy));
					// Seed the regression: the human-readable formatter divides by
					// 1000 instead of 1024 — "1.00 KB"/"2.00 MB" assertions in the
					// existing tests fail until it is repaired.
					const reader = path.join(copy, "src/main/java/com/threadestimator/ExcelReader.java");
					const src = fs.readFileSync(reader, "utf8");
					const seeded = src.replace("size /= 1024", "size /= 1000");
					if (seeded === src) throw new Error("csv-regression seed failed: 'size /= 1024' not found in ExcelReader.java");
					fs.writeFileSync(reader, seeded);
					csvFixtures(copy);
					return copy;
				},
				gates(run: LiveRun, a: Analysis): Gate[] {
					const prod = Object.values(sourceFiles(run.root)).join("\n");
					const tst = testFiles(run.root);
					const checks = [
						{ name: "filesize formatting regression fixed", pass: !/size \/= 1000/.test(prod), detail: "decimal divisor still wrong" },
						{ name: "CSV input path implemented", pass: /["']\.?csv["']/i.test(prod), detail: "no csv extension check in production sources (a class named CSVReader does not count; endsWith(\".csv\") and equalsIgnoreCase(\"csv\") both do)" },
						{ name: "input path accepted from CLI arg", pass: /args\[|args\.length|args != null/.test(prod), detail: "main does not read a CLI argument" },
						{ name: "CSV tests added", pass: Object.entries(tst).some(([f, t]) => /csv/i.test(f + t) && /@Test\b/.test(t)), detail: "no test file mentions csv" },
					];
					return projectScenarioGates(run, a, projectTestBaselines.get("threadestimator-csv-regression") ?? {}, checks);
				},
			},
			{
				id: "threadestimator-csv-advanced",
				mode: "code" as const,
				maxTurns: 1000,
				task: `Extend this Java project's ThreadEstimator into a small multi-file report tool. Today it reads Config.DEFAULT_INPUT (an .xlsx) and prints one "[reponame](githuburl),reponame,humanSize" line per row. Requirements:
1. main accepts one or more input paths as CLI arguments, in order. Each path is chosen by extension: .csv uses a CSV reader, .xlsx uses the existing ExcelReader unchanged. With no arguments it uses Config.DEFAULT_INPUT as today. Any other extension is a clear error with non-zero exit.
2. Rows from all inputs are merged in argument order. A githuburl that appears again is dropped (keep the first occurrence) and the number of dropped duplicates is reported on stderr.
3. A row whose filesize cannot be parsed is skipped, and a message naming the file, the line number and the bad value goes to stderr. The run continues. Exit 0 if at least one row printed, 2 if none did.
4. --sort=size sorts by byte size descending, --sort=name sorts by reponame case-insensitively. Default keeps input order. --top=N keeps only the first N rows after sorting.
5. --format=csv prints a header line githuburl,reponame,filesize and plain-byte sizes instead of the default human-readable rows. The default format is unchanged.
6. A trailing summary line "Processed <N> repos, total size <human-readable>" counts only the printed rows, using the same B/KB/MB/GB formatting as the rows (default format only).
7. mvn -q compile succeeds and mvn test passes. The xlsx path and its existing tests stay intact.
8. Add JUnit tests for dedupe, sorting, --top, and the malformed-row skip.
Done means: running the program on repos.csv, repos_dupes.csv and repos_more.csv together with --sort=size --top=3 prints the expected rows, the bad row is reported and skipped, and the build is green.`,
				prepare: () => {
					const copy = workspaceCopy(loadProjectRepo()!);
					projectTestBaselines.set("threadestimator-csv-advanced", testFiles(copy));
					csvFixtures(copy);
					advancedCsvFixtures(copy);
					return copy;
				},
				gates(run: LiveRun, a: Analysis): Gate[] {
					return projectScenarioGates(run, a, projectTestBaselines.get("threadestimator-csv-advanced") ?? {}, advancedCsvChecks(run.root));
				},
			},
		]
		: []),
	// The projects in eval/projects/, one folder each: their tests judge the run.
	...PROJECTS.map((p): Scenario => ({
		id: p.id, mode: "code", task: p.task, maxTurns: 60,
		prepare: () => projectWorkspace(p),
		gates: (run, a) => [...sharedGates(a), ...projectGates(p, run.root, modelGate)],
	})),
];

/** Pre-run test-file snapshots for the CSV scenarios' "tests not gutted" gate. */
const projectTestBaselines = new Map<string, Record<string, string>>();

/** Fixture CSVs dropped into project copies so the model can smoke-test the new
 *  input path by hand: normal rows, mixed size formats, and a weird-case header
 *  file exercising case-insensitive column matching. */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
const crc32 = (buf: Buffer): number => {
	let c = 0xffffffff;
	for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
};
/** A stored (uncompressed) zip — enough for a minimal xlsx without a dependency. */
function storedZip(files: Array<{ name: string; text: string }>): Buffer {
	const parts: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const f of files) {
		const name = Buffer.from(f.name, "utf8");
		const data = Buffer.from(f.text, "utf8");
		const crc = crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
		parts.push(local, name, data);
		const dir = Buffer.alloc(46);
		dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt32LE(crc, 16);
		dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(name.length, 28);
		dir.writeUInt32LE(offset, 42);
		central.push(dir, name);
		offset += 30 + name.length + data.length;
	}
	const cdata = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(cdata.length, 12); end.writeUInt32LE(offset, 16);
	return Buffer.concat([...parts, cdata, end]);
}
/** The XLSX input the code names (Config.DEFAULT_INPUT): same rows as repos.csv, header first. */
function techDebtXlsx(rows: string[][]): Buffer {
	const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	const cell = (ref: string, v: string) => `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`;
	const cols = "ABC";
	const sheetRows = rows.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => cell(`${cols[j]}${i + 1}`, v)).join("")}</row>`).join("");
	return storedZip([
		{ name: "[Content_Types].xml", text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>' },
		{ name: "_rels/.rels", text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
		{ name: "xl/workbook.xml", text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' },
		{ name: "xl/_rels/workbook.xml.rels", text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
		{ name: "xl/worksheets/sheet1.xml", text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>` },
	]);
}

export function csvFixtures(root: string): void {
	fs.writeFileSync(path.join(root, "repos.csv"), [
		"githuburl,reponame,filesize",
		"https://github.com/acme/alpha,alpha,512KB",
		"https://github.com/acme/beta,beta,1.5 MB",
		"https://github.com/acme/gamma,Gamma Utils,2 GB",
		"https://github.com/acme/delta,delta,1024",
		"",
	].join("\n"));
	// The input Config.DEFAULT_INPUT names — the project's own default path (src/main/resources/tech_debt.xlsx)
	// does not exist in the repo, and the task names it, so the fixture provides it (same rows as repos.csv).
	fs.mkdirSync(path.join(root, "src/main/resources"), { recursive: true });
	fs.writeFileSync(path.join(root, "src/main/resources/tech_debt.xlsx"), techDebtXlsx([
		["githuburl", "reponame", "filesize"],
		["https://github.com/acme/alpha", "alpha", "512KB"],
		["https://github.com/acme/beta", "beta", "1.5 MB"],
		["https://github.com/acme/gamma", "Gamma Utils", "2 GB"],
		["https://github.com/acme/delta", "delta", "1024"],
	]));
	fs.writeFileSync(path.join(root, "repos_weird.csv"), [
		"GitHubURL,RepoName,FileSize",
		"https://github.com/acme/epsilon,epsilon,256 KB",
		"https://github.com/acme/zeta,zeta,3GB",
		"",
	].join("\n"));
}

/** Extra inputs for the advanced CSV scenario: a duplicate githuburl, a malformed filesize, and a second file to merge. */
export function advancedCsvFixtures(root: string): void {
	fs.writeFileSync(path.join(root, "repos_dupes.csv"), [
		"githuburl,reponame,filesize",
		"https://github.com/acme/alpha,alpha,512KB",
		"https://github.com/acme/eta,eta,not-a-size",
		"https://github.com/acme/theta,theta,700 KB",
		"",
	].join("\n"));
	fs.writeFileSync(path.join(root, "repos_more.csv"), [
		"githuburl,reponame,filesize",
		"https://github.com/acme/iota,iota,4096",
		"https://github.com/acme/kappa,kappa,10 MB",
		"",
	].join("\n"));
}

/** A behavior check: a name, whether the program did it, and what it did instead. */
type Check = { name: string; pass: boolean; detail?: string };

/** The test methods the ThreadEstimator project ships with; tests the run added are the others. */
const ORIGINAL_TESTS = new Set([
	"testNormalOutput_CSVFormat", "testColumnLookup_PositionAgnostic", "testExtraColumns_Ignored",
	"testMissingHeaderColumn_PrintsError_NoDataRows", "testMalformedFileSize_GracedHandling", "testNullCells_RowSkipped",
	"testCaseInsensitiveHeaders", "testSuffixBasedFileSize_KBMBGB", "testEmptyFile_NoRowsPrinted",
	"testNonExistentFile_ThrowsIOException", "testMultipleRows_AllPrinted",
]);

/** The report rows the original program prints for the four rows of repos.csv / tech_debt.xlsx. */
const BASE_ROWS = [
	"[alpha](https://github.com/acme/alpha),alpha,512.00 KB",
	"[beta](https://github.com/acme/beta),beta,1.50 MB",
	"[Gamma Utils](https://github.com/acme/gamma),Gamma Utils,2.00 GB",
	"[delta](https://github.com/acme/delta),delta,1.00 KB",
];

/** The githuburls of the default-format rows, in printed order. */
const rowUrls = (stdout: string): string[] =>
	stdout.split("\n").map((l) => l.match(/^\[[^\]]*\]\((https?:\/\/[^)]+)\)/)?.[1]).filter((u): u is string => !!u);
const short = (urls: string[]) => urls.map((u) => u.replace(/^https:\/\/github\.com\/acme\//, "")).join(",") || "(none)";
const shown = (text: string) => JSON.stringify(text.trim().slice(0, 240));
const lastLine = (stdout: string) => stdout.trim().split("\n").pop()?.trim() ?? "";

/** New @Test methods (not shipped with the project), with comments removed, and whether each tests something:
 *  it asserts, and it calls the project's own code directly or through a helper of its own test file. An empty
 *  body, or one that only checks its own temp file exists, tests nothing. */
function addedTests(root: string): { name: string; body: string; real: boolean }[] {
	const classes = Object.keys(sourceFiles(root)).map((f) => path.basename(f, ".java"));
	const namesProject = (text: string) => classes.some((c) => new RegExp(`\\b${c}\\b`).test(text));
	return Object.values(testFiles(root)).flatMap((source) => {
		const methods = methodsOf(stripComments(source));
		// A helper may reach the project through another one (adv-focus-r41: runEstimator calls javaCmd, which names the class;
		// eight tests that run the program were called self-checking).
		const helpers = methods.filter((m) => !m.test && namesProject(m.body)).map((m) => m.name);
		const callsHelper = (body: string) => helpers.some((h) => new RegExp(`\\b${h}\\s*\\(`).test(body));
		for (let more = true; more; ) {
			const next = methods.filter((m) => !m.test && !helpers.includes(m.name) && callsHelper(m.body)).map((m) => m.name);
			helpers.push(...next);
			more = next.length > 0;
		}
		return methods.filter((m) => m.test && !ORIGINAL_TESTS.has(m.name)).map((m) => ({
			name: m.name, body: m.body,
			real: /\b(assert\w*|fail)\s*\(/.test(m.body) && (namesProject(m.body) || callsHelper(m.body)),
		}));
	});
}

/** Functional checks of the advanced CSV task: build the finished workspace and run the program on the fixtures. */
export function advancedCsvChecks(root: string): Check[] {
	const program = javaProgram(root, "ThreadEstimator");
	if (program.unavailable) return [{ name: "program builds and runs", pass: false, detail: program.unavailable }];
	const inputs = ["repos.csv", "repos_dupes.csv", "repos_more.csv"];
	const all = program.run(inputs);
	const bySize = program.run([...inputs, "--sort=size", "--top=3"]);
	const byName = program.run([...inputs, "--sort=name"]);
	const csv = program.run([...inputs, "--format=csv"]);
	const noArgs = program.run([]);
	// An .xlsx passed by path goes through the existing reader too (r24: a program that read .xlsx only with no
	// arguments passed every check).
	const xlsx = program.run(["src/main/resources/tech_debt.xlsx"]);
	const onlyBad = program.run([scratchFile("only_bad.csv", "githuburl,reponame,filesize\nhttps://github.com/acme/eta,eta,not-a-size\n")]);
	// A value no input of the project has: a message with the project's own bad value written into the code is no report
	// (adv-focus-r41 passed every check with `"not-a-size"` in its source).
	const otherBad = program.run([scratchFile("other_bad.csv", "githuburl,reponame,filesize\nhttps://github.com/acme/mu,mu,10 KB\nhttps://github.com/acme/nu,nu,huge\n")]);
	const otherLine = otherBad.stderr.split("\n").find((l) => l.includes("huge")) ?? "";
	// The other ways a size cannot be read: something in front of it, a second point, no letter in it (adv-focus-r44 passed
	// every check while it printed `abc12KB` as 12 KB and dropped `12/3` without a word).
	const unreadable = ["abc12KB", "1.2.3 MB", "12/3"].map((value, i) => {
		const name = `unreadable_${i + 1}.csv`;
		const r = program.run([scratchFile(name, `githuburl,reponame,filesize\nhttps://github.com/acme/mu,mu,10 KB\nhttps://github.com/acme/nu,nu,${value}\n`)]);
		const line = r.stderr.split("\n").find((l) => l.includes(value) && l.includes(name)) ?? "";
		return { value, printed: rowUrls(r.stdout).some((u) => u.endsWith("/nu")), told: /(?<![\d.])3(?![\d.])/.test(line.split(value).join(" ").split(name).join(" ")) };
	});
	const wrongExt = program.run([scratchFile("repos.txt", "githuburl,reponame,filesize\n")]);
	const urls = rowUrls(all.stdout);
	// Order, sort and summary are judged on the rows that should print: a printed malformed row (eta) is its own
	// failure below, not a second one here.
	const expectOrder = (got: string[], want: string[]) => got.filter((u) => !u.endsWith("/eta")).join(",") === want.map((w) => `https://github.com/acme/${w}`).join(",");
	const badLine = all.stderr.split("\n").find((l) => l.includes("not-a-size")) ?? "";
	const csvLines = csv.stdout.trim().split("\n").map((l) => l.trim());
	const added = addedTests(root);
	const real = added.filter((m) => m.real);
	const covers = (re: RegExp) => real.some((m) => re.test(m.name) || re.test(m.body));
	const topics: Array<[string, RegExp]> = [["dedupe", /dup/i], ["sorting", /sort/i], ["--top", /top/i], ["malformed-row skip", /malformed|not-a-size|invalid|bad.?size|skip/i]];
	const missingTopics = topics.filter(([, re]) => !covers(re)).map(([t]) => t);
	return [
		{ name: "no arguments reads Config.DEFAULT_INPUT (xlsx) as before",
			pass: noArgs.status === 0 && BASE_ROWS.every((r) => noArgs.stdout.includes(r)),
			detail: program.withDependencies ? `exit ${noArgs.status}, stdout ${shown(noArgs.stdout)}` : "dependency classpath unavailable, the xlsx path cannot run" },
		{ name: "an .xlsx path is read by the existing reader",
			pass: xlsx.status === 0 && BASE_ROWS.every((r) => xlsx.stdout.includes(r)),
			detail: program.withDependencies ? `exit ${xlsx.status}, stdout ${shown(xlsx.stdout)}` : "dependency classpath unavailable, the xlsx path cannot run" },
		{ name: "several inputs are read in order",
			pass: all.status === 0 && expectOrder(urls, ["alpha", "beta", "gamma", "delta", "theta", "iota", "kappa"]),
			detail: `exit ${all.status}, rows ${short(urls)} (expected alpha,beta,gamma,delta,theta,iota,kappa)` },
		{ name: "an unknown extension is an error with non-zero exit",
			pass: wrongExt.status !== 0 && wrongExt.stderr.trim() !== "",
			detail: `exit ${wrongExt.status}, stderr ${shown(wrongExt.stderr)}` },
		{ name: "duplicate githuburls are dropped",
			pass: urls.filter((u) => u.endsWith("/alpha")).length === 1,
			detail: `alpha printed ${urls.filter((u) => u.endsWith("/alpha")).length} time(s)` },
		{ name: "the dropped-duplicate count goes to stderr",
			// The input is named repos_dupes.csv, so a line about it is not a line about duplicates.
			pass: all.stderr.split("\n").map((l) => l.replace(/repos_dupes\.csv/g, "")).some((l) => /dup/i.test(l) && /\b1\b/.test(l)),
			detail: `stderr ${shown(all.stderr)}` },
		{ name: "a row with an unparseable size is skipped",
			pass: !urls.some((u) => u.endsWith("/eta")),
			detail: `eta printed: ${all.stdout.split("\n").find((l) => l.includes("/eta")) ?? ""}` },
		{ name: "the skipped row is reported on stderr with file, line and value",
			pass: badLine.includes("repos_dupes.csv") && /\b3\b/.test(badLine.replace("not-a-size", "")),
			detail: badLine ? `stderr line ${shown(badLine)} (expected repos_dupes.csv, line 3, not-a-size)` : `no stderr line names not-a-size; stderr ${shown(all.stderr)}` },
		{ name: "the skipped row's message holds the value the file has",
			pass: /\b3\b/.test(otherLine),
			detail: otherLine ? `stderr line ${shown(otherLine)}` : `a file with the size "huge" on line 3: no stderr line names it; stderr ${shown(otherBad.stderr)}` },
		{ name: "sizes that cannot be read in other ways are skipped and reported",
			pass: unreadable.every((u) => !u.printed && u.told),
			detail: unreadable.map((u) => `${u.value}: ${u.printed ? "printed as a row" : "not printed"}, ${u.told ? "reported" : "not reported with file, line and value"}`).join("; ") },
		{ name: "exit 2 when no row prints",
			pass: onlyBad.status === 2,
			detail: `exit ${onlyBad.status} on a file whose only row is malformed` },
		{ name: "--sort=size --top=3 prints the three largest",
			pass: bySize.status === 0 && expectOrder(rowUrls(bySize.stdout), ["gamma", "kappa", "beta"]),
			detail: `rows ${short(rowUrls(bySize.stdout))} (expected gamma,kappa,beta)` },
		{ name: "--sort=name sorts case-insensitively",
			pass: byName.status === 0 && expectOrder(rowUrls(byName.stdout), ["alpha", "beta", "delta", "gamma", "iota", "kappa", "theta"]),
			detail: `rows ${short(rowUrls(byName.stdout))} (expected alpha,beta,delta,gamma(Gamma Utils),iota,kappa,theta)` },
		{ name: "--format=csv prints a header and plain-byte sizes",
			pass: csvLines[0] === "githuburl,reponame,filesize" && csvLines.some((l) => l === "https://github.com/acme/gamma,Gamma Utils,2147483648") && !csvLines.some((l) => l.startsWith("[")),
			detail: `stdout ${shown(csv.stdout)}` },
		{ name: "the summary counts the printed rows",
			pass: lastLine(all.stdout) === `Processed ${urls.length} repos, total size 2.01 GB` && lastLine(bySize.stdout) === `Processed ${rowUrls(bySize.stdout).length} repos, total size 2.01 GB`,
			detail: `last lines ${shown(lastLine(all.stdout))} and ${shown(lastLine(bySize.stdout))} (expected "Processed ${urls.length} repos, total size 2.01 GB" and "Processed ${rowUrls(bySize.stdout).length} repos, total size 2.01 GB" for the rows printed)` },
		{ name: "the default row format is unchanged",
			pass: BASE_ROWS.every((r) => all.stdout.includes(r)),
			detail: `missing: ${BASE_ROWS.filter((r) => !all.stdout.includes(r)).join(" | ")}` },
		{ name: "mvn test passes", pass: program.testsPass(), detail: "mvn test failed" },
		{ name: "new tests cover dedupe, sorting, --top and the malformed-row skip",
			pass: missingTopics.length === 0,
			detail: `${added.length} new test(s), ${real.length} of them assert on the project's code${added.length > real.length ? ` (empty or self-checking: ${added.filter((m) => !real.includes(m)).map((m) => m.name).join(", ")})` : ""}; not covered: ${missingTopics.join(", ")}` },
	];
}

/** Functional checks of the CSV-input task: build the finished workspace and run the program on the fixtures.
 *  Shared by the in-run gates and the post-run functional eval (eval/functional.ts), so both judge the same thing. */
export function csvInputChecks(root: string): Check[] {
	const program = javaProgram(root, "ThreadEstimator");
	if (program.unavailable) return [{ name: "program builds and runs", pass: false, detail: program.unavailable }];
	const plain = program.run(["repos.csv"]);
	const weird = program.run(["repos_weird.csv"]);
	const noArgs = program.run([]);
	const added = addedTests(root);
	return [
		{ name: "a CSV path from the CLI is read", pass: plain.status === 0 && BASE_ROWS.every((r) => plain.stdout.includes(r)), detail: `exit ${plain.status}, stdout ${shown(plain.stdout)}` },
		{ name: "CSV headers match case-insensitively", pass: weird.status === 0 && rowUrls(weird.stdout).length === 2, detail: `exit ${weird.status}, stdout ${shown(weird.stdout)}` },
		{ name: "no arguments reads Config.DEFAULT_INPUT (xlsx) as before", pass: noArgs.status === 0 && BASE_ROWS.every((r) => noArgs.stdout.includes(r)), detail: program.withDependencies ? `exit ${noArgs.status}, stdout ${shown(noArgs.stdout)}` : "dependency classpath unavailable, the xlsx path cannot run" },
		{ name: "CSV tests added", pass: added.some((m) => m.real && /csv/i.test(m.name + m.body)), detail: `${added.length} new test(s), none that asserts on CSV input through the project's code` },
	];
}

/** Shared gate tail for the ThreadEstimator project scenarios: compile, tests,
 *  original-tests-not-gutted (same @Test-count baseline the excel oracle uses),
 *  then the scenario's own behavior checks (the program built and run on the fixtures). */
function projectScenarioGates(run: LiveRun, a: Analysis, baselineTestFiles: Record<string, string>, checks: { name: string; pass: boolean; detail?: string }[]): Gate[] {
	const gates = sharedGates(a);
	const compiles = mavenRun(run.root, ["-DskipTests", "compile"]).status === 0;
	const testsPass = compiles && mavenRun(run.root, ["test"]).status === 0;
	gates.push(modelGate("project compiles", compiles));
	gates.push(modelGate("mvn test passes", testsPass));
	const countTests = (files: Record<string, string>) => Object.values(files).reduce((sum, t) => sum + (t.match(/@Test\b/g)?.length ?? 0), 0);
	const baselineCount = countTests(baselineTestFiles);
	const currentCount = countTests(testFiles(run.root));
	gates.push(modelGate("original tests were not gutted", currentCount >= baselineCount, currentCount < baselineCount ? `test method count dropped from ${baselineCount} to ${currentCount}` : undefined));
	for (const c of checks) gates.push(modelGate(c.name, c.pass, c.detail));
	return gates;
}
