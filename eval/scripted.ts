/** One run of the real harness, tools, builds and tests with a scripted model in place of a live one. For the walks. */
import * as path from "node:path";
import type { RunnerHost } from "../src/agent/types";
import { assembleToolSet } from "../src/agent/toolSet";
import { assembleHarnessRun } from "../src/harness/assemble";
import type { ModelPort, SessionEvent } from "../src/harness/core/contracts";
import { MemoryEventLog } from "../src/harness/core/eventLog";
import { runHarness } from "../src/harness/core/runner";
import { shellExec } from "../src/harness/tools/exec";
import { createFsReferenceProbe } from "../src/harness/tools/referenceProbe";
import { createFsWorkspaceObserver } from "../src/harness/tools/workspaceObserver";
import { parserOf } from "../src/languages";
import type { TestResults } from "../src/languages/testSummary";
import { createFileTools } from "../src/tools/fileTools";

export interface ScriptedRun {
	outcome: { status: string; reason?: string };
	events: SessionEvent[];
	/** What the user was shown. */
	shown: { type: string; [key: string]: unknown }[];
}

export async function runScripted(root: string, task: string, scripted: ModelPort, maxTurns: number, testResults: TestResults = "text"): Promise<ScriptedRun> {
	const shown: ScriptedRun["shown"] = [];
	const log = new MemoryEventLog(() => Date.now());
	const run = shellExec(root, undefined, testResults);
	const host: RunnerHost = {
		workspaceRoot: root,
		referenceProbe: createFsReferenceProbe(root),
		isDirty: () => false,
		relativePath: (abs) => path.relative(root, abs),
		currentMode: () => "code",
		approvals: { confirm: async () => true },
		emit: () => {},
		ideTools: true,
		tools: async () => createFileTools({ root, onFileChanged: () => {}, syntax: parserOf, testResults }),
	};
	const settings = { providerId: "openrouter", baseUrl: "http://127.0.0.1:9", apiKey: "none", modelId: "nvidia/nemotron-3.5-lightning", profile: "eval", contextWindow: 262_144, autonomy: "l0-supervised", autonomySource: "job" };
	const assembled = await assembleToolSet(host, settings as never, task, () => {}, { repeatGuard: false });
	const assembly = await assembleHarnessRun({
		settings: settings as never, transport: "auto", root, mode: "code", task, log, assembled,
		seams: { confirm: async () => true, check: async () => "allow", shellExec: (c) => run(c), store: false, conversations: false },
	});
	const outcome = await runHarness({
		runId: "walk", sessionId: "walk", log,
		model: { ...scripted, capabilities: assembly.model.capabilities } as ModelPort,
		behavior: assembly.behavior, workspaceRoot: root,
		referenceProbe: createFsReferenceProbe(root), workspaceObserver: createFsWorkspaceObserver(root),
		tools: assembly.toolPort, verifier: assembly.verifier, system: assembly.system,
		...(assembly.postEditCheck ? { postEditCheck: assembly.postEditCheck } : {}),
		...(assembly.inspectSources ? { inspectSources: assembly.inspectSources } : {}),
		nudgeWrites: true, writable: () => true, emit: (e: ScriptedRun["shown"][number]) => { shown.push(e); }, limits: { maxTurns },
	} as never, task, task, { plan: true });
	return { outcome, events: await log.read(), shown };
}
