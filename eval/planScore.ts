/**
 * Plan score: asks a live model for the plan of a scenario, several times, and scores the plans. No coding: each try is one
 * or two model calls, stopped as soon as the plan is on the board. The request is the one a real run makes (the same facts,
 * prompt, tool, thinking and output limits, from the same loop); only Maven is left out, so its baseline reads as passing.
 *
 *   npm run plan-score                                   10 plans of the advanced CSV task
 *   npm run plan-score -- --n=5 --model=<id>             another count or model (default: the Nemotron runs' model)
 *   npm run plan-score -- --scenario=threadestimator-csv-input
 *   npm run plan-score -- --form=json                    the plan as a tool call instead of plain text
 *
 * Needs .env.eval: KRONYX_EVAL_API_KEY, KRONYX_EVAL_BASE_URL, KRONYX_EVAL_PROVIDER and KRONYX_EVAL_PROJECT_REPO. It costs
 * the tokens of those calls and nothing else. Results: results/plan-score/report.md (with every plan) and plans.json.
 *
 * What it shows: whether the plan is one to work from. What it does not: whether the model then finishes.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { createModelAdapter } from "../src/harness/adapters";
import { resolveBehaviorProfile } from "../src/harness/behaviors";
import { buildSystemPrompt } from "../src/agent/systemPrompt";
import type { ModelPort, SessionEvent, ToolPort } from "../src/harness/core/contracts";
import { MemoryEventLog } from "../src/harness/core/eventLog";
import { HarnessLoop } from "../src/harness/core/loop";
import { project } from "../src/harness/core/projections";
import { parseAnalysis } from "../src/harness/planning/planRequest";
import { isBehaviorRequirement } from "../src/harness/tools/completionChecks";
import { asksForTests } from "../src/harness/tools/requirementCheck";
import { createFileTools } from "../src/tools/fileTools";
import type { VerifierPort } from "../src/harness/core/contracts";

type RawTask = { id?: string; title?: string; covers?: string[]; dependsOn?: string[]; needs?: string; steps?: Array<{ text?: string }>; checks?: unknown[] };
export interface PlanTry {
	/** The plan that went on the board, as the model sent it. */
	tasks: RawTask[];
	analysis: boolean;
	/** Replies it took, the taken one included. */
	sent: number;
	/** Each reply as the model wrote it. */
	raw?: string[];
	/** Why the first one went back. */
	returned?: string;
	/** Requirements about behavior or tests that no task of the model's covers. */
	uncovered: string[];
	/** Largest share of those requirements in one task. */
	largest: number;
	/** Dependencies, and those that say what they are for. */
	deps: number;
	explained: number;
	/** The longest chain of tasks that wait for each other. */
	depth: number;
	outputTokens: number;
	seconds: number;
	error?: string;
}

const PASSED = "Tests run: 11, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS";

/** The tries whose plan could be worked task by task: parts, everything covered, dependencies explained, no chain of all. */
export const isGood = (t: PlanTry): boolean => !t.error && t.tasks.length >= 3 && t.largest <= 0.5 && !t.uncovered.length && t.explained === t.deps && (t.tasks.length < 4 || t.depth < t.tasks.length);

/** Reads one try from its log: what was sent, and how the taken plan is built. */
export function readTry(events: readonly SessionEvent[], seconds: number): PlanTry {
	const calls = events.flatMap((e) => (e.type === "model.response" ? e.toolCalls.filter((c) => c.name === "task_replace") : []));
	const results = new Map(events.flatMap((e) => (e.type === "tool.finished" ? [[e.callId, e] as const] : [])));
	const taken = calls.find((c) => results.get(c.callId)?.ok);
	const returned = events.flatMap((e) => (e.type === "steer.note" && e.rule === "plan.returned" ? [e.text] : []));
	const firstBack = calls.map((c) => results.get(c.callId)).find((r) => r && !r.ok)?.output ?? returned[0];
	const raw = (taken?.input as { tasks?: unknown } | undefined)?.tasks;
	const list: RawTask[] = (Array.isArray(raw) ? raw : typeof raw === "string" ? (() => { try { return JSON.parse(raw) as RawTask[]; } catch { return []; } })() : []).filter((t): t is RawTask => !!t && typeof t === "object");
	const reqs = project(events).requirements?.items.filter((r) => r.id !== "done" && (isBehaviorRequirement(r) || asksForTests(r.text))).map((r) => r.id) ?? [];
	const covers = (t: RawTask) => (Array.isArray(t.covers) ? t.covers : typeof t.covers === "string" ? [t.covers] : []).filter((c) => reqs.includes(c));
	const ids = new Set(list.map((t) => t.id));
	const depsOf = (t: RawTask) => (Array.isArray(t.dependsOn) ? t.dependsOn : []).filter((d) => ids.has(d) && d !== t.id);
	const waiting = list.filter((t) => depsOf(t).length);
	const depth = (t: RawTask, seen: ReadonlySet<string> = new Set()): number => 1 + Math.max(0, ...depsOf(t).filter((d) => !seen.has(d)).map((d) => depth(list.find((x) => x.id === d)!, new Set([...seen, t.id ?? ""]))));
	return {
		tasks: list, analysis: !!parseAnalysis(taken?.input), sent: calls.length + returned.length,
		...(firstBack ? { returned: firstBack.slice(0, 1200) } : {}),
		uncovered: taken ? reqs.filter((r) => !list.some((t) => covers(t).includes(r))) : reqs,
		largest: reqs.length ? Math.max(0, ...list.map((t) => covers(t).length)) / reqs.length : 0,
		deps: waiting.length, explained: waiting.filter((t) => t.needs?.trim()).length,
		depth: Math.max(0, ...list.map((t) => depth(t))),
		outputTokens: events.reduce((n, e) => n + (e.type === "model.response" ? (e.usage?.outputTokens ?? 0) : 0), 0),
		seconds: Math.round(seconds),
		...(taken ? {} : { error: calls.length || firstBack ? "no plan was accepted" : "the model sent no plan" }),
	};
}

/** One plan from the model, through the real loop. It stops when the plan is taken, or after `maxCalls` model calls. */
export async function planOnce(o: { model: ModelPort; behavior: ReturnType<typeof resolveBehaviorProfile>; root: string; task: string; maxCalls?: number }): Promise<PlanTry> {
	const log = new MemoryEventLog(() => Date.now());
	const stop = new AbortController();
	const started = Date.now();
	let calls = 0;
	const raw: string[] = [];
	let failed: string | undefined;
	const model: ModelPort = {
		...(o.model.identity ? { identity: o.model.identity } : {}),
		...(o.model.capabilities ? { capabilities: o.model.capabilities } : {}),
		complete: async (request) => {
			const taken = (await log.read()).some((e) => e.type === "task.created");
			if (taken || calls >= (o.maxCalls ?? 4)) {
				stop.abort();
				return { text: "", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 } };
			}
			calls++;
			try {
				const response = await o.model.complete(request);
				raw.push([response.text, ...response.toolCalls.map((c) => `[${c.name}] ${typeof c.input === "string" ? c.input : JSON.stringify(c.input)}`)].filter(Boolean).join("\n"));
				return response;
			} catch (err) {
				failed = err instanceof Error ? err.message : String(err);
				stop.abort();
				throw err;
			}
		},
	};
	const files = createFileTools({ root: o.root, onFileChanged: () => {} });
	const tools: ToolPort = {
		specs: () => [...files.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> })), { name: "run_command", description: "Runs a shell command in the workspace.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }],
		execute: async () => ({ ok: false, output: "Not run: this is a planning test." }),
	};
	const verifier: VerifierPort = { check: async () => ({ ok: true, detail: `passed: baseline\n${PASSED}` }) };
	try {
		await new HarnessLoop({ runId: "plan", log, model, tools, verifier, workspaceRoot: o.root, writable: true, behavior: o.behavior, system: buildSystemPrompt(o.root, "code"), signal: stop.signal, limits: { maxTurns: 6 } } as ConstructorParameters<typeof HarnessLoop>[0]).run(o.task, undefined, undefined, { plan: true });
	} catch (err) {
		failed ??= stop.signal.aborted ? undefined : err instanceof Error ? err.message : String(err);
	}
	const read = readTry(await log.read(), (Date.now() - started) / 1000);
	return { ...read, raw, ...(failed && read.error ? { error: failed.split("\n")[0]!.slice(0, 200) } : {}) };
}

const median = (xs: number[]): number => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)]! : 0);

export function render(scenario: string, model: string, tries: readonly PlanTry[]): string {
	const ok = tries.filter((t) => !t.error);
	const share = (n: number) => `${n} of ${tries.length}`;
	const rows = [
		["**good plans** (the next five together)", share(tries.filter(isGood).length)],
		["split into 3 or more tasks", share(ok.filter((t) => t.tasks.length >= 3).length)],
		["no task covers more than half", share(ok.filter((t) => t.largest <= 0.5).length)],
		["every requirement covered", share(ok.filter((t) => !t.uncovered.length).length)],
		["every dependency says what for", share(ok.filter((t) => t.explained === t.deps).length)],
		["not one long chain", share(ok.filter((t) => t.tasks.length < 4 || t.depth < t.tasks.length).length)],
		["analysis written", share(ok.filter((t) => t.analysis).length)],
		["right at the first attempt", share(ok.filter((t) => t.sent === 1).length)],
	];
	const plans = tries.map((t, i) => [
		`### Plan ${i + 1}: ${t.error ? `FAILED, ${t.error}` : `${t.tasks.length} task${t.tasks.length === 1 ? "" : "s"}${isGood(t) ? "" : ", not good"}`} (${t.outputTokens} tokens out, ${t.seconds}s)`,
		...t.tasks.map((x) => `- ${x.id} [${(Array.isArray(x.covers) ? x.covers : [x.covers]).filter(Boolean).join(", ")}] ${x.title ?? ""}${x.dependsOn?.length ? `. After ${x.dependsOn.join(", ")}: ${x.needs ?? "(no reason given)"}` : ""}`),
		...(t.uncovered.length ? [`- not covered: ${t.uncovered.join(", ")}`] : []),
		...(t.returned ? ["", `First plan sent back: ${t.returned.replace(/\n+/g, " ")}`] : []),
		// What it wrote, where the plan did not come out right: the reason is in the reply, not in the score.
		...(isGood(t) ? [] : (t.raw ?? []).slice(0, 2).flatMap((r, n) => ["", `Reply ${n + 1} as written:`, "~~~", r.length > 5000 ? `${r.slice(0, 5000)}\n… (${r.length} characters)` : r, "~~~"])),
	].join("\n"));
	return [
		`Plan score: ${tries.length} plans of ${scenario} by ${model}`, "",
		"| | plans |", "|---|---|", ...rows.map(([a, b]) => `| ${a} | ${b} |`), "",
		`Middle values: ${median(ok.map((t) => t.tasks.length))} tasks, ${median(ok.map((t) => t.outputTokens))} tokens out, ${median(ok.map((t) => t.seconds))}s.`,
		"Earlier: one task in 20 of 21 recorded plans; 0 of 10 good asked for in JSON; 3 of 10 in plain text with the first, strict reader.", "", "# The plans", "", plans.join("\n\n"),
	].join("\n");
}

async function main(): Promise<void> {
	const { BASE_URL, ENV, PROVIDER, catalogContextWindow } = await import("./engine");
	const { SCENARIOS, loadProjectRepo } = await import("./scenarios");
	const arg = (k: string) => process.argv.slice(2).find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	const n = Math.max(1, Number(arg("n") ?? 10));
	const modelId = arg("model") ?? "nvidia/nemotron-3.5-lightning";
	const id = arg("scenario") ?? "threadestimator-csv-advanced";
	if (!ENV.KRONYX_EVAL_API_KEY) throw new Error("KRONYX_EVAL_API_KEY is not set in .env.eval.");
	if (!loadProjectRepo()) throw new Error("KRONYX_EVAL_PROJECT_REPO is not set in .env.eval.");
	const scenario = SCENARIOS.find((s) => s.id === id);
	if (!scenario?.prepare) throw new Error(`No scenario ${id} with a project.`);
	const contextWindow = await catalogContextWindow(BASE_URL, ENV.KRONYX_EVAL_API_KEY, modelId);
	const tries: PlanTry[] = [];
	for (let i = 0; i < n; i++) {
		process.stderr.write(`plan ${i + 1}/${n} … `);
		const root = await scenario.prepare();
		const model = createModelAdapter("auto", { providerId: PROVIDER, baseUrl: BASE_URL, apiKey: ENV.KRONYX_EVAL_API_KEY, modelId, store: false, conversations: false, contextWindow });
		const behavior = resolveBehaviorProfile({ providerId: PROVIDER, modelId, profile: "eval", autonomy: (arg("tier") ?? "l1-scaffolded") as "l1-scaffolded", autonomySource: "run", contextWindow, contextWindowSource: contextWindow !== undefined ? "catalog" : undefined, capabilities: model.capabilities });
		const t = await planOnce({ model, behavior: arg("form") === "json" ? { ...behavior, planForm: "json" } : behavior, root, task: scenario.task });
		rmSync(root, { recursive: true, force: true });
		tries.push(t);
		process.stderr.write(`${t.error ?? `${t.tasks.length} tasks`} (${t.seconds}s)\n`);
		// A key or a model that does not work fails the same way every time.
		if (i === 1 && tries.every((x) => x.error && !x.outputTokens)) break;
	}
	const dir = path.join("results", "plan-score");
	mkdirSync(dir, { recursive: true });
	const text = render(id, modelId, tries);
	writeFileSync(path.join(dir, "report.md"), `${text}\n`);
	writeFileSync(path.join(dir, "plans.json"), JSON.stringify(tries, null, 2));
	console.log(`${text.split("\n# The plans")[0]!.trimEnd()}\n\nSend this file: ${path.join(dir, "report.md")}`);
}

if (process.argv[1] && /planScore\.(m?js|ts)$/.test(process.argv[1])) main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
