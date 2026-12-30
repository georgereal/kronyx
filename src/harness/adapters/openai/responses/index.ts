/**
 * Stateless Responses API port (vscode-free). Every request carries the full
 * projection; the server keeps nothing. Chosen for Responses-protocol providers
 * that are not direct api.openai.com Conversations.
 */

import { endpointFor, postStream, reduceResponses, sseEvents, dropNullArgs } from "../../../../agent/openaiWire";
import type { AdapterCapabilities, ModelPort, ModelRequest, ModelResponse } from "../../../core/contracts";
import type { OpenAIPortConfig } from "../types";
import { responsesRequestBody } from "./body";
import { wireCaptureOf } from "../wireCapture";
import { openRouterGenerationLookup, pinsUpstream, preferredUpstream, UpstreamPin } from "../upstreamPin";
import { toModelResponse } from "./response";

export { toAgentMessages } from "./messages";
export { toResponsesItems } from "./input";
export { toModelResponse } from "./response";
export { parseArguments } from "./args";

export class ResponsesApiPort implements ModelPort {
	readonly capabilities: AdapterCapabilities;

	readonly identity: { providerId: string; modelId: string; contextWindow?: number };

	private readonly pin: UpstreamPin;

	private readonly lookup: (id: string) => Promise<string | undefined>;

	constructor(private readonly config: OpenAIPortConfig) {
		this.pin = new UpstreamPin(config.pinUpstream ?? pinsUpstream(config.providerId, config.baseUrl), preferredUpstream(config.modelId));
		this.lookup = openRouterGenerationLookup(config.baseUrl, config.apiKey);
		this.identity = { providerId: config.providerId, modelId: config.modelId, ...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}) };
		this.capabilities = { wire: "responses", serverConversations: false, reasoningItems: true, store: config.stateless ? false : (config.store ?? true) };
	}

	async complete(request: ModelRequest): Promise<ModelResponse> {
		const target = { providerId: this.config.providerId, modelId: this.config.modelId };
		const hooks = { onText: (text: string) => request.onTextDelta?.(text), onReasoning: (text: string) => request.onReasoningDelta?.(text) };
		const body = responsesRequestBody(this.config, request);
		const endpoint = endpointFor("responses", this.config.baseUrl);
		let accepted: unknown;
		const turn = await this.pin.send(body as Record<string, unknown>, async (sent) => {
			const stream = await postStream(endpoint, this.config.apiKey, sent, request.signal ?? this.config.signal, (s) => {
				accepted = s;
			});
			return reduceResponses(sseEvents(stream), hooks);
		});
		// The upstream that served it, named by the response or by the pin's lookup of an earlier one: logged per turn.
		const servedBy = turn.upstream ?? this.pin.current;
		this.pin.answered(turn.upstream, turn.responseId, this.lookup);
		if (servedBy && !turn.upstream) turn.upstream = servedBy;
		const parsed = toModelResponse(turn, target);
		// Strict schemas make the model send null for an optional field it leaves out; the tools expect it absent.
		const response = this.config.strictTools ? { ...parsed, toolCalls: parsed.toolCalls.map((c) => ({ ...c, input: dropNullArgs(c.input, request.tools.find((t) => t.name === c.name)?.inputSchema) })) } : parsed;
		const wire = wireCaptureOf({ config: this.config, shape: "responses", endpoint, body, accepted, turn });
		return wire ? { ...response, wire } : response;
	}
}
