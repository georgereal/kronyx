/**
 * Conversations API port (vscode-free): Responses-shaped requests bound to a
 * server-side conversation. The only port that owns a RequestStrategy — the
 * loop binds, sends deltas and syncs through it, staying unaware of the
 * OpenAI-specific synchronization rules.
 */

import { endpointFor, postStream, reduceResponses, sseEvents } from "../../../../agent/openaiWire";
import type { AdapterCapabilities, ConversationPort, ModelPort, ModelRequest, ModelResponse } from "../../../core/contracts";
import type { RequestStrategy } from "../../../core/policies/requestStrategy";
import type { OpenAIPortConfig } from "../types";
import { conversationsRequestBody } from "./body";
import { wireCaptureOf } from "../wireCapture";
import { conversationPort } from "./conversation";
import { toModelResponse } from "./response";
import { ConversationStrategy } from "./strategy";

export { ConversationStrategy } from "./strategy";

export class ConversationsApiPort implements ModelPort {
	readonly capabilities: AdapterCapabilities = { wire: "conversations", serverConversations: true, reasoningItems: true, store: true };
	readonly conversations: ConversationPort;
	readonly strategy: RequestStrategy;

	readonly identity: { providerId: string; modelId: string; contextWindow?: number };

	constructor(private readonly config: OpenAIPortConfig) {
		this.identity = { providerId: config.providerId, modelId: config.modelId, ...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}) };
		this.conversations = conversationPort(config);
		this.strategy = new ConversationStrategy(this.conversations);
	}

	async complete(request: ModelRequest): Promise<ModelResponse> {
		const target = { providerId: this.config.providerId, modelId: this.config.modelId };
		const hooks = { onText: (text: string) => request.onTextDelta?.(text), onReasoning: (text: string) => request.onReasoningDelta?.(text) };
		const body = conversationsRequestBody(this.config, request);
		const endpoint = endpointFor("responses", this.config.baseUrl);
		let accepted: unknown;
		const stream = await postStream(endpoint, this.config.apiKey, body, request.signal ?? this.config.signal, (sent) => {
			accepted = sent;
		});
		const turn = await reduceResponses(sseEvents(stream), hooks);
		const response = toModelResponse(turn, target);
		const wire = wireCaptureOf({ config: this.config, shape: "conversations", endpoint, body, accepted, turn });
		return wire ? { ...response, wire } : response;
	}
}
