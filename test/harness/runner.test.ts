import { describe, expect, it } from "vitest";
import type { RunViewEvent } from "../../src/agent/runner";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { toViewEvents } from "../../src/harness/core/runner";

const meta = { at: 1, runId: "r" };
const tracker = () => ({ turn: 0, runStart: 0, lastText: "", starts: new Map<string, number>(), usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, taskTitles: new Map<string, string>(), taskSteps: new Map<string, Map<string, string>>(), blocked: [] as string[] });
const map = (e: SessionEvent) => toViewEvents(e, tracker(), 50) as RunViewEvent[];
const mapDebug = (e: SessionEvent) => toViewEvents(e, tracker(), 50, true) as RunViewEvent[];

describe("harness event to run-view mapping", () => {
	it("maps a paused run to a paused finish with a resume hint", () => {
		const out = map({ ...meta, seq: 1, type: "run.status", status: "paused", reason: "open_tasks" });
		expect(out).toEqual([{ type: "run-finished", status: "paused", text: "Paused (open_tasks). Send a message to continue.", iterations: 0 }]);
	});

	it("a pause waiting on a question shows the question, not a limit-stop line; a later pause does not reuse it", () => {
		const st = { turn: 0, runStart: 0, lastText: "", starts: new Map(), usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, taskTitles: new Map(), taskSteps: new Map(), blocked: [] } as never;
		const question = { question: "I'm stuck: `mvn test` has failed 6 times over 31 turns. Do you know what's wrong?", options: ["Keep trying a different approach", "Stop here — I'll take it from here"] };
		expect(toViewEvents({ type: "user.question", seq: 1, at: 0, runId: "r1", questions: [question] } as never, st, 50)).toEqual([]);
		const [paused] = toViewEvents({ type: "run.status", seq: 2, at: 0, runId: "r1", status: "paused", reason: `needs input: ${question.question}` } as never, st, 50) as unknown as Array<{ text: string; questions?: unknown }>;
		expect(paused!.text).toBe(`${question.question}\n   Options: Keep trying a different approach · Stop here — I'll take it from here\n\nReply to continue — your answer goes straight to the run.`);
		expect(paused!.questions).toEqual([question]);
		toViewEvents({ type: "run.status", seq: 3, at: 0, runId: "r1", status: "running" } as never, st, 50);
		const [later] = toViewEvents({ type: "run.status", seq: 4, at: 0, runId: "r1", status: "paused", reason: "max_turns" } as never, st, 50) as unknown as Array<{ text: string }>;
		expect(later!.text).toBe("Stopped at the turn limit after 0 turns. Send a message to continue.");
	});

	it("maps a failed run to run-failed with classification", () => {
		const out = map({ ...meta, seq: 2, type: "run.status", status: "failed", reason: "rate limit exceeded" });
		expect(out[0]).toMatchObject({ type: "run-failed", error: "rate limit exceeded", errorKind: "rate_limit", retryable: true });
	});

	it("maps a loop warning and a refused finish to visible info lines", () => {
		expect(map({ ...meta, seq: 3, type: "loop.verdict", level: "warn", fingerprint: "x", reason: "repeat" })).toEqual([{ type: "info", text: "Loop control: warn (repeat)" }]);
		expect(map({ ...meta, seq: 4, type: "stop.refused", openTaskIds: ["a"] })[0]).toMatchObject({ type: "info" });
	});

	it("keeps quiet loop verdicts out of the timeline", () => {
		expect(map({ ...meta, seq: 5, type: "loop.verdict", level: "none", fingerprint: "x" })).toEqual([]);
	});

	it("maps a verifier result to a check line", () => {
		expect(map({ ...meta, seq: 6, type: "verifier.result", taskId: "a", ok: false, detail: "suite red" })[0]).toMatchObject({ type: "check", ok: false, output: "suite red" });
	});

	it("the harness's own actions become harness steps", () => {
		const build = map({ ...meta, seq: 20, type: "harness.check", check: "build", files: ["src/main/java/x/Main.java"], command: "mvn -q test-compile", ok: false, durationMs: 3100, output: "[ERROR] x" } as SessionEvent);
		expect(build).toEqual([{ type: "harness-step", kind: "build", title: "Built after the edit to Main.java: `mvn -q test-compile`", ok: false, durationMs: 3100, detail: "[ERROR] x" }]);
		const hints = map({ ...meta, seq: 21, type: "compile.hints", forSeq: 20, hints: [{ path: "src/main/java/x/Main.java", line: 70, error: "';' expected", fix: "Write it as `else if (…)`." }] } as SessionEvent);
		expect(hints[0]).toMatchObject({ type: "harness-step", kind: "hints", title: "Read the build errors: line 70", detail: "Main.java line 70 (';' expected): Write it as `else if (…)`." });
		const facts = map({ ...meta, seq: 22, type: "run.facts", text: "Project facts\nBaseline check, before any change: `mvn -q test` passes, 4s.", files: [{ path: "a", block: "x" }] } as SessionEvent);
		expect(facts[0]).toMatchObject({ kind: "facts", title: "Read the project (1 file shown whole) · baseline `mvn -q test` passes" });
		expect(map({ ...meta, seq: 23, type: "requirement.status", id: "r1", status: "open", reason: "no check" } as SessionEvent)).toEqual([]);
		expect(map({ ...meta, seq: 24, type: "requirement.status", id: "r1", status: "met", reason: "passed" } as SessionEvent)[0]).toMatchObject({ kind: "requirement", title: "Requirement r1 met", ok: true });
		expect(map({ ...meta, seq: 25, type: "example.result", command: "java x.Main a.csv", ok: true, output: "row" } as SessionEvent)[0]).toMatchObject({ kind: "example", ok: true, detail: "$ java x.Main a.csv\nrow" });
		expect(map({ ...meta, seq: 26, type: "workspace.changed", callId: "c1", changes: [] } as SessionEvent)).toEqual([]);
	});

	it("shows the steer rule id only in debug mode", () => {
		const e = { ...meta, seq: 7, type: "steer.note", rule: "reads.wander", text: "Still exploring." } as SessionEvent;
		expect(map(e)[0]).toMatchObject({ type: "info", text: "Still exploring." });
		expect(mapDebug(e)[0]).toMatchObject({ type: "info", text: "[reads.wander] Still exploring.", meta: { kind: "harness", rule: "reads.wander" } });
	});

	it("emits a per-turn token line only in debug mode", () => {
		const e = {
			...meta,
			seq: 8,
			type: "model.response",
			turn: 3,
			text: "",
			toolCalls: [{ callId: "c", name: "read_file", input: {} }],
			usage: { inputTokens: 45_000, outputTokens: 900, cachedTokens: 0 },
		} as SessionEvent;
		expect(map(e).some((v) => v.type === "info")).toBe(false);
		expect(mapDebug(e).at(-1)).toMatchObject({ type: "info", text: "turn 3 — 45.0K in / 900 out · 1 call", meta: { kind: "harness" } });
	});

	it("surfaces recaps and clears as info lines", () => {
		const recap = { ...meta, seq: 9, type: "context.recap", covers: 8, text: "brief" } as SessionEvent;
		const cleared = { ...meta, seq: 10, type: "context.cleared" } as SessionEvent;
		expect(map(recap)[0]).toMatchObject({ type: "info", text: "Context compacted — recap covers the first 8 messages." });
		expect(map(cleared)[0]).toMatchObject({ type: "info", text: "context cleared" });
	});
});

describe("completion suggestions", () => {
	it("extracts the fenced suggestions block and strips it from the summary", async () => {
		const { extractSuggestions } = await import("../../src/harness/core/runner");
		const text = "All six phases are done.\n\n```suggestions\n[\"Add the estimation formula\", \"Export results to CSV\"]\n```\n";
		const out = extractSuggestions(text);
		expect(out.suggestions).toEqual(["Add the estimation formula", "Export results to CSV"]);
		expect(out.text).toBe("All six phases are done.");
	});

	it("ignores malformed or absent blocks without touching the text", async () => {
		const { extractSuggestions } = await import("../../src/harness/core/runner");
		expect(extractSuggestions("plain summary").suggestions).toEqual([]);
		expect(extractSuggestions("summary\n```suggestions\nnot json\n```\n").suggestions).toEqual([]);
		expect(extractSuggestions("summary\n```suggestions\nnot json\n```\n").text).toContain("summary");
	});

	it("a completed run carries model suggestions in run-finished", () => {
		const t = tracker();
		t.lastText = "Work done.\n```suggestions\n[\"commit it\"]\n```\n";
		const out = toViewEvents({ ...meta, seq: 3, type: "run.status", status: "completed" }, t, 50) as RunViewEvent[];
		expect(out[0]).toMatchObject({ type: "run-finished", status: "completed", text: "Work done.", suggestions: ["commit it"] });
	});

	it("blocked tasks become deterministic suggestions even without a model block", () => {
		const t = tracker();
		toViewEvents({ ...meta, seq: 1, type: "task.created", task: { id: "t1", title: "wire the exporter", acceptance: { kind: "none" }, dependsOn: [], status: "pending", steps: [], callIds: [], evidence: [] } as never }, t, 50);
		toViewEvents({ ...meta, seq: 2, type: "task.updated", id: "t1", to: "blocked" }, t, 50);
		t.lastText = "Ended early.";
		const out = toViewEvents({ ...meta, seq: 3, type: "run.status", status: "completed" }, t, 50) as RunViewEvent[];
		expect((out[0] as { suggestions?: string[] }).suggestions).toEqual(["Finish the blocked work: wire the exporter"]);
	});
});

describe("board echo stripping", () => {
	it("strips board-render echo lines and their header from assistant text", async () => {
		const { stripBoardEchoes } = await import("../../src/harness/core/runner");
		const text = [
			"Here is the state you asked about.",
			"",
			"Current board state (read-only finish plan)",
			"- t1 [in_progress] Survey feature directions and prioritization",
			"  - s1 [in_progress] Review existing feature set, user needs, and gaps",
			"  - s2 [pending] Identify high-potential feature ideas",
			"- t2 [pending] Define success metrics",
			"",
			"The analysis itself follows.",
		].join("\n");
		const out = stripBoardEchoes(text);
		expect(out).not.toContain("t1 [in_progress]");
		expect(out).not.toContain("s1 [in_progress]");
		expect(out).not.toContain("Current board state");
		expect(out).toContain("Here is the state you asked about.");
		expect(out).toContain("The analysis itself follows.");
	});

	it("strips gemini-native tool_code leak lines from user-facing text", async () => {
		const { stripBoardEchoes } = await import("../../src/harness/core/runner");
		// exact production specimens — gemini writing its native call format as text
		const bare = stripBoardEchoes("I will mark the step now.\ntool_code\nprint(default_api.task_step_update(status='done', taskId='inv22', stepId='s1'))\n");
		expect(bare).not.toContain("default_api");
		expect(bare).not.toContain("tool_code");
		expect(bare).toContain("I will mark the step now.");
		const inline = stripBoardEchoes("Trying once more.\nprint(default_api.task_step_update(status = \"in_progress\", stepId = \"s3\", taskId = \"inv22\"))\nThat is all.");
		expect(inline).not.toContain("default_api");
		expect(inline).toContain("Trying once more.");
		expect(inline).toContain("That is all.");
	});

	it("leaves ordinary content and mentions of ids without status brackets untouched", async () => {
		const { stripBoardEchoes } = await import("../../src/harness/core/runner");
		const text = "## Features\n- F1: caching layer — speeds up estimates\n- F2: CSV export";
		expect(stripBoardEchoes(text)).toBe(text);
	});

	it("keeps the original when stripping would empty the text", async () => {
		const { stripBoardEchoes } = await import("../../src/harness/core/runner");
		const text = "- t1 [in_progress] Only the board\n  - s1 [pending] and its step";
		expect(stripBoardEchoes(text)).toBe(text);
	});

	it("model.response assistant-text is echo-stripped before surfacing", () => {
		const e = {
			...meta,
			seq: 20,
			type: "model.response",
			turn: 2,
			text: "Plan follows.\n\n- t1 [in_progress] Survey\n  - s1 [pending] steps",
			toolCalls: [],
		} as SessionEvent;
		const out = map(e);
		const line = out.find((v) => v.type === "assistant-text") as { text: string } | undefined;
		expect(line?.text).toContain("Plan follows.");
		expect(line?.text ?? "").not.toContain("[in_progress]");
	});
});

describe("blocked reason translation", () => {
	const created = {
		...meta,
		seq: 30,
		type: "task.created",
		task: {
			id: "t1",
			title: "Survey feature directions",
			acceptance: { kind: "none" },
			dependsOn: [],
			status: "pending",
			callIds: [],
			evidence: [],
			steps: [
				{ id: "s1", text: "Review existing feature set", status: "pending", callIds: [] },
				{ id: "s2", text: "Prioritize the ideas", status: "pending", callIds: [] },
			],
		},
	} as SessionEvent;

	it("translates stranded-signal reasons into step text the user can read", () => {
		const t = tracker();
		toViewEvents(created, t, 50);
		const out = toViewEvents({ ...meta, seq: 31, type: "task.updated", id: "t1", to: "blocked", reason: "signaled step(s) never completed: s1, s2" }, t, 50) as RunViewEvent[];
		expect(out[0]).toMatchObject({
			type: "info",
			text: 'Task "Survey feature directions" is blocked — these steps were never performed: "Review existing feature set"; "Prioritize the ideas"',
		});
	});

	it("translates dependency-cascade reasons with the dependency title", () => {
		const t = tracker();
		toViewEvents(created, t, 50);
		toViewEvents({ ...meta, seq: 32, type: "task.created", task: { id: "t2", title: "Define metrics", acceptance: { kind: "none" }, dependsOn: ["t1"], status: "pending", steps: [], callIds: [], evidence: [] } as never }, t, 50);
		const out = toViewEvents({ ...meta, seq: 33, type: "task.updated", id: "t2", to: "blocked", reason: "dependency t1 is blocked" }, t, 50) as RunViewEvent[];
		expect((out[0] as { text: string }).text).toBe('Task "Define metrics" is blocked — it depends on "Survey feature directions", which is blocked');
	});

	it("translates read-only run-end reasons without internal phrasing", () => {
		const t = tracker();
		toViewEvents(created, t, 50);
		const out = toViewEvents({ ...meta, seq: 34, type: "task.updated", id: "t1", to: "blocked", reason: "read-only run ended — implementation belongs to a code-mode run" }, t, 50) as RunViewEvent[];
		expect((out[0] as { text: string }).text).toBe('Task "Survey feature directions" is blocked — it needs a code-mode run — this run was read-only');
	});
});

describe("model calls in the chat", () => {
	it("turns model.request into a model-call row and model.response into its reply, paired by turn", () => {
		const request = map({ type: "model.request", turn: 3, payloadMode: "stateless", system: "SYS", messages: [{ role: "user", content: "hi" }], tools: ["read_file"] } as never);
		expect(request).toEqual([{ type: "model-call", turn: 3, system: "SYS", messages: [{ role: "user", content: "hi" }], tools: ["read_file"] }]);
		const reply = map({ type: "model.response", turn: 3, text: "Reading it.", toolCalls: [{ callId: "c", name: "read_file", input: {} }], usage: { inputTokens: 900, outputTokens: 12, cachedTokens: 0 } } as never);
		expect(reply).toContainEqual(expect.objectContaining({ type: "model-reply", turn: 3, text: "Reading it.", toolCalls: ["read_file"], usage: { inputTokens: 900, outputTokens: 12, cachedTokens: 0 } }));
		// The raw response travels with the reply for the ⓘ pane.
		expect(reply.find((e: { type: string; turn?: number }) => e.type === "model-reply" && e.turn === 3)).toHaveProperty("response.toolCalls");
	});
});

describe("the plan table in the chat", () => {
	it("shows once after a burst of plan changes, with the plan's live tasks", async () => {
		const { toViewEvents } = await import("../../src/harness/core/runner");
		const st = { turn: 0, runStart: 0, lastText: "", starts: new Map(), usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, taskTitles: new Map(), taskSteps: new Map(), blocked: [] } as never;
		let seq = 0;
		const ev = (e: object) => ({ ...e, seq: ++seq, at: seq, runId: "r" }) as never;
		const task = (id: string, extra: object = {}) => ({ id, title: `T ${id}`, acceptance: { kind: "command", command: "mvn -q compile && mvn -q test" }, dependsOn: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "Write it", status: "pending", callIds: [] }], covers: ["r1"], checks: [{ kind: "run", command: 'mvn -q compile && java -cp "x" a.T in.csv', expect: ["row"] }], ...extra });
		const views = [
			ev({ type: "task.created", task: task("inv1") }),
			ev({ type: "steer.note", rule: "x", text: "n" }),
			ev({ type: "task.updated", id: "inv1", to: "stale" }),
			ev({ type: "task.created", task: task("t1") }),
			ev({ type: "task.created", task: task("example", { dependsOn: ["t1"] }) }),
			ev({ type: "task.created", task: task("x1", { origin: "divergence" }) }),
			ev({ type: "tool.finished", callId: "c", name: "task_replace", ok: true, output: "ok" }),
			ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "done", callIds: [] }),
			ev({ type: "tool.finished", callId: "d", name: "write_file", ok: true, output: "ok" }),
		].flatMap((e) => toViewEvents(e, st, 0)).filter((v) => (v as { type: string }).type === "plan-table") as Array<{ version: number; tasks: Array<{ id: string; by: string; checks: string[]; acceptance?: string }>; superseded: number }>;
		expect(views.map((v) => v.version)).toEqual([1, 2]);
		expect(views[1]!.tasks.map((t) => t.id)).toEqual(["t1", "example"]);
		expect(views[1]!.superseded).toBe(1);
		expect(views[1]!.tasks[1]!.by).toBe("harness");
		expect(views[1]!.tasks[0]!.checks).toEqual(['`java a.T in.csv` succeeds showing "row"']);
		expect(views[1]!.tasks[0]!.acceptance).toBe("mvn -q test");
	});
});
