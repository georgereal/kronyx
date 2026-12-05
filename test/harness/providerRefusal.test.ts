import { describe, expect, it } from "vitest";
import type { ModelPort, SessionEvent } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { classifyRunError } from "../../src/agent/errorKind";

const MODERATION = "Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt";

describe("provider moderation refusals (PLAN-022 follow-up)", () => {
	it("classifies a moderation rejection as a non-retryable provider refusal", () => {
		expect(classifyRunError(MODERATION)).toEqual({ errorKind: "provider_refusal", retryable: false });
	});

	it("classifies an out-of-credits rejection (HTTP 402) as a provider quota gap, not a harness failure", () => {
		expect(classifyRunError("HTTP 402: This request would exceed your available credits")).toEqual({ errorKind: "provider_quota", retryable: false });
	});

	it("classifies in-flight exhaustion (402) as a retryable rate limit, distinct from the per-request budget", () => {
		const inFlight = "HTTP 402: This request would exceed your available credits given your current in-flight requests. in_flight_budget_exhausted";
		expect(classifyRunError(inFlight)).toEqual({ errorKind: "rate_limit", retryable: true });
		expect(classifyRunError("HTTP 402: weight_exceeds_budget")).toEqual({ errorKind: "provider_quota", retryable: false });
	});

	it("retries an in-flight 402 through postStream and then succeeds", async () => {
		const { postStream } = await import("../../src/agent/openaiWire");
		const calls: number[] = [];
		const fetchStub = async () => {
			calls.push(Date.now());
			if (calls.length === 1) return new Response(JSON.stringify({ error: { metadata: { reason: "in_flight_budget_exhausted" } } }), { status: 402, headers: { "Retry-After": "1" } });
			return new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const original = globalThis.fetch;
		globalThis.fetch = fetchStub as typeof fetch;
		try {
			const body = await postStream("https://example.test/v1/chat/completions", "k", { model: "m" });
			expect(body).toBeTruthy();
			expect(calls).toHaveLength(2);
			expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(900);
		} finally {
			globalThis.fetch = original;
		}
	}, 10_000);

	it("does not retry a per-request budget 402", async () => {
		const { postStream } = await import("../../src/agent/openaiWire");
		let count = 0;
		const original = globalThis.fetch;
		globalThis.fetch = (async () => {
			count++;
			return new Response(JSON.stringify({ error: { metadata: { reason: "weight_exceeds_budget" } } }), { status: 402 });
		}) as typeof fetch;
		try {
			await expect(postStream("https://example.test/v1/chat/completions", "k", {})).rejects.toThrow(/HTTP 402/);
			expect(count).toBe(1);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("keeps unrelated auth and rate-limit errors in their own classes", () => {
		expect(classifyRunError("HTTP 401 unauthorized")).toEqual({ errorKind: "auth", retryable: false });
		expect(classifyRunError("HTTP 429 rate limit")).toEqual({ errorKind: "rate_limit", retryable: true });
	});

	it("records a fingerprinted provider.refusal note and fails the run without retrying", async () => {
		const log = new MemoryEventLog(() => 1);
		let turn = 0;
		const model: ModelPort = {
			async complete() {
				turn++;
				if (turn === 1) return { text: "", toolCalls: [{ callId: "c1", name: "noop", input: {} }] };
				throw new Error(MODERATION);
			},
		};
		const tools = { specs: () => [{ name: "noop", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r", log, model, tools });
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("failed");
		const events = await log.read();
		const note = events.find((e): e is Extract<SessionEvent, { type: "steer.note" }> => e.type === "steer.note" && e.rule === "provider.refusal");
		expect(note?.text).toMatch(/request fingerprint [0-9a-f]{16}/);
		expect(turn).toBe(2);
	});

	it("a per-request 402 that names the affordable amount is retried once with a cap that fits", async () => {
		const { postStream } = await import("../../src/agent/openaiWire");
		const bodies: Record<string, unknown>[] = [];
		const original = globalThis.fetch;
		globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
			const sent = JSON.parse(init?.body ?? "{}");
			bodies.push(sent);
			if (bodies.length === 1) return new Response(JSON.stringify({ error: { message: "This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 10201." } }), { status: 402 });
			return new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;
		try {
			await postStream("https://example.test/v1/chat/completions", "k", { model: "m", max_tokens: 65536, messages: [] });
			expect(bodies).toHaveLength(2);
			expect(bodies[1]).toMatchObject({ max_tokens: 9180 });
			expect(bodies[1]!.max_tokens as number).toBeLessThanOrEqual(10201);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("a per-request 402 is retried only once, then surfaces", async () => {
		const { postStream } = await import("../../src/agent/openaiWire");
		let count = 0;
		const original = globalThis.fetch;
		globalThis.fetch = (async () => {
			count++;
			return new Response(JSON.stringify({ error: { message: "requires more credits. can only afford 10201." } }), { status: 402 });
		}) as typeof fetch;
		try {
			await expect(postStream("https://example.test/v1/chat/completions", "k", { model: "m", max_tokens: 65536 })).rejects.toThrow(/HTTP 402/);
			expect(count).toBe(2);
		} finally {
			globalThis.fetch = original;
		}
	});
});
