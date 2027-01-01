import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec, VerifierPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { DEFAULT_LIMITS, HarnessLoop, type HarnessDeps, type HarnessLimits } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { classifyRunError } from "../../src/agent/errorKind";
import { shouldStall } from "../../src/ui/evalStall";

/** A model that replays a fixed script of responses, one per call. */
function scriptedModel(script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>) {
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request) {
			requests.push(request);
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.calls ?? next.toolCalls ?? [], usage: next.usage ?? { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model, requests, remaining: () => script.length };
}

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const finish = (text = "done") => ({ text, calls: [] as ToolCall[] });
const acting = (...calls: ToolCall[]) => ({ text: "", calls });
const askUser = (question: string) => acting(call(`q-${question.length}`, "ask_user", { questions: [{ question }] }));

function fakeTools(specs: ToolSpec[] = [], handler: (name: string, input: unknown) => ToolResult | Promise<ToolResult> = () => ({ ok: true, output: "ok" })) {
	const tools: ToolPort = {
		specs: () => specs,
		execute: async (name, input) => handler(name, input),
	};
	return tools;
}

const passingVerifier: VerifierPort = { check: async () => ({ ok: true, detail: "suite passed" }) };
const noopSpec: ToolSpec = { name: "noop", description: "", inputSchema: {} };

function harness(opts: { script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>; deps?: Partial<HarnessDeps>; limits?: Partial<HarnessLimits>; model?: ModelPort }) {
	const scripted = opts.model ? { model: opts.model, requests: [] as ModelRequest[], remaining: () => 0 } : scriptedModel(opts.script);
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools([noopSpec]), verifier: passingVerifier, limits: opts.limits, ...(opts.deps ?? {}) });
	return { loop, log, scripted };
}

describe("answerQuestion (unattended question pauses)", () => {
	it("answers a question-ending turn in-loop with a user.input event and continues", async () => {
		const { loop, log } = harness({
			script: [{ text: "Should I keep going?" }, finish("proceeded")],
			deps: { answerQuestion: async (q) => (q ? "Proceed with your best judgment." : undefined) },
		});
		const outcome = await loop.run("do the thing");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const injected = events.filter((e) => e.type === "user.input");
		expect(injected.length).toBe(2); // the original task + the injected answer
		expect(injected[1]).toMatchObject({ text: "Proceed with your best judgment." });
		expect(events.some((e) => e.type === "run.status" && e.status === "paused")).toBe(false);
	});

	it("answers an ask_user tool call the same way instead of pausing", async () => {
		const { loop, log } = harness({
			script: [askUser("Which file should I edit?"), finish("edited it")],
			deps: { answerQuestion: async () => "Proceed." },
		});
		const outcome = await loop.run("do the thing");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.some((e) => e.type === "user.question")).toBe(true);
		expect(events.filter((e) => e.type === "user.input").length).toBe(2);
	});

	it("a question about which test file to write is answered from the project, once", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "ask-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		writeFileSync(path.join(root, "pom.xml"), "<project/>");
		writeFileSync(path.join(root, "src/main/java/x/App.java"), "package x;\npublic class App {\n    public static void main(String[] args) {\n    }\n}\n");
		const ask = (options: string[], id: string) => acting(call(id, "ask_user", { questions: [{ question: "Which file?", options }] }));
		const both = ["Add to ReaderTest.java", "Create new AppTest.java"];
		const { loop, log } = harness({ script: [ask(both, "a"), ask(both, "b")], deps: { workspaceRoot: root } });
		const outcome = await loop.run("do the thing");
		const events = await log.read();
		const answers = events.flatMap((e) => (e.type === "tool.finished" ? [e.output] : []));
		expect(answers[0]).toContain("the tests of App go in src/test/java/x/AppTest.java. Create that file now");
		expect(events.filter((e) => e.type === "user.question")).toHaveLength(1);
		expect(outcome.status).toBe("paused");
	});

	it("any other question still pauses the run", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "ask-"));
		const { loop, log } = harness({ script: [acting(call("a", "ask_user", { questions: [{ question: "Drop the old format?", options: ["Yes", "No"] }] }))], deps: { workspaceRoot: root } });
		expect((await loop.run("do the thing")).status).toBe("paused");
		expect((await log.read()).some((e) => e.type === "user.question")).toBe(true);
	});

	it("pauses 'question' on the 4th unanswered need (cap 3)", async () => {
		const { loop } = harness({
			script: [{ text: "one?" }, { text: "two?" }, { text: "three?" }, { text: "four?" }],
			deps: { answerQuestion: async () => "go on" },
		});
		const outcome = await loop.run("do the thing");
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toBe("question");
	});

	it("pauses 'question' as today when no answerQuestion dep is supplied", async () => {
		const { loop, log } = harness({ script: [{ text: "Well?" }] });
		const outcome = await loop.run("do the thing");
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toBe("question");
		expect((await log.read()).filter((e) => e.type === "user.input").length).toBe(1);
	});

	it("pauses when the dep returns undefined", async () => {
		const { loop } = harness({ script: [{ text: "Hmm?" }], deps: { answerQuestion: async () => undefined } });
		const outcome = await loop.run("do the thing");
		expect(outcome).toMatchObject({ status: "paused", reason: "question" });
	});
});

describe("model network retry", () => {
	it("classifies dropped-connection messages as retryable network errors", () => {
		for (const m of ["fetch failed", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET", "socket hang up", "terminated"]) {
			expect(classifyRunError(m)).toEqual({ errorKind: "network", retryable: true });
		}
		expect(classifyRunError("rate limit exceeded").errorKind).not.toBe("network");
	});

	it("retries a fetch that throws TypeError('fetch failed') and then succeeds", async () => {
		const { postStream } = await import("../../src/agent/openaiWire");
		let count = 0;
		const original = globalThis.fetch;
		globalThis.fetch = (async () => {
			count++;
			if (count === 1) throw new TypeError("fetch failed");
			return new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;
		try {
			const body = await postStream("https://example.test/v1/chat/completions", "k", { model: "m" });
			expect(body).toBeTruthy();
			expect(count).toBe(2);
		} finally {
			globalThis.fetch = original;
		}
	}, 10_000);

	it("completes a run after one ModelCall network failure, logging harness.error", async () => {
		vi.useFakeTimers();
		try {
			let calls = 0;
			const model: ModelPort = {
				async complete() {
					calls++;
					if (calls === 1) throw new TypeError("fetch failed");
					return { text: "done", toolCalls: [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
				},
			};
			const { loop, log } = harness({ script: [], model });
			const p = loop.run("go");
			await vi.advanceTimersByTimeAsync(5_000);
			const outcome = await p;
			expect(outcome.status).toBe("completed");
			expect(calls).toBe(2);
			const events = await log.read();
			expect(events.filter((e) => e.type === "harness.error" && (e as { site?: string }).site === "model.network-retry").length).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails the run after four consecutive network failures", async () => {
		vi.useFakeTimers();
		try {
			const model: ModelPort = {
				async complete() {
					throw new TypeError("fetch failed");
				},
			};
			const { loop, log } = harness({ script: [], model });
			const p = loop.run("go");
			await vi.advanceTimersByTimeAsync(60_000);
			const outcome = await p;
			expect(outcome.status).toBe("failed");
			const events = await log.read();
			expect(events.filter((e) => e.type === "harness.error" && (e as { site?: string }).site === "model.network-retry").length).toBe(3);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("inputTokenCeiling", () => {
	const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 10, cachedTokens: 0 });
	const turns = (n: number, each = 100): Array<Partial<ModelResponse> & { calls?: ToolCall[] }> =>
		Array.from({ length: n }, (_, i) => ({ text: "", calls: [call(`n${i}`, "noop", {})], usage: usage(each) }));

	it("pauses with a budget reason and a budget.ceiling note when spend reaches the ceiling", async () => {
		const { loop, log } = harness({
			script: [...turns(6), finish()],
			deps: { behavior: { ...defaultBehavior(), inputTokenCeiling: 500 } },
		});
		const outcome = await loop.run("do work");
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toMatch(/^budget: \d+k input tokens$/);
		const events = await log.read();
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "budget.ceiling");
		expect(note).toBeTruthy();
		expect((note as { text?: string }).text).toContain("the budget for this model");
	});

	it("a sub-run's own limit stops it the same way, and no ceiling means no limit", async () => {
		const limited = harness({ script: [...turns(3, 100), finish()], limits: { maxInputTokens: 200 } });
		expect(await limited.loop.run("do work")).toMatchObject({ status: "paused" });
		expect(DEFAULT_LIMITS.maxInputTokens).toBeUndefined();
		const free = harness({ script: [...turns(3, 100), finish()] });
		expect(await free.loop.run("do work")).toMatchObject({ status: "completed" });
		expect((await free.log.read()).some((e) => e.type === "budget.warning")).toBe(false);
	});
});

describe("shouldStall (eval-job watchdog)", () => {
	it("fires only after stallMs without log growth", () => {
		expect(shouldStall(1000, 1000 + 599_999, 600_000)).toBe(false);
		expect(shouldStall(1000, 1000 + 600_000, 600_000)).toBe(true);
	});
});
