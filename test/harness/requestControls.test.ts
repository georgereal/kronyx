/** Per-turn request controls (nemotron adv-v10-plan-r6): the plan forced while owed, reasoning effort per phase, a
 *  lower effort and a required call after a turn that emitted nothing at the output cap, and the wire fields. */
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { controlFields } from "../../src/harness/adapters/openai/controls";
import { chatRequestBody } from "../../src/harness/adapters/openai/chat/body";
import { responsesRequestBody } from "../../src/harness/adapters/openai/responses/body";
import { parseBehaviorProfileConfig } from "../../src/harness/behaviors/profileConfig";
import type { OpenAIPortConfig } from "../../src/harness/adapters/openai/types";

const tools = [{ name: "task_replace", description: "", inputSchema: {} }, { name: "read_file", description: "", inputSchema: {} }];
const req = (over: Partial<ModelRequest>): ModelRequest => ({ turn: 1, system: "s", messages: [], ledger: { tasks: {}, order: [] } as never, tools, ...over });
const router = { providerId: "openrouter", baseUrl: "https://openrouter.ai/api/v1", modelId: "nvidia/nemotron-3.5-lightning", apiKey: "k" } as unknown as OpenAIPortConfig;

describe("wire controls", () => {
	it("a named tool choice and an effort go on the responses and chat bodies in each wire's shape", () => {
		const r = responsesRequestBody({ ...router, extras: () => ({ reasoning: { effort: "medium" } }) } as OpenAIPortConfig, req({ toolChoice: { name: "task_replace" }, reasoningEffort: "low" }));
		expect(r.tool_choice).toEqual({ type: "function", name: "task_replace" });
		expect(r.reasoning).toEqual({ effort: "low" });
		const c = chatRequestBody(router, req({ toolChoice: "required", reasoningEffort: "minimal" }));
		expect(c.tool_choice).toBe("required");
		expect(c.reasoning).toEqual({ effort: "minimal" });
	});
	it("a provider with no reasoning-effort field gets none; a choice naming an unoffered tool becomes required", () => {
		const other = { ...router, providerId: "custom", baseUrl: "http://localhost:1234/v1" } as OpenAIPortConfig;
		expect(controlFields(other, req({ reasoningEffort: "low", toolChoice: { name: "nope" } }), "chat", undefined)).toEqual({ tool_choice: "required" });
	});
	it("the profile trait validates its phases and values", () => {
		expect(parseBehaviorProfileConfig({ id: "x", match: { modelPattern: "x" }, traits: { thinking: { plan: "low", afterEmpty: "minimal" } } }).traits?.thinking).toEqual({ plan: "low", afterEmpty: "minimal" });
		expect(() => parseBehaviorProfileConfig({ id: "x", match: { modelPattern: "x" }, traits: { thinking: { plan: "tiny" } } })).toThrow(/thinking.plan/);
	});
});

describe("after a turn that emitted nothing at the cap", () => {
	it("the next request lowers the effort and requires a tool call", async () => {
		const behavior = { ...defaultBehavior(), thinking: { afterEmpty: "minimal" as const } };
		const seen: ModelRequest[] = [];
		const model: ModelPort = {
			async complete(request): Promise<ModelResponse> {
				seen.push(request);
				if (seen.length === 1) return { text: "", toolCalls: [], usage: { inputTokens: 10, outputTokens: behavior.context.outputReserveTokens, cachedTokens: 0 } };
				return { text: "answer", toolCalls: [] };
			},
		};
		const loop = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model, writable: false, behavior, tools: { specs: () => [tools[1]!], execute: async () => ({ ok: true, output: "ok" }) } });
		await loop.run("answer this");
		expect(seen[0]!.reasoningEffort).toBeUndefined();
		expect(seen[1]!.reasoningEffort).toBe("minimal");
		expect(seen[1]!.toolChoice).toBe("required");
	});
});
