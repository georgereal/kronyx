/** Chat-completions request body for one turn (chat slice). */

import { chatBody, toChatMessages } from "../../../../agent/openaiWire";
import type { ModelRequest, ToolSpec } from "../../../core/contracts";
import type { OpenAIPortConfig } from "../types";
import { toAgentMessages } from "./messages";
import { controlFields, turnCap } from "../controls";

function withControls(config: OpenAIPortConfig, request: ModelRequest, wire: "chat" | "responses"): Record<string, unknown> | undefined {
	const extras = config.extras?.(config.modelId);
	const controls = controlFields(config, request, wire, extras);
	return Object.keys(controls).length ? { ...extras, ...controls } : extras;
}

export function chatRequestBody(config: OpenAIPortConfig, request: ModelRequest): Record<string, unknown> {
	return chatBody({
		model: config.modelId,
		messages: toChatMessages(request.system, toAgentMessages(request.messages)),
		tools: request.tools as ToolSpec[],
		maxTokens: turnCap(config, request),
		extras: withControls(config, request, "chat"),
		...(config.strictTools ? { strictTools: true } : {}),
	});
}
