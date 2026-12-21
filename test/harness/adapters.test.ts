import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiStreamChunk } from "@cline/llms";
import { collectTurn, toClineMessages } from "../../src/harness/adapters/cline";
import { openaiAdapter } from "../../src/harness/adapters/openai";
import { responsesRequestBody } from "../../src/harness/adapters/openai/responses/body";
import { parseArguments, toAgentMessages, toModelResponse, toResponsesItems } from "../../src/harness/adapters/openai/responses";
import type { ModelRequest } from "../../src/harness/core/contracts";
import { initialState, type Message } from "../../src/harness/core/projections";

const sse = (events: object[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const sseResponse = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

afterEach(() => vi.unstubAllGlobals());

const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({
	turn: 1,
	system: "SYS",
	messages: [{ kind: "user", text: "go", seq: 1 }],
	ledger: initialState().ledger,
	tools: [{ name: "read", description: "read a file", inputSchema: { type: "object" } }],
	...over,
});

describe("harness messages to provider messages", () => {
	it("maps user, assistant with tool calls, and tool results", () => {
		const msgs = toAgentMessages([
			{ kind: "user", text: "hi", seq: 1 },
			{ kind: "assistant", text: "", toolCalls: [{ callId: "c1", name: "read", input: { path: "a" } }], seq: 2 },
			{ kind: "tool", callId: "c1", name: "read", ok: false, output: "missing", seq: 3 },
		]);
		expect(msgs[0]).toMatchObject({ role: "user" });
		expect(msgs[1]?.content).toEqual([{ type: "tool-call", toolCallId: "c1", toolName: "read", input: { path: "a" } }]);
		expect(msgs[2]?.content).toEqual([{ type: "tool-result", toolCallId: "c1", toolName: "read", output: "missing", isError: true }]);
	});

	it("maps the same history to Cline blocks with tool_use and tool_result", () => {
		const msgs = toClineMessages([
			{ kind: "assistant", text: "", toolCalls: [{ callId: "c1", name: "read", input: {} }], seq: 1 },
			{ kind: "tool", callId: "c1", name: "read", ok: true, output: "ok", seq: 2 },
		]);
		expect(msgs[0]?.content).toEqual([{ type: "tool_use", id: "c1", name: "read", input: {} }]);
		expect(msgs[1]?.content).toEqual([expect.objectContaining({ type: "tool_result", tool_use_id: "c1", content: "ok" })]);
	});
});

describe("tool arguments", () => {
	it("parses valid JSON and keeps invalid JSON as the raw string for the ledger to report", () => {
		expect(parseArguments('{"a":1}')).toEqual({ a: 1 });
		expect(parseArguments("")).toEqual({});
		expect(parseArguments("{not json")).toBe("{not json");
	});

	it("salvages malformed arguments instead of degrading them", () => {
		// solar's actual failure: a complete object followed by trailing garbage
		expect(parseArguments('{"tasks": [{"id": "inv1"}]})}')).toEqual({ tasks: [{ id: "inv1" }] });
		expect(parseArguments('{"path": "src/x.ts"} trailing prose')).toEqual({ path: "src/x.ts" });
		// unsalvageable input still degrades to the raw string — the loop refuses it with actionable feedback
		expect(typeof parseArguments("total garbage")).toBe("string");
	});

	it("sanitizes malformed verbatim call arguments on replay — the wire can never be poisoned", () => {
		const malformed = '{"tasks": [{"id": "inv1"}]})}';
		const messages: Message[] = [
			{ kind: "user", text: "go", seq: 1 },
			{
				kind: "assistant",
				text: "",
				toolCalls: [{ callId: "c1", name: "task_replace", input: { tasks: [{ id: "inv1" }] } }],
				seq: 2,
				providerItems: {
					providerId: "openai",
					modelId: "m",
					items: [{ type: "function_call", id: "fc_1", call_id: "c1", name: "task_replace", arguments: malformed }],
				},
			},
			{ kind: "tool", callId: "c1", name: "task_replace", ok: false, output: "invalid input", seq: 3 },
		];
		const wire = toResponsesItems(messages, { providerId: "openai", modelId: "m" });
		const call = wire.find((i) => i.type === "function_call") as { arguments: string };
		// the log keeps the malformed truth; the wire carries valid salvaged JSON
		expect(() => JSON.parse(call.arguments)).not.toThrow();
		expect(JSON.parse(call.arguments)).toEqual({ tasks: [{ id: "inv1" }] });
	});

	it("replaces unsalvageable verbatim arguments with an empty object", () => {
		const messages: Message[] = [
			{ kind: "user", text: "go", seq: 1 },
			{
				kind: "assistant",
				text: "",
				toolCalls: [{ callId: "c1", name: "read", input: "garbage" }],
				seq: 2,
				providerItems: {
					providerId: "openai",
					modelId: "m",
					items: [{ type: "function_call", id: "fc_1", call_id: "c1", name: "read", arguments: "not json at all" }],
				},
			},
			{ kind: "tool", callId: "c1", name: "read", ok: false, output: "malformed", seq: 3 },
		];
		const wire = toResponsesItems(messages, { providerId: "openai", modelId: "m" });
		const call = wire.find((i) => i.type === "function_call") as { arguments: string };
		expect(JSON.parse(call.arguments)).toEqual({});
	});

	it("turns a turn outcome into a model response", () => {
		const response = toModelResponse({
			text: "ok",
			reasoning: "",
			calls: [{ callId: "c", name: "read", args: '{"x":2}' }],
			usage: { inputTokens: 5, outputTokens: 2, cachedTokens: 1, reasoningTokens: 0 },
		});
		expect(response).toEqual({ text: "ok", toolCalls: [{ callId: "c", name: "read", input: { x: 2 } }], usage: { inputTokens: 5, outputTokens: 2, cachedTokens: 1 } });
	});
});

describe("OpenAI model port", () => {
	it("sends the projection and reads back one turn with a tool call", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(
			sseResponse(
				sse([
					{ type: "response.created", response: { id: "r1" } },
					{ type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "read", arguments: '{"path":"a"}' } },
					{ type: "response.completed", response: { id: "r1", usage: { input_tokens: 9, output_tokens: 3 } } },
				]),
			),
		);
		vi.stubGlobal("fetch", fetchMock);
		const port = openaiAdapter({ providerId: "openai", baseUrl: "https://api.example.test/v1", apiKey: "k", modelId: "m", shape: "responses" });
		const response = await port.complete(request());
		const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
		expect(body.instructions).toBe("SYS");
		expect(body.store).toBe(true);
		expect(body.previous_response_id).toBeUndefined();
		expect(response.toolCalls).toEqual([{ callId: "c1", name: "read", input: { path: "a" } }]);
		expect(response.usage?.inputTokens).toBe(9);
	});

	it("uses chat completions for non-OpenAI providers", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(
			sseResponse(sse([{ choices: [{ delta: { content: "hi" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]) + "data: [DONE]\n\n"),
		);
		vi.stubGlobal("fetch", fetchMock);
		const port = openaiAdapter({ providerId: "openrouter", baseUrl: "https://gw.example.test/v1", apiKey: "k", modelId: "m", shape: "chat" });
		const response = await port.complete(request());
		expect(String(fetchMock.mock.calls[0]![0])).toMatch(/chat\/completions$/);
		expect(response.text).toBe("hi");
	});
});

describe("OpenAI model port: conversations and output items", () => {
	const direct = { providerId: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "k", modelId: "m", shape: "conversations" as const };
	const completed = () => sseResponse(sse([{ type: "response.created", response: { id: "r1" } }, { type: "response.completed", response: { id: "r1", output: [] } }]));

	it("offers conversations only for direct OpenAI Responses with store on", () => {
		expect(openaiAdapter(direct).conversations).toBeDefined();
		expect(openaiAdapter({ ...direct, store: false }).conversations).toBeUndefined();
		expect(openaiAdapter({ ...direct, conversations: false }).conversations).toBeUndefined();
		expect(openaiAdapter({ ...direct, baseUrl: "https://ai-gateway.vercel.sh/v1" }).conversations).toBeUndefined();
		// Eligibility is host-based: the endpoint is what serves conversations, not the provider label.
		expect(openaiAdapter({ ...direct, providerId: "openai-compatible" }).conversations).toBeDefined();
	});

	it("sends only the delta to a conversation, with server compaction at 70% of the window", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(completed());
		vi.stubGlobal("fetch", fetchMock);
		const port = openaiAdapter({ ...direct, contextWindow: 128_000 });
		await port.complete(request({ messages: [{ kind: "tool", callId: "c1", name: "read", ok: true, output: "ok", seq: 2 }], conversation: { id: "conv_1" } }));
		const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
		expect(body.conversation).toBe("conv_1");
		expect(body.store).toBe(true);
		expect(body.previous_response_id).toBeUndefined();
		expect(body.context_management).toEqual([{ type: "compaction", compact_threshold: 89_600 }]);
		expect(body.input).toEqual([{ type: "function_call_output", call_id: "c1", output: "ok" }]);
	});

	it("keeps the full history stateless with store off and encrypted reasoning included", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(completed());
		vi.stubGlobal("fetch", fetchMock);
		await openaiAdapter({ ...direct, store: false }).complete(request());
		const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
		expect(body.store).toBe(false);
		expect(body.include).toEqual(["reasoning.encrypted_content"]);
		expect(body.conversation).toBeUndefined();
		expect(body.context_management).toBeUndefined();
	});

	it("replays stored output items verbatim only to the model that produced them", () => {
		const items = [
			{ type: "reasoning", id: "rs_1", encrypted_content: "enc" },
			{ type: "web_search_call", id: "ws_1", status: "completed" },
			{ type: "function_call", id: "fc_1", call_id: "c1", name: "read", arguments: "{}" },
			{ type: "custom_tool_call", id: "ct_1", call_id: "cx1", name: "other", input: "x" },
		];
		const messages: Message[] = [
			{ kind: "user", text: "go", seq: 1 },
			{
				kind: "assistant",
				text: "",
				toolCalls: [{ callId: "c1", name: "read", input: {} }],
				seq: 2,
				providerItems: { providerId: "openai", modelId: "m", items },
			},
			{ kind: "tool", callId: "c1", name: "read", ok: true, output: "ok", seq: 3 },
		];
		const same = toResponsesItems(messages, { providerId: "openai", modelId: "m" });
		// verbatim: ids, encrypted content and unknown item types survive; the non-canonical custom_tool_call is dropped
		expect(same.slice(1)).toEqual([...items.slice(0, 3), { type: "function_call_output", call_id: "c1", output: "ok" }]);
		const other = toResponsesItems(messages, { providerId: "openai", modelId: "other" });
		expect(other.map((i) => i.type ?? i.role)).toEqual(["user", "function_call", "function_call_output"]);
	});

	it("drops plaintext reasoning from verbatim replay — turn-scoped state, not cumulative knowledge", () => {
		const items = [
			{ type: "reasoning", id: "rs_1", content: [{ type: "reasoning_text", text: "let me think" }], summary: [] },
			{ type: "function_call", id: "fc_1", call_id: "c1", name: "read", arguments: "{}" },
		];
		const messages: Message[] = [
			{ kind: "user", text: "go", seq: 1 },
			{ kind: "assistant", text: "", toolCalls: [{ callId: "c1", name: "read", input: {} }], seq: 2, providerItems: { providerId: "openai", modelId: "m", items } },
			{ kind: "tool", callId: "c1", name: "read", ok: true, output: "ok", seq: 3 },
		];
		const wire = toResponsesItems(messages, { providerId: "openai", modelId: "m" });
		expect(wire.some((i) => i.type === "reasoning")).toBe(false);
		expect(wire.some((i) => i.type === "function_call")).toBe(true);
	});

	it("keeps encrypted reasoning only for the latest assistant turn — older chains are complete", () => {
		const turn = (seq: number, callId: string): Message[] => [
			{
				kind: "assistant",
				text: "",
				toolCalls: [{ callId, name: "read", input: {} }],
				seq,
				providerItems: {
					providerId: "openai",
					modelId: "m",
					items: [
						{ type: "reasoning", id: `rs_${seq}`, encrypted_content: `enc_${seq}` },
						{ type: "function_call", id: `fc_${seq}`, call_id: callId, name: "read", arguments: "{}" },
					],
				},
			},
			{ kind: "tool", callId, name: "read", ok: true, output: "ok", seq: seq + 1 },
		];
		const messages: Message[] = [{ kind: "user", text: "go", seq: 1 }, ...turn(2, "c1"), ...turn(4, "c2")];
		const wire = toResponsesItems(messages, { providerId: "openai", modelId: "m" });
		const reasoning = wire.filter((i) => i.type === "reasoning") as Array<{ id: string }>;
		// only the latest turn's encrypted reasoning survives — turn 2's chain is complete
		expect(reasoning.map((r) => r.id)).toEqual(["rs_4"]);
	});

	it("rebuilds instead of replaying when stored items are empty", () => {
		const messages: Message[] = [
			{ kind: "assistant", text: "hi", toolCalls: [], seq: 1, providerItems: { providerId: "openai", modelId: "m", items: [] } },
		];
		expect(toResponsesItems(messages, { providerId: "openai", modelId: "m" })).toEqual([{ role: "assistant", content: [{ type: "output_text", text: "hi" }] }]);
	});

	it("pairs mixed native and text-recovered calls exactly once", () => {
		const target = { providerId: "gateway", modelId: "m" };
		const calls = ["native", "txt1_0"].map((callId) => ({ callId, name: "read_file", input: { path: "A.java" } }));
		const wire = toResponsesItems([
			{ kind: "assistant", text: "", seq: 1, toolCalls: calls, providerItems: { ...target, items: [
				{ type: "function_call", id: "item1", call_id: "native", name: "read_file", arguments: "{}" },
			] } },
			...calls.map((c, i) => ({ kind: "tool" as const, seq: i + 2, ...c, ok: true, output: "ok" })),
		], target);
		expect(wire.map((i) => [i.type, i.call_id])).toEqual([
			["function_call", "native"], ["function_call", "txt1_0"], ["function_call_output", "native"], ["function_call_output", "txt1_0"],
		]);
	});

	it("keeps direct OpenAI reasoning and write calls across the active tool chain, not just the last turn", () => {
		const messages: Message[] = [{ kind: "user", seq: 0, text: "implement" }];
		for (let t = 1; t <= 3; t++) {
			const id = `call_${t}`;
			messages.push({ kind: "assistant", seq: t * 2, text: "", toolCalls: [{ callId: id, name: "write_file", input: {} }], providerItems: {
				providerId: direct.providerId, modelId: direct.modelId, items: [{ type: "reasoning", encrypted_content: `enc${t}` }, { type: "function_call", name: "write_file", arguments: "{}", call_id: id }],
			} }, { kind: "tool", seq: t * 2 + 1, callId: id, name: "write_file", ok: true, output: "ok" });
		}
		const wire = responsesRequestBody({ ...direct, store: false }, request({ messages })).input as Record<string, unknown>[];
		expect(wire.filter((i) => i.type === "reasoning").map((i) => i.encrypted_content)).toEqual(["enc1", "enc2", "enc3"]);
		expect(wire.filter((i) => i.type === "function_call_output").map((i) => i.call_id)).toEqual(["call_1", "call_2", "call_3"]);
	});

	it("returns the response id and the full ordered output items", async () => {
		const items = [
			{ type: "reasoning", id: "rs_1", encrypted_content: "enc" },
			{ type: "function_call", call_id: "c9", name: "read", arguments: "{}" },
		];
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValueOnce(
				sseResponse(sse([{ type: "response.created", response: { id: "r7" } }, { type: "response.output_item.done", item: items[1] }, { type: "response.completed", response: { id: "r7", output: items } }])),
			),
		);
		const response = await openaiAdapter(direct).complete(request());
		expect(response.responseId).toBe("r7");
		expect(response.providerItems).toEqual({ providerId: "openai", modelId: "m", items });
	});

	it("creates a conversation through the Conversations API", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ id: "conv_9" }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		expect(await openaiAdapter(direct).conversations!.create()).toBe("conv_9");
		expect(String(fetchMock.mock.calls[0]![0])).toBe("https://api.openai.com/v1/conversations");
		expect((fetchMock.mock.calls[0]![1] as RequestInit).method).toBe("POST");
	});

	it("attaches the HTTP status to failures so a missing conversation can be told apart", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("no such conversation", { status: 404 })));
		const error = await openaiAdapter(direct).complete(request({ conversation: { id: "conv_x" } })).catch((e: unknown) => e);
		expect((error as { status?: number }).status).toBe(404);
	});
});

describe("Cline model port: stream folding", () => {
	it("folds text, tool calls and usage from one turn", async () => {
		const chunks: ApiStreamChunk[] = [
			{ type: "text", text: "Let me ", id: "1" },
			{ type: "text", text: "check.", id: "1" },
			{ type: "tool_calls", tool_call: { call_id: "t1", function: { name: "read", arguments: { path: "b" } } }, id: "1" },
			{ type: "usage", inputTokens: 40, outputTokens: 7, cacheReadTokens: 30, id: "1" },
			{ type: "done", success: true, id: "1" },
		];
		async function* stream() {
			for (const c of chunks) yield c;
		}
		const turn = await collectTurn(stream());
		expect(turn).toEqual({
			text: "Let me check.",
			toolCalls: [{ callId: "t1", name: "read", input: { path: "b" } }],
			usage: { inputTokens: 40, outputTokens: 7, cachedTokens: 30 },
		});
	});

	it("calls the provider omits ids for stay unique across turns", async () => {
		const turnChunks = (): ApiStreamChunk[] => [
			{ type: "tool_calls", tool_call: { function: { name: "read", arguments: { path: "b" } } }, id: "1" } as ApiStreamChunk,
			{ type: "done", success: true, id: "1" },
		];
		async function* stream() {
			for (const c of turnChunks()) yield c;
		}
		const first = await collectTurn(stream());
		const second = await collectTurn(stream());
		expect(first.toolCalls[0]!.callId).not.toBe(second.toolCalls[0]!.callId);
	});

	it("fails the turn when the stream reports failure", async () => {
		async function* stream(): AsyncGenerator<ApiStreamChunk> {
			yield { type: "done", success: false, error: "rate limited", id: "1" };
		}
		await expect(collectTurn(stream())).rejects.toThrow(/rate limited/);
	});
});

describe("matrix-driven factory (createModelAdapter)", () => {
	it("openrouter responses forces store:false and sends the reasoning override", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(
			sseResponse(sse([{ type: "response.created", response: { id: "r1" } }, { type: "response.completed", response: { id: "r1", output: [] } }])),
		);
		vi.stubGlobal("fetch", fetchMock);
		const { createModelAdapter } = await import("../../src/harness/adapters");
		const port = createModelAdapter("responses", { providerId: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", modelId: "alibaba/qwen3.7-flash" });
		await port.complete(request());
		const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
		expect(String(fetchMock.mock.calls[0]![0])).toMatch(/responses$/);
		expect(body.store).toBe(false);
		expect(body.reasoning).toEqual({ effort: "medium" });
		// The chat-shape qwen opt-in must never leak into a Responses body.
		expect(body.enable_thinking).toBeUndefined();
		expect(body.previous_response_id).toBeUndefined();
	});

	it("openrouter chat shape carries the qwen enable_thinking opt-in", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(
			sseResponse(sse([{ choices: [{ delta: { content: "hi" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]) + "data: [DONE]\n\n"),
		);
		vi.stubGlobal("fetch", fetchMock);
		const { createModelAdapter } = await import("../../src/harness/adapters");
		const port = createModelAdapter("chat", { providerId: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", modelId: "alibaba/qwen3.7-flash" });
		await port.complete(request());
		const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
		expect(String(fetchMock.mock.calls[0]![0])).toMatch(/chat\/completions$/);
		expect(body.enable_thinking).toBe(true);
	});

	it("an unsupported explicit pick throws instead of falling back", async () => {
		const { createModelAdapter } = await import("../../src/harness/adapters");
		expect(() =>
			createModelAdapter("conversations", { providerId: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", modelId: "m" }),
		).toThrow(/does not serve the conversations API/);
	});

	it("auto on openai direct resolves to conversations; on openrouter to responses", async () => {
		const { createModelAdapter } = await import("../../src/harness/adapters");
		const direct = createModelAdapter("auto", { providerId: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "k", modelId: "gpt-5-mini" });
		expect(direct.conversations).toBeDefined();
		const or = createModelAdapter("auto", { providerId: "openrouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", modelId: "m" });
		expect(or.conversations).toBeUndefined();
	});
});
