/**
 * Chat-completions port (vscode-free). Used for every OpenAI-compatible provider
 * that does not speak the Responses protocol. Fully stateless.
 */

import { endpointFor, postStream, reduceChat, sseEvents, dropNullArgs } from "../../../../agent/openaiWire";
import type { AdapterCapabilities, ModelPort, ModelRequest, ModelResponse } from "../../../core/contracts";
import type { OpenAIPortConfig } from "../types";
import { chatRequestBody } from "./body";
import { wireCaptureOf } from "../wireCapture";
import { openRouterGenerationLookup, pinsUpstream, preferredUpstream, UpstreamPin } from "../upstreamPin";
import { toModelResponse } from "./response";

export { toAgentMessages } from "./messages";
export { toModelResponse } from "./response";
export { parseArguments } from "./args";

export class ChatCompletionsPort implements ModelPort {
	readonly capabilities: AdapterCapabilities = { wire: "chat", serverConversations: false, reasoningItems: false, store: false };

	readonly identity: { providerId: string; modelId: string; contextWindow?: number };

	private readonly pin: UpstreamPin;

	private readonly lookup: (id: string) => Promise<string | undefined>;

	constructor(private readonly config: OpenAIPortConfig) {
		this.pin = new UpstreamPin(config.pinUpstream ?? pinsUpstream(config.providerId, config.baseUrl), preferredUpstream(config.modelId));
		this.lookup = openRouterGenerationLookup(config.baseUrl, config.apiKey);
		this.identity = { providerId: config.providerId, modelId: config.modelId, ...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}) };
	}

	async complete(request: ModelRequest): Promise<ModelResponse> {
		const hooks = { onText: (text: string) => request.onTextDelta?.(text), onReasoning: (text: string) => request.onReasoningDelta?.(text) };
		const body = chatRequestBody(this.config, request);
		const endpoint = endpointFor("chat", this.config.baseUrl);
		let accepted: unknown;
		const turn = await this.pin.send(body as Record<string, unknown>, async (sent) => {
			const stream = await postStream(endpoint, this.config.apiKey, sent, request.signal ?? this.config.signal, (s) => {
				accepted = s;
			});
			return reduceChat(sseEvents(stream), hooks);
		});
		// The upstream that served it, named by the response or by the pin's lookup of an earlier one: logged per turn.
		const servedBy = turn.upstream ?? this.pin.current;
		this.pin.answered(turn.upstream, turn.responseId, this.lookup);
		if (servedBy && !turn.upstream) turn.upstream = servedBy;
		const parsed = toModelResponse(turn, { providerId: this.config.providerId, modelId: this.config.modelId });
		// Strict schemas make the model send null for an optional field it leaves out; the tools expect it absent.
		const response = this.config.strictTools ? { ...parsed, toolCalls: parsed.toolCalls.map((c) => ({ ...c, input: dropNullArgs(c.input, request.tools.find((t) => t.name === c.name)?.inputSchema) })) } : parsed;
		const wire = wireCaptureOf({ config: this.config, shape: "chat", endpoint, body, accepted, turn });
		return wire ? { ...response, wire } : response;
	}
}
