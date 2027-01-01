import { describe, expect, it } from "vitest";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import type { ModelPort, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";

function scriptedModel(script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>) {
	const model: ModelPort = {
		async complete() {
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.calls ?? next.toolCalls ?? [], usage: next.usage ?? { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model };
}
const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const acting = (...calls: ToolCall[]) => ({ text: "", calls });
const finish = () => ({ text: "done", calls: [] as ToolCall[] });

const tools = (handler: (name: string, input: unknown) => ToolResult | Promise<ToolResult>): ToolPort => ({
	specs: () => ["run_command", "write_file"].map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
	execute: async (name, input) => handler(name, input),
});

const run = async (deps: Omit<ConstructorParameters<typeof HarnessLoop>[0], "runId" | "log">) => {
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r1", log, ...deps });
	await loop.run("implement streaming reads").catch(() => undefined);
	return log.read();
};

const board = (signal: unknown) => [
	{
		id: "t1",
		title: "Implement streaming",
		acceptance: { kind: "none" },
		steps: [
			{ id: "s1", text: "Rewrite the reader", signal: { tool: "write_file", path: "src/main/java/com/x/ExcelReader.java" } },
			{ id: "s2", text: "Compile and run tests; fix any diagnostics or failures", ...(signal !== undefined ? { signal } : {}) },
		],
	},
];

describe("board integrity — no vacuous green", () => {
	it("does not use one write to certify three steps targeting the same production file", async () => {
		const path = "src/Reader.java";
		const signal = { tool: "write_file", path };
		const steps = ["Implement the streaming reader", "Implement formula handling", "Preserve existing output behavior"]
			.map((text, i) => ({ id: `s${i}`, text, signal }));
		const { model } = scriptedModel([
			acting(call("plan", "task_replace", { tasks: [{ id: "reader", title: "Reader", acceptance: { kind: "none" }, steps }] })),
			acting(call("baseline", "run_command", { command: "mvn test" })),
			acting(call("stream", "write_file", { path, content: "class Reader {}" })),
			acting(call("formula", "write_file", { path, content: "class Reader { int value; }" })),
			acting(call("suite", "run_command", { command: "mvn test" })),
			finish(),
		]);
		const events = await run({ model, tools: tools(async () => ({ ok: true, output: "ok" })), writable: true });
		const done = events.flatMap((e) => e.type === "step.updated" && e.taskId === "reader" && e.to === "done" ? [e.callIds] : []);
		expect(done).toEqual([["stream"], ["formula"], ["suite"]]);
	});

	it("one edit can be the evidence for two steps about the same file when the model closes the second explicitly (nemotron r7)", async () => {
		const path = "src/main/java/com/x/ThreadEstimator.java";
		const steps = [
			{ id: "s1", text: "Accept the optional CLI argument", signal: { tool: "edit_file", path } },
			{ id: "s2", text: "Select the reader by file extension", signal: { tool: "edit_file", path } },
		];
		const { model } = scriptedModel([
			acting(call("plan", "task_replace", { tasks: [{ id: "t1", title: "Input", acceptance: { kind: "none" }, steps }] })),
			acting(call("edit", "write_file", { path, content: "class ThreadEstimator { /* both */ }" })),
			acting(call("s2close", "task_step_update", { taskId: "t1", stepId: "s2", status: "done", callIds: [] })),
			finish(),
		]);
		const events = await run({ model, tools: tools(async () => ({ ok: true, output: "ok" })), writable: true });
		const done = events.flatMap((e) => e.type === "step.updated" && e.taskId === "t1" && e.to === "done" ? [`${e.stepId}:${(e.callIds ?? []).join(",")}`] : []);
		expect(done).toEqual(["s1:edit", "s2:edit"]);
	});

	it("a passing acceptance check closes the task's open steps with a note instead of refusing the task close (nemotron r7)", async () => {
		const { model } = scriptedModel([
			acting(call("plan", "task_replace", { tasks: [{ id: "t1", title: "Input", acceptance: { kind: "command", command: "mvn test" }, steps: [
				{ id: "s1", text: "Write the reader", signal: { tool: "write_file", path: "src/x/R.java" } },
				{ id: "s2", text: "Select the reader by extension", signal: { tool: "write_file", path: "src/x/R.java" } },
			] }] })),
			acting(call("edit", "write_file", { path: "src/x/R.java", content: "class R {}" })),
			acting(call("claim", "task_update", { id: "t1", status: "done", reason: "all verified" })),
			finish(),
		]);
		const events = await run({ model, tools: tools(async () => ({ ok: true, output: "ok" })), writable: true, verifier: { check: async () => ({ ok: true, detail: "mvn test passed" }) } } as never);
		expect(events.find((e) => e.type === "tool.finished" && e.callId === "claim")).toMatchObject({ ok: true });
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "step.closed-on-acceptance")).toBe(true);
		expect(events.some((e) => e.type === "task.updated" && (e as { id?: string; to?: string }).id === "t1" && (e as { to?: string }).to === "done")).toBe(true);
	});

	it("repeated identical board calls are not a stuck loop (nemotron r7: the same close repeated until the run paused)", async () => {
		const close = (id: string) => call(id, "task_step_update", { taskId: "t1", stepId: "s2", status: "done", callIds: [] });
		const { model } = scriptedModel([
			acting(call("plan", "task_replace", { tasks: [{ id: "t1", title: "Input", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Write the reader", signal: { tool: "write_file", path: "src/x/R.java" } },
				{ id: "s2", text: "Select the reader by extension", signal: { tool: "run_command", path: "mvn test" } },
			] }] })),
			acting(call("edit", "write_file", { path: "src/x/R.java", content: "class R {}" })),
			acting(close("c1")), acting(close("c2")), acting(close("c3")), acting(close("c4")), acting(close("c5")),
			finish(),
		]);
		const events = await run({ model, tools: tools(async () => ({ ok: true, output: "ok" })), writable: true });
		expect(events.some((e) => e.type === "run.status" && (e as { status?: string }).status === "paused" && /stuck/.test(String((e as { reason?: string }).reason ?? "")))).toBe(false);
	});

	it("a verification step is not re-closed on an earlier passing build after a later build failed (nemotron r8: t4/s1 re-closed five times)", async () => {
		let runs = 0;
		const { model } = scriptedModel([
			acting(call("plan", "task_replace", { tasks: [{ id: "t1", title: "Build", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Write the reader", signal: { tool: "write_file", path: "src/x/R.java" } },
				{ id: "s2", text: "Compile the project", signal: { tool: "run_command", path: "mvn -q compile" } },
			] }] })),
			acting(call("edit", "write_file", { path: "src/x/R.java", content: "class R {}" })),
			acting(call("pass", "run_command", { command: "mvn -q compile" })),
			acting(call("fail", "run_command", { command: "mvn -q compile" })),
			acting(call("claim", "task_step_update", { taskId: "t1", stepId: "s2", status: "done", callIds: [] })),
			finish(),
		]);
		const events = await run({ model, tools: tools(async () => (++runs === 3 ? { ok: false, output: "exit 1" } : { ok: true, output: "exit 0" })), writable: true });
		const s2Done = events.flatMap((e) => e.type === "step.updated" && e.taskId === "t1" && e.stepId === "s2" && e.to === "done" ? [e.callIds] : []);
		// Closed by the build that passed, and not again after the one that failed.
		expect(s2Done).toEqual([["pass"]]);
	});

	it("a retroactive read step closes on reads made before the replan (step-replay: kimi code-multiply-r3)", async () => {
		const t: ToolPort = {
			specs: () => ["read_file", "edit_file"].map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
			execute: async () => ({ ok: true, output: "function add(a, b) { return a + b; }" }),
		};
		const { model } = scriptedModel([
			acting(call("look", "read_file", { path: "calculator.js" })),
			acting(call("plan", "task_replace", { tasks: [{ id: "t1", title: "Add multiply", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Explore workspace and existing calculator files", signal: { tool: "read_file" } },
				{ id: "s2", text: "Add multiply to calculator.js", signal: { tool: "edit_file", path: "calculator.js" } },
			] }] })),
			acting(call("w", "edit_file", { path: "calculator.js", edits: [] })),
			finish(),
		]);
		const events = await run({ model, tools: t, writable: true });
		const closes = events.flatMap((e) => e.type === "step.updated" && e.taskId === "t1" && e.to === "done" ? [[e.stepId, e.callIds]] : []);
		// The reconnaissance read predates the replan yet is the step's evidence; a write is never cited for it.
		expect(closes).toContainEqual(["s1", ["look"]]);
		expect(closes).toContainEqual(["s2", ["w"]]);
	});

	it("a pathless run_command signal never auto-closes on an arbitrary passing command", async () => {
		const script = [
			acting(call("r", "task_replace", { tasks: board({ tool: "run_command" }) })),
			acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "class ExcelReader {}" })),
			acting(call("c", "run_command", { command: "mvn compile" })),
			finish(),
		];
		const t = tools(async () => ({ ok: true, output: "BUILD SUCCESS" }));
		const events = await run({ model: scriptedModel(script).model as never, tools: t, writable: true, workspaceRoot: "/ws" });
		const closes = events.filter(
			(e) => e.type === "step.updated" && (e as { stepId?: string }).stepId === "s2" && (e as { to?: string }).to === "done",
		);
		expect(closes).toEqual([]);
	});

	it("harness reopens a verification step contradicted by a later same-family failure", async () => {
		let failTests = false;
		const t = tools(async (name, input) => {
			if (name !== "run_command") return { ok: true, output: "ok" };
			const cmd = String((input as { command?: string }).command ?? "");
			if (cmd.includes("test")) return failTests ? { ok: false, output: "[ERROR] Tests run: 11, Errors: 10 — a real failure" } : { ok: true, output: "Tests run: 11, Errors: 0" };
			return { ok: true, output: "BUILD SUCCESS" };
		});
		const script = [
			acting(call("r", "task_replace", { tasks: board({ tool: "run_command", path: "mvn test" }) })),
			acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "v1" })),
			acting(call("c1", "run_command", { command: "mvn test" })), // passes — closes s2
			acting(call("w2", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "v2" })),
			acting(call("c2", "run_command", { command: "mvn test" })), // fails — must reopen s2
			finish(),
		];
		const model: ModelPort = {
			async complete() {
				const next = script.shift();
				if (!next) throw new Error("over-scripted");
				if (next.calls?.some((c) => c.callId === "c2")) failTests = true;
				return { text: "", toolCalls: next.calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const events = await run({ model: model as never, tools: t, writable: true, workspaceRoot: "/ws" });
		const s2done = events.find((e) => e.type === "step.updated" && (e as { stepId?: string }).stepId === "s2" && (e as { to?: string }).to === "done");
		expect(s2done).toBeTruthy();
		const reopen = events.find(
			(e) => e.type === "step.updated" && (e as { stepId?: string }).stepId === "s2" && (e as { to?: string }).to === "in_progress" && String((e as { reason?: string }).reason ?? "").startsWith("reopened:"),
		);
		expect(reopen).toBeTruthy();
	});

	it("reopening two done steps of one task does not reopen the task twice (v11: 'already in_progress' failed the run)", async () => {
		let failTests = false;
		const t = tools(async (name, input) => {
			if (name !== "run_command") return { ok: true, output: "ok" };
			const cmd = String((input as { command?: string }).command ?? "");
			if (cmd.includes("test")) return failTests ? { ok: false, output: "[ERROR] Tests run: 11, Errors: 10 — a real failure" } : { ok: true, output: "Tests run: 11, Errors: 0" };
			return { ok: true, output: "BUILD SUCCESS" };
		});
		const twoSteps = [{
			id: "t1",
			title: "Ship it",
			acceptance: { kind: "none" },
			dependsOn: [],
			steps: [
				{ id: "s1", text: "Write the file", signal: { tool: "write_file", path: "src/main/java/com/x/ExcelReader.java" } },
				{ id: "s2", text: "Run `mvn test`", signal: { tool: "run_command", path: "mvn test" } },
				{ id: "s3", text: "Run `mvn test -Dtest=ExcelReaderTest`", signal: { tool: "run_command", path: "mvn test -Dtest=ExcelReaderTest" } },
			],
		}];
		const script = [
			acting(call("r", "task_replace", { tasks: twoSteps })),
			acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "v1" })),
			acting(call("c1", "run_command", { command: "mvn test" })), // passes — closes s2 (first hit only)
			acting(call("c1b", "run_command", { command: "mvn test -Dtest=ExcelReaderTest" })), // passes — closes s3
			acting(call("w2", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "v2" })),
			acting(call("c2", "run_command", { command: "mvn test" })), // fails — reopens both
			finish(),
		];
		const model: ModelPort = {
			async complete() {
				const next = script.shift() ?? { text: "done", calls: [] };
				if (next.calls?.some((c) => c.callId === "c2")) failTests = true;
				return { text: "", toolCalls: next.calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const events = await run({ model: model as never, tools: t, writable: true, workspaceRoot: "/ws" });
		const failed = events.find((e) => e.type === "run.status" && (e as { status?: string }).status === "failed");
		expect(failed).toBeUndefined();
		const reopened = events.filter((e) => e.type === "step.updated" && String((e as { reason?: string }).reason ?? "").startsWith("reopened:"));
		expect(reopened.length).toBeGreaterThanOrEqual(1);
	});

	it("momentum says finish only when every acceptance check has passed; pending checks are named (csv-solar-v15 seq 184)", async () => {
		const t = tools(async (name, _input) => {
			if (name !== "run_command") return { ok: true, output: "ok" };
			return { ok: true, output: "BUILD SUCCESS" };
		});
		const board = [{
			id: "t1",
			title: "Write it",
			acceptance: { kind: "command", command: "mvn test" },
			dependsOn: [],
			steps: [{ id: "s1", text: "Write the file", signal: { tool: "write_file", path: "src/main/java/com/x/ExcelReader.java" } }],
		}];
		const script = [
			acting(call("r", "task_replace", { tasks: board })),
			acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "v1" })),
			finish(),
		];
		const model: ModelPort = {
			async complete() {
				const next = script.shift() ?? { text: "done", calls: [] };
				return { text: "", toolCalls: next.calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const events = await run({ model: model as never, tools: t, writable: true, workspaceRoot: "/ws" });
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "completion.momentum") as { text?: string } | undefined;
		expect(note).toBeTruthy();
		expect(note!.text).toContain("have not passed yet");
		expect(note!.text).toContain("`mvn test`");
		expect(note!.text).not.toContain("nothing further changes the outcome");
	});

	it("a sketch with no command acceptance is never a pending check in momentum (csv-solar-v16 seq 245)", async () => {
		const t = tools(async () => ({ ok: true, output: "ok" }));
		const board = [{
			id: "t1",
			title: "Write it",
			acceptance: { kind: "none" },
			dependsOn: [],
			steps: [{ id: "s1", text: "Write the file", signal: { tool: "write_file", path: "src/main/java/com/x/ExcelReader.java" } }],
		}];
		const script = [
			acting(call("r", "task_replace", { tasks: board })),
			acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "v1" })),
			finish(),
		];
		const model: ModelPort = {
			async complete() {
				const next = script.shift() ?? { text: "done", calls: [] };
				return { text: "", toolCalls: next.calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const events = await run({ model: model as never, tools: t, writable: true, workspaceRoot: "/ws" });
		const notes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "completion.momentum") as { text?: string }[];
		for (const n of notes) expect(n.text ?? "").not.toContain("have not passed yet");
	});

	it("a failing mvn test does NOT reopen a step that only certified mvn compile", async () => {
		const t = tools(async (name, input) => {
			if (name !== "run_command") return { ok: true, output: "ok" };
			const cmd = String((input as { command?: string }).command ?? "");
			if (cmd.includes("test")) return { ok: false, output: "[ERROR] Tests run: 11, Errors: 10 — failure" };
			return { ok: true, output: "BUILD SUCCESS" };
		});
		const script = [
			acting(call("r", "task_replace", { tasks: board({ tool: "run_command", path: "mvn compile" }) })),
			acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "v1" })),
			acting(call("c1", "run_command", { command: "mvn compile" })), // passes — closes s2 (compile-certified)
			acting(call("c2", "run_command", { command: "mvn test" })), // fails — different family
			finish(),
		];
		const events = await run({ model: scriptedModel(script).model as never, tools: t, writable: true, workspaceRoot: "/ws" });
		const s2done = events.find((e) => e.type === "step.updated" && (e as { stepId?: string }).stepId === "s2" && (e as { to?: string }).to === "done");
		expect(s2done).toBeTruthy();
		const reopen = events.find(
			(e) => e.type === "step.updated" && (e as { stepId?: string }).stepId === "s2" && (e as { to?: string }).to === "in_progress" && String((e as { reason?: string }).reason ?? "").startsWith("reopened:"),
		);
		expect(reopen).toBeUndefined();
	});
});
