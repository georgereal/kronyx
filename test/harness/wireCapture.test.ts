import { afterEach, describe, expect, it, vi } from "vitest";
import { reduceResponses } from "../../src/agent/openaiWire";
import { ResponsesApiPort } from "../../src/harness/adapters/openai/responses";
import { parseSessionEvent, type ModelPort, type ToolPort, type WireCapture } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { emptyLedger } from "../../src/harness/core/taskLedger";
import { makePlan } from "../../src/harness/defaults/planning";

const sse = (events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const sseResponse = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/event-stream" } });

const callItem = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}' };
const terminalResponse = {
	id: "resp_1",
	object: "response",
	model: "solar-test",
	output: [callItem],
	usage: { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
};

const stream = () =>
	sse([
		{ type: "response.created", response: { id: "resp_1" } },
		{ type: "response.output_item.done", item: callItem },
		{ type: "response.completed", response: terminalResponse },
	]);

const wireShape: WireCapture = {
	shape: "responses",
	endpoint: "https://provider.test/v1/responses",
	request: { model: "solar-test", input: [] },
	response: terminalResponse,
	responseMode: "terminal",
};

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("wire capture", () => {
	it("emits model.request with the exact messages before each call", async () => {
		const requests: unknown[] = [];
		const model: ModelPort = {
			async complete(request) {
				requests.push(request.messages);
				return { text: "all done", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } };
			},
		};
		const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "ok" }) };
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model, tools });
		await loop.run("build the thing");
		const events = await log.read();
		const caps = events.filter((e) => e.type === "model.request");
		expect(caps.length).toBeGreaterThanOrEqual(1);
		const cap = caps[0]!;
		if (cap.type !== "model.request") throw new Error("unreachable");
		expect(cap.payloadMode).toBe("full");
		const msgs = cap.messages as { kind: string; text?: string }[];
		expect(msgs.some((m) => m.kind === "user" && (m.text ?? "").includes("build the thing"))).toBe(true);
		// the capture precedes its model.response in the log
		const firstResponse = events.findIndex((e) => e.type === "model.response");
		expect(events.findIndex((e) => e.type === "model.request")).toBeLessThan(firstResponse);
		// and the projection never includes it
		const userInputs = events.filter((e) => e.type === "user.input");
		expect(userInputs.length).toBe(1);
	});
});

describe("provider wire capture", () => {
	it("captures the terminal Responses object, not the SSE deltas", async () => {
		const events = (async function* () {
			for (const data of stream().split("\n\n").filter(Boolean)) yield { event: "", data: data.replace(/^data: /, "") };
		})();
		const out = await reduceResponses(events, { onText: () => {}, onReasoning: () => {} });
		expect(out.terminalResponse).toEqual(terminalResponse);
		expect((out.terminalResponse?.output as unknown[])?.[0]).toMatchObject({ type: "function_call", name: "read_file" });
	});

	it("the Responses port attaches the exact accepted request body and terminal response when enabled", async () => {
		const fetchMock = vi.fn().mockResolvedValue(sseResponse(stream()));
		vi.stubGlobal("fetch", fetchMock);
		const port = new ResponsesApiPort({
			providerId: "openrouter",
			baseUrl: "https://provider.test/v1",
			apiKey: "sk-test",
			modelId: "solar-test",
			stateless: true,
			captureWire: true,
		});
		const response = await port.complete({
			turn: 1,
			system: "SYS",
			messages: [{ kind: "user", text: "read it", seq: 1 }],
			ledger: emptyLedger(),
			tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }],
		});
		const sent = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string);
		expect(sent).toMatchObject({ model: "solar-test", instructions: "SYS", store: false, stream: true });
		expect(response.wire?.request).toEqual(sent);
		expect(response.wire?.response).toEqual(terminalResponse);
		expect(response.wire?.responseMode).toBe("terminal");
		expect(response.toolCalls).toEqual([{ callId: "call_1", name: "read_file", input: { path: "a.ts" } }]);
	});

	it("leaves responses uncaptured unless the host opts in", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sseResponse(stream())));
		const port = new ResponsesApiPort({ providerId: "openrouter", baseUrl: "https://provider.test/v1", apiKey: "sk-test", modelId: "solar-test", stateless: true });
		const response = await port.complete({ turn: 1, system: "SYS", messages: [], ledger: emptyLedger(), tools: [] });
		expect(response.wire).toBeUndefined();
	});

	it("the durable schema round-trips a model.wire event", () => {
		const parsed = parseSessionEvent({ type: "model.wire", turn: 1, purpose: "main", wire: wireShape, text: "", toolCalls: [], seq: 1, at: 1, runId: "r" });
		expect(parsed).toMatchObject({ type: "model.wire", purpose: "main", wire: wireShape });
	});

	it("the kernel logs main-call wire capture without projecting it as another model turn", async () => {
		const log = new MemoryEventLog(() => 1);
		const model: ModelPort = {
			complete: async () => ({ text: "done", toolCalls: [], wire: wireShape }),
		};
		const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r", log, model, tools });
		await loop.run("x");
		const events = await log.read();
		expect(events.filter((e) => e.type === "model.wire")).toHaveLength(1);
		expect(events.filter((e) => e.type === "model.response")).toHaveLength(1);
	});

	it("makePlan invokes the response observability hook for the planner call", async () => {
		const seen: string[] = [];
		const model: ModelPort = {
			complete: async () => ({ text: '{"tasks":[{"id":"t1","title":"Do it","acceptance":{"kind":"none"},"steps":[{"id":"s1","text":"do it"}]}]}', toolCalls: [] }),
		};
		await makePlan(model, "do it", { onResponse: async (response) => void seen.push(response.text) });
		expect(seen).toHaveLength(1);
		expect(seen[0]).toContain('"tasks"');
	});
});
